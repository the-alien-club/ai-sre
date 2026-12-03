// A minimal Rundeck API client: the calls the sentinel remediation path needs.
//
// Rundeck runs on VM-A (sentinel, SDS-1000) and serves plain HTTP on NodePort 30440, reached
// only over the WireGuard link between VM-A and this VM. The agent's token (role `sre-agent`)
// can read and run jobs in group `actions` of project `sentinel`, and nothing else
// (sentinel rundeck/acl/sre-agent.aclpolicy). Every call is bounded (CLAUDE_ERROR_PATTERNS.md §14).

import { z } from "zod";
import { OperationTimeoutError } from "./with-timeout.js";

/** The API version Rundeck 6.3.0 reports as current; sentinel's scripts and tests pin the same. */
const API_VERSION = 60;
const ERROR_DETAIL_CHARS = 300;

export interface RundeckConfig {
  baseUrl: string; // scheme://host[:port], no trailing slash
  apiToken: string;
}

export interface RundeckJob {
  id: string;
  group: string;
  name: string;
}

export interface RundeckJobOption {
  name: string;
  enforced: boolean;
  values: string[];
}

/** What the live job definition says: the options it declares, its own timeout and its step names. */
export interface RundeckJobDefinition {
  options: RundeckJobOption[];
  /** The job's `timeout` as the definition writes it; undefined when it sets none. Read it with jobTimeoutMs. */
  timeout: string | number | undefined;
  /** The step descriptions in order, such as `2. breaker`. */
  steps: string[];
}

export interface RundeckExecutionStatus {
  /** Rundeck's status word: running, scheduled, succeeded, failed, aborted, timedout, failed-with-retry, other. */
  status: string;
}

export interface RundeckFailedStep {
  /** 1-based position in the job's sequence. */
  number: number;
  /** The last lines the step logged, oldest first. */
  output: string[];
}

export interface RundeckExecution {
  id: number;
  permalink: string | undefined;
}

export interface RundeckClient {
  /** The one job with exactly this group and name. @throws RundeckError when there is not exactly one. */
  findJob(project: string, group: string, name: string): Promise<RundeckJob>;
  /** The job as its live definition has it. */
  jobDefinition(jobId: string): Promise<RundeckJobDefinition>;
  /** Starts the job with exactly these options and returns the execution Rundeck created. */
  runJob(jobId: string, options: Record<string, string>): Promise<RundeckExecution>;
  /** Where an execution stands now. */
  execution(executionId: number): Promise<RundeckExecutionStatus>;
  /** The first step of a finished execution that failed, with its last log lines; undefined when none did. */
  failedStep(executionId: number): Promise<RundeckFailedStep | undefined>;
}

export class RundeckError extends Error {
  constructor(
    readonly operation: string,
    /** The HTTP status, or 0 when Rundeck answered 2xx with something unusable. */
    readonly status: number,
    /** Rundeck's own `errorCode`, such as `api.error.job.options-invalid`, when it sent one. */
    readonly errorCode: string | undefined,
    detail: string
  ) {
    super(`Rundeck ${operation} failed${status > 0 ? ` with HTTP ${status}` : ""}: ${detail}`);
    this.name = "RundeckError";
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface RundeckClientOptions {
  fetch?: FetchLike;
  timeoutMs: number;
}

/** The environment variables readRundeckConfig requires; start-agent.sh checks them too. */
export const RUNDECK_SETTINGS = ["RUNDECK_URL", "RUNDECK_API_TOKEN"] as const;

// Rundeck has no TLS of its own: plain HTTP is only acceptable to a private address, which is
// what the WireGuard peer is. A token sent in clear over the internet could run prod remediations.
const PRIVATE_IPV4 = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/**
 * Reads the Rundeck endpoint and token. Both are required and have no default: a remediation
 * path that silently does nothing is found out only when stage 2 pages a human.
 * @throws Error naming every missing or invalid variable.
 */
export function readRundeckConfig(env: NodeJS.ProcessEnv): RundeckConfig {
  const missing = RUNDECK_SETTINGS.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set (see .env.example)`);
  }

  const baseUrl = (env.RUNDECK_URL as string).trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`RUNDECK_URL must be a URL such as http://10.66.0.1:30440, got "${baseUrl}"`);
  }
  if (url.origin !== baseUrl) {
    throw new Error(`RUNDECK_URL must be a bare origin (scheme, host, port) with no path, got "${baseUrl}"`);
  }
  if (url.protocol === "http:" && !PRIVATE_IPV4.test(url.hostname)) {
    throw new Error(`RUNDECK_URL may use plain http only to a private IPv4 address (the WireGuard peer), got "${baseUrl}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`RUNDECK_URL must be http or https, got "${baseUrl}"`);
  }

  return { baseUrl, apiToken: (env.RUNDECK_API_TOKEN as string).trim() };
}

const JobListing = z.array(z.object({ id: z.string().min(1), group: z.string().nullable(), name: z.string() }));
const JobDefinition = z
  .array(
    z.object({
      timeout: z.union([z.string(), z.number()]).optional(),
      sequence: z.object({ commands: z.array(z.object({ description: z.string().optional() })).optional() }).optional(),
      options: z
        .array(
          z.object({
            name: z.string(),
            enforced: z.boolean().optional(),
            values: z.array(z.string()).optional(),
          })
        )
        .optional(),
    })
  )
  .length(1);
const ExecutionStarted = z.object({ id: z.number().int().positive(), permalink: z.string().optional() });
const ExecutionInfo = z.object({ status: z.string().min(1) });
const ExecutionState = z.object({
  steps: z.array(z.object({ stepctx: z.string(), executionState: z.string() })),
});
const StepOutput = z.object({ entries: z.array(z.object({ log: z.string() })) });
const ErrorBody = z.object({ errorCode: z.string().optional(), message: z.string().optional() });

const DURATION_UNITS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const DURATION_PATTERN = /^(\d+d)?(\d+h)?(\d+m)?(\d+s)?$/;
const FAILED_STEP_LINES = 5;

/**
 * The wall-clock limit a job definition declares, in ms; undefined when it declares none (no
 * `timeout`, or Rundeck's `0`). Only the callers that follow an execution read it: a stage-1 run
 * does not, so a timeout this cannot read never stops one.
 * @throws Error when it is not `30m`, `1h30m`, `90s` or a bare number of seconds.
 */
export function jobTimeoutMs(timeout: string | number | undefined): number | undefined {
  if (timeout === undefined || timeout === "") return undefined;
  const ms = parseRundeckTimeout(timeout);
  return ms === 0 ? undefined : ms;
}

/**
 * A Rundeck job timeout: `30m`, `1h30m`, `90s`, or a bare number of seconds.
 * @throws Error when it is none of those, so a definition the client cannot bound is not guessed at.
 */
export function parseRundeckTimeout(value: string | number): number {
  if (typeof value === "number") return value * 1000;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const match = DURATION_PATTERN.exec(text);
  if (text === "" || match === null) throw new Error(`cannot read the job timeout ${JSON.stringify(value)}`);
  return match.slice(1).reduce((total, part) => (part === undefined ? total : total + Number(part.slice(0, -1)) * DURATION_UNITS[part.slice(-1)]), 0);
}

export function createRundeckClient(config: RundeckConfig, options: RundeckClientOptions): RundeckClient {
  const { fetch: fetchImpl = globalThis.fetch, timeoutMs } = options;
  const api = `${config.baseUrl}/api/${API_VERSION}`;

  async function call(operation: string, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    // Not AbortSignal.timeout(): its timer is unref'd, so a process with nothing else alive
    // could exit before the bound fires. The deadline covers reading the body too.
    const controller = new AbortController();
    const timeout = new OperationTimeoutError(`Rundeck ${operation}`, timeoutMs);
    const timer = setTimeout(() => controller.abort(timeout), timeoutMs);

    const headers: Record<string, string> = { "X-Rundeck-Auth-Token": config.apiToken, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${api}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        // A redirect would mean the URL is wrong (Rundeck sends unauthenticated web requests
        // to its login page); following it could carry the token somewhere unintended.
        redirect: "error",
      });
      text = await response.text();
    } catch (err) {
      if (controller.signal.aborted) throw timeout;
      throw err;
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown = null;
    let parseError: string | undefined;
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parseError = `response is not JSON: ${text.slice(0, ERROR_DETAIL_CHARS)}`;
      }
    }

    if (!response.ok) {
      const error = ErrorBody.safeParse(parsed);
      const errorCode = error.success ? error.data.errorCode : undefined;
      const detail = error.success && error.data.message ? error.data.message : text.slice(0, ERROR_DETAIL_CHARS);
      throw new RundeckError(operation, response.status, errorCode, detail);
    }
    if (parseError !== undefined) throw new RundeckError(operation, 0, undefined, parseError);
    return parsed;
  }

  function parse<T>(operation: string, schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) throw new RundeckError(operation, 0, undefined, `unexpected response shape: ${result.error.message}`);
    return result.data;
  }

  return {
    async findJob(project, group, name) {
      const operation = `find job ${group}/${name}`;
      const query = new URLSearchParams({ groupPathExact: group, jobExactFilter: name });
      const raw = await call(operation, "GET", `/project/${encodeURIComponent(project)}/jobs?${query}`);
      // The filters are Rundeck's; the exact match is checked here again rather than trusted
      const matches = parse(operation, JobListing, raw).filter((job) => job.group === group && job.name === name);
      if (matches.length !== 1) {
        throw new RundeckError(operation, 0, undefined, `expected exactly one job ${group}/${name} in ${project}, found ${matches.length}`);
      }
      const [job] = matches;
      return { id: job.id, group, name };
    },

    async jobDefinition(jobId) {
      const operation = `read job ${jobId}`;
      const raw = await call(operation, "GET", `/job/${encodeURIComponent(jobId)}?format=json`);
      const [definition] = parse(operation, JobDefinition, raw);
      return {
        options: (definition.options ?? []).map((option) => ({
          name: option.name,
          enforced: option.enforced === true,
          values: option.values ?? [],
        })),
        timeout: definition.timeout,
        steps: (definition.sequence?.commands ?? []).map((command) => command.description ?? ""),
      };
    },

    async runJob(jobId, jobOptions) {
      const operation = `run job ${jobId}`;
      const raw = await call(operation, "POST", `/job/${encodeURIComponent(jobId)}/run`, { options: jobOptions });
      const execution = parse(operation, ExecutionStarted, raw);
      return { id: execution.id, permalink: execution.permalink };
    },

    async execution(executionId) {
      const operation = `read execution ${executionId}`;
      const raw = await call(operation, "GET", `/execution/${executionId}`);
      return { status: parse(operation, ExecutionInfo, raw).status };
    },

    async failedStep(executionId) {
      const stateOperation = `read state of execution ${executionId}`;
      const state = parse(stateOperation, ExecutionState, await call(stateOperation, "GET", `/execution/${executionId}/state`));
      const failed = state.steps.find((step) => step.executionState === "FAILED");
      if (failed === undefined) return undefined;
      const number = Number(failed.stepctx);
      if (!Number.isInteger(number) || number < 1) {
        throw new RundeckError(stateOperation, 0, undefined, `unexpected step context ${JSON.stringify(failed.stepctx)}`);
      }

      const outputOperation = `read output of step ${number} of execution ${executionId}`;
      const query = new URLSearchParams({ format: "json", lastlines: String(FAILED_STEP_LINES) });
      const output = parse(outputOperation, StepOutput, await call(outputOperation, "GET", `/execution/${executionId}/output/step/${failed.stepctx}?${query}`));
      return { number, output: output.entries.map((entry) => entry.log) };
    },
  };
}
