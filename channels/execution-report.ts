// Following a Rundeck execution to its end, and saying how it ended in one Jira comment.
//
// The fix that runs alongside a ticket (sentinel-remediation.ts) starts a job that can take up
// to its own timeout (30 min for sentinel's action jobs). This polls it with a growing delay
// and a wall-clock ceiling, so a job that never finishes, or a Rundeck that stops answering,
// ends in a stated outcome instead of a loop (CLAUDE_ERROR_PATTERNS.md §14).

import { JiraError } from "./jira-client.js";
import type { RundeckClient, RundeckFailedStep } from "./rundeck-client.js";

/** Statuses of an execution that has not finished. Any other status word is a finished one. */
const IN_PROGRESS = new Set(["running", "scheduled"]);
const SUCCEEDED = "succeeded";

const FIRST_POLL_DELAY_MS = 5_000;
const MAX_POLL_DELAY_MS = 60_000;
/** Consecutive failed reads of the execution after which its outcome is reported unknown. */
const MAX_CONSECUTIVE_READ_FAILURES = 5;
const DETAIL_CHARS = 300;

export type ExecutionOutcome =
  | { kind: "succeeded" }
  | { kind: "failed"; status: string; step: RundeckFailedStep | undefined; stepDetailError: string | undefined }
  | { kind: "still_running"; watchedMs: number }
  | { kind: "unknown"; reason: string };

export interface WatchOptions {
  rundeck: Pick<RundeckClient, "execution" | "failedStep">;
  executionId: number;
  /** Wall-clock time (ms since epoch) after which the execution is no longer followed. */
  deadline: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Polls until the execution finishes, the deadline passes, or Rundeck cannot be read
 * MAX_CONSECUTIVE_READ_FAILURES times in a row. Never throws.
 */
export async function watchExecution(options: WatchOptions): Promise<ExecutionOutcome> {
  const { rundeck, executionId, deadline, sleep, now, log } = options;
  const started = now();
  let delay = FIRST_POLL_DELAY_MS;
  let readFailures = 0;

  for (;;) {
    let status: string | undefined;
    try {
      status = (await rundeck.execution(executionId)).status;
      readFailures = 0;
    } catch (err) {
      readFailures++;
      log(`[execution-report] could not read execution ${executionId} (${readFailures}/${MAX_CONSECUTIVE_READ_FAILURES}): ${errorMessage(err)}`);
      if (readFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
        return { kind: "unknown", reason: `Rundeck could not be read ${readFailures} times in a row; the last error was: ${errorMessage(err).slice(0, DETAIL_CHARS)}` };
      }
    }

    if (status !== undefined && !IN_PROGRESS.has(status)) {
      if (status === SUCCEEDED) return { kind: "succeeded" };
      try {
        return { kind: "failed", status, step: await rundeck.failedStep(executionId), stepDetailError: undefined };
      } catch (err) {
        return { kind: "failed", status, step: undefined, stepDetailError: errorMessage(err).slice(0, DETAIL_CHARS) };
      }
    }

    // The next look is not taken if it would start after the deadline
    if (now() + delay > deadline) return { kind: "still_running", watchedMs: now() - started };
    await sleep(delay);
    delay = Math.min(delay * 2, MAX_POLL_DELAY_MS);
  }
}

export interface ReportSubject {
  action: string;
  target: string;
  executionId: number | undefined;
  executionUrl: string | undefined;
}

function execution(subject: ReportSubject): string {
  if (subject.executionId === undefined) return "";
  return ` Execution ${subject.executionId}${subject.executionUrl ? `: ${subject.executionUrl}` : ""}.`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS);
}

/**
 * The comment for a finished (or abandoned) fix attempt. `stepName` is the job's own description
 * of the failed step, such as `2. breaker`, when it could be read.
 */
export function describeOutcome(subject: ReportSubject, outcome: ExecutionOutcome, stepName: string | undefined): string {
  const what = `Sentinel fix ${subject.action} on ${subject.target}`;
  switch (outcome.kind) {
    case "succeeded":
      return `${what}: SUCCEEDED.${execution(subject)}`;
    case "still_running":
      return `${what}: still running after ${Math.round(outcome.watchedMs / 60_000)} min; the agent stopped watching it. Check the execution.${execution(subject)}`;
    case "unknown":
      return `${what}: OUTCOME UNKNOWN. ${outcome.reason}${execution(subject)}`;
    case "failed": {
      const stepLabel = outcome.step === undefined ? "an unidentified step" : `step ${stepName ?? outcome.step.number}`;
      const lastLine = outcome.step?.output.map(oneLine).filter((line) => line !== "").at(-1);
      const detail = lastLine ? ` Its last output: ${lastLine}` : "";
      const unreadable = outcome.stepDetailError ? ` The failed step could not be read: ${outcome.stepDetailError}.` : "";
      // The breaker is a step of every action job; its refusal is the job doing what it is for
      if (stepName !== undefined && /\bbreaker\b/.test(stepName)) {
        return `${what}: REFUSED by the circuit breaker (${stepLabel}, execution status ${outcome.status}).${detail}${execution(subject)}`;
      }
      return `${what}: FAILED at ${stepLabel} (execution status ${outcome.status}).${detail}${unreadable}${execution(subject)}`;
    }
  }
}

/** The comment for an attempt that never started a run. */
export function describeNotRun(subject: ReportSubject, kind: "refused" | "failed", reason: string): string {
  const what = `Sentinel fix ${subject.action} on ${subject.target}`;
  return kind === "refused"
    ? `${what}: REFUSED before it ran, no execution was started: ${oneLine(reason)}`
    : `${what}: NOT RUN, Rundeck could not be asked (a run may or may not have started): ${oneLine(reason)}`;
}

export const COMMENT_ATTEMPTS = 3;
const COMMENT_RETRY_DELAY_MS = 2_000;

/** A client error other than 429 will not change on a retry. */
function isPermanent(err: unknown): boolean {
  return err instanceof JiraError && err.status >= 400 && err.status < 500 && err.status !== 429;
}

/**
 * Posts `post`, retrying transient failures with a doubling delay.
 * @throws the last error, once attempts are exhausted or the error cannot change.
 */
export async function withCommentRetries(post: () => Promise<void>, sleep: (ms: number) => Promise<void>): Promise<void> {
  let delay = COMMENT_RETRY_DELAY_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      await post();
      return;
    } catch (err) {
      if (attempt >= COMMENT_ATTEMPTS || isPermanent(err)) throw err;
      await sleep(delay);
      delay *= 2;
    }
  }
}
