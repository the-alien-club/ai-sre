// Tests for sentinel stage-1 remediation. Run with: npm test
//
// The contract (sentinel signoz/README.md D-8): a firing `remediable` alert starts the Rundeck
// job it names, once per episode, with exactly target, fingerprint and incident=none. Never
// another action, target or node; never a retry of a refusal; nothing on resolve; and no
// Rundeck failure may take the webhook channel down.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemediationStore, type RemediationRecord } from "./remediation-store.js";
import {
  RundeckError,
  type RundeckClient,
  type RundeckExecution,
  type RundeckExecutionStatus,
  type RundeckFailedStep,
  type RundeckJob,
  type RundeckJobDefinition,
  type RundeckJobOption,
} from "./rundeck-client.js";
import {
  createRemediator,
  DEFAULT_REMEDIATION_CONFIG_PATH,
  isFixAlongside,
  isRemediable,
  readRemediationConfig,
  type IncomingAlert,
  type RemediationConfig,
} from "./sentinel-remediation.js";
import { JiraError } from "./jira-client.js";
import type { TicketOutcome } from "./alert-ticket.js";
import { OperationTimeoutError } from "./with-timeout.js";

const CONFIG: RemediationConfig = {
  rundeckProject: "sentinel",
  jobGroup: "actions",
  actions: ["restart_otel_agent_pod", "restart_otel_collector", "restart_skupper_controller"],
};
const AGENT_TARGET = "platform-prod/signoz/signoz-k8s-infra-otel-agent";
const JOB_ID = "cc3859db-5289-5e1c-8c0b-4e4c31a7dd88";

// The option block of generated/rundeck/jobs/restart_otel_agent_pod.yaml, as Rundeck returns it
const AGENT_JOB_OPTIONS: RundeckJobOption[] = [
  {
    name: "target",
    enforced: true,
    values: [AGENT_TARGET, "data-cluster-alien-hosted/signoz/signoz-k8s-infra-otel-agent", "data-cluster-biorxiv/signoz/signoz-k8s-infra-otel-agent"],
  },
  { name: "fingerprint", enforced: false, values: [] },
  { name: "incident", enforced: false, values: [] },
];

function alert(overrides: { status?: string; labels?: Record<string, string>; startsAt?: string; fingerprint?: string } = {}): IncomingAlert {
  return {
    status: overrides.status ?? "firing",
    labels: {
      alertname: "Remediable: otel_agent",
      sentinel_class: "remediable",
      remediable_hop: "otel_agent",
      sentinel_action: "restart_otel_agent_pod",
      sentinel_target: AGENT_TARGET,
      k8s_cluster_name: "platform-prod",
      ...overrides.labels,
    },
    startsAt: overrides.startsAt ?? "2026-10-28T08:40:00Z",
    fingerprint: overrides.fingerprint ?? "0123456789abcdef",
  };
}

interface FakeRundeck extends RundeckClient {
  finds: Array<{ project: string; group: string; name: string }>;
  runs: Array<{ jobId: string; options: Record<string, string> }>;
  /** How many times the execution was read. */
  reads: number;
}

interface FakeBehaviour {
  run?: () => Promise<RundeckExecution>;
  options?: RundeckJobOption[];
  find?: () => Promise<RundeckJob>;
  timeout?: string | number | undefined;
  /** The answers to successive reads of the execution; the last one repeats. A function is called per read. */
  statuses?: Array<string | Error> | (() => Promise<RundeckExecutionStatus>);
  failedStep?: RundeckFailedStep | undefined | Error;
}

const JOB_STEPS = ["1. preconditions", "2. breaker", "3. action", "4. verify", "5. report"];

function fakeRundeck(behaviour: FakeBehaviour = {}): FakeRundeck {
  const finds: FakeRundeck["finds"] = [];
  const runs: FakeRundeck["runs"] = [];
  const fake: FakeRundeck = {
    finds,
    runs,
    reads: 0,
    async findJob(project, group, name) {
      finds.push({ project, group, name });
      return behaviour.find ? behaviour.find() : { id: JOB_ID, group, name };
    },
    async jobDefinition(): Promise<RundeckJobDefinition> {
      return { options: behaviour.options ?? AGENT_JOB_OPTIONS, timeout: "timeout" in behaviour ? behaviour.timeout : "30m", steps: JOB_STEPS };
    },
    async runJob(jobId, options) {
      runs.push({ jobId, options });
      return behaviour.run ? behaviour.run() : { id: 42, permalink: "http://10.66.0.1:30440/project/sentinel/execution/show/42" };
    },
    async execution() {
      const read = fake.reads++;
      const { statuses } = behaviour;
      if (typeof statuses === "function") return statuses();
      const answer = (statuses ?? ["succeeded"])[Math.min(read, (statuses ?? ["succeeded"]).length - 1)];
      if (answer instanceof Error) throw answer;
      return { status: answer };
    },
    async failedStep() {
      if (behaviour.failedStep instanceof Error) throw behaviour.failedStep;
      return behaviour.failedStep;
    },
  };
  return fake;
}

function harness(
  rundeck: RundeckClient,
  options: {
    persist?: () => void;
    records?: Map<string, RemediationRecord>;
    /** Fails the first n comments, with this error. */
    commentFailures?: { count: number; error: Error };
    config?: RemediationConfig;
  } = {}
) {
  const records = options.records ?? new Map<string, RemediationRecord>();
  const logs: string[] = [];
  const comments: Array<{ issueKey: string; text: string }> = [];
  const sleeps: number[] = [];
  let commentFailuresLeft = options.commentFailures?.count ?? 0;
  // The clock moves with every sleep, as a real one does, so a follow's deadline is reachable
  let clock = Date.UTC(2026, 9, 28, 9, 0);
  const remediator = createRemediator({
    config: options.config ?? CONFIG,
    rundeck,
    records,
    persist: options.persist ?? (() => {}),
    alongside: {
      comment: async (issueKey, text) => {
        if (commentFailuresLeft > 0 && options.commentFailures) {
          commentFailuresLeft--;
          throw options.commentFailures.error;
        }
        comments.push({ issueKey, text });
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    },
    now: () => clock,
    log: (line) => logs.push(line),
  });
  return { remediator, records, logs, comments, sleeps };
}

test("a firing remediable alert runs the named job once, with exactly target, fingerprint and incident=none", async () => {
  const rundeck = fakeRundeck();
  const { remediator, records, logs } = harness(rundeck);

  assert.deepEqual(await remediator.handle(alert()), { status: "started", executionId: 42 });

  assert.deepEqual(rundeck.finds, [{ project: "sentinel", group: "actions", name: "restart_otel_agent_pod" }]);
  assert.deepEqual(rundeck.runs, [{ jobId: JOB_ID, options: { target: AGENT_TARGET, fingerprint: "0123456789abcdef", incident: "none" } }]);
  const saved = records.get("0123456789abcdef");
  assert.equal(saved?.outcome, "started");
  assert.equal(saved?.executionId, 42);
  assert.match(logs.join("\n"), /started actions\/restart_otel_agent_pod .* execution 42/);
});

test("a repeat of the same episode does not run again", async () => {
  const rundeck = fakeRundeck();
  const { remediator } = harness(rundeck);

  await remediator.handle(alert());
  const repeat = await remediator.handle(alert());

  assert.equal(repeat.status, "duplicate");
  assert.equal(rundeck.runs.length, 1);
});

test("concurrent deliveries of one alert start one run", async () => {
  const rundeck = fakeRundeck();
  const { remediator } = harness(rundeck);

  const results = await Promise.all([remediator.handle(alert()), remediator.handle(alert())]);

  assert.deepEqual(results.map((r) => r.status).sort(), ["duplicate", "started"]);
  assert.equal(rundeck.runs.length, 1);
});

test("the dedupe survives a restart, through the store on disk", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "sre-remediation-")), "sentinel-remediations.json");
  const first = fakeRundeck();
  // The harness clock is fixed at 2026-10-28 09:00; the store ages records by its own clock, so it
  // gets the same one (on the real clock the record is older than the store's 30 days and is dropped)
  const clock = () => Date.UTC(2026, 9, 28, 9, 0);
  const store = createRemediationStore({ path, now: clock });
  const before = store.load();
  await harness(first, { records: before, persist: () => store.save(before) }).remediator.handle(alert());

  const second = fakeRundeck();
  const after = createRemediationStore({ path, now: clock }).load();
  const repeat = await harness(second, { records: after }).remediator.handle(alert());

  assert.equal(first.runs.length, 1);
  assert.equal(repeat.status, "duplicate");
  assert.equal(second.runs.length, 0);
});

test("a new firing episode of the same fingerprint runs again", async () => {
  const rundeck = fakeRundeck();
  const { remediator } = harness(rundeck);

  await remediator.handle(alert());
  const later = await remediator.handle(alert({ startsAt: "2026-11-02T14:05:00Z" }));

  assert.equal(later.status, "started");
  assert.equal(rundeck.runs.length, 2);
});

test("a resolved notification runs nothing and records nothing", async () => {
  const rundeck = fakeRundeck();
  const { remediator, records, logs } = harness(rundeck);

  assert.deepEqual(await remediator.handle(alert({ status: "resolved" })), { status: "ignored_resolved" });
  assert.equal(rundeck.finds.length + rundeck.runs.length, 0);
  assert.equal(records.size, 0);
  assert.deepEqual(logs, []);
});

test("an action outside the allowlist never reaches Rundeck", async () => {
  for (const action of ["restart_deployment", "argocd_hard_refresh", "RESTART_OTEL_AGENT_POD", "restart_otel_agent_pod "]) {
    const rundeck = fakeRundeck();
    const { remediator, records, logs } = harness(rundeck);

    const result = await remediator.handle(alert({ labels: { sentinel_action: action } }));

    assert.equal(result.status, "invalid", action);
    assert.equal(rundeck.finds.length + rundeck.runs.length, 0, action);
    assert.equal(records.size, 0);
    assert.match(logs.join("\n"), /not in the allowlist/);
  }
});

test("a target that is not a plain path of lowercase segments never reaches Rundeck", async () => {
  const targets = [
    "",
    "platform-prod/signoz/../kube-system/coredns",
    "platform-prod/signoz/x;id",
    "platform-prod/signoz/x y",
    "-platform-prod",
    "platform-prod/signoz-/x",
    "Platform-Prod/signoz/signoz-k8s-infra-otel-agent",
    "platform-prod//signoz",
    "platform-prod/signoz/x\n",
    `${"a".repeat(254)}`,
  ];
  for (const target of targets) {
    const rundeck = fakeRundeck();
    const { remediator } = harness(rundeck);

    const result = await remediator.handle(alert({ labels: { sentinel_target: target } }));

    assert.equal(result.status, "invalid", JSON.stringify(target));
    assert.equal(rundeck.finds.length + rundeck.runs.length, 0, JSON.stringify(target));
  }
});

test("missing labels or a malformed fingerprint are skipped", async () => {
  const rundeck = fakeRundeck();
  const { remediator } = harness(rundeck);
  const withoutAction = alert();
  delete (withoutAction.labels as Record<string, string>).sentinel_action;

  assert.equal((await remediator.handle(withoutAction)).status, "invalid");
  assert.equal((await remediator.handle(alert({ fingerprint: "fp; id" }))).status, "invalid");
  assert.equal((await remediator.handle(alert({ startsAt: "yesterday" }))).status, "invalid");
  assert.equal((await remediator.handle({ status: "firing", labels: { sentinel_class: "remediable" } })).status, "invalid");
  assert.equal(rundeck.runs.length, 0);
});

test("a target the live job does not list is refused before any run, and not retried", async () => {
  const rundeck = fakeRundeck();
  const { remediator, records } = harness(rundeck);
  const unlisted = alert({ labels: { sentinel_target: "platform-prod/datastreaming-prod/postgres" } });

  const result = await remediator.handle(unlisted);
  const repeat = await remediator.handle(unlisted);

  assert.equal(result.status, "refused");
  assert.match(result.status === "refused" ? result.reason : "", /not one of the job's values/);
  assert.equal(repeat.status, "duplicate");
  assert.equal(rundeck.runs.length, 0);
  assert.equal(records.get("0123456789abcdef")?.outcome, "refused");
});

test("a job that no longer declares an option it is sent, or no longer enforces its targets, is refused", async () => {
  const withoutIncident = AGENT_JOB_OPTIONS.filter((option) => option.name !== "incident");
  const freeTarget = AGENT_JOB_OPTIONS.map((option) => (option.name === "target" ? { ...option, enforced: false } : option));
  for (const options of [withoutIncident, freeTarget]) {
    const rundeck = fakeRundeck({ options });
    const result = await harness(rundeck).remediator.handle(alert());
    assert.equal(result.status, "refused");
    assert.equal(rundeck.runs.length, 0);
  }
});

test("a Rundeck refusal is logged, recorded, never thrown and never retried", async () => {
  const rundeck = fakeRundeck({
    run: async () => {
      throw new RundeckError("run job x", 400, "api.error.job.options-invalid", "Option 'target' value is not allowed");
    },
  });
  const { remediator, records, logs } = harness(rundeck);

  const result = await remediator.handle(alert());
  const repeat = await remediator.handle(alert());

  assert.equal(result.status, "refused");
  assert.equal(repeat.status, "duplicate");
  assert.equal(rundeck.runs.length, 1);
  assert.match(records.get("0123456789abcdef")?.detail ?? "", /options-invalid/);
  assert.match(logs.join("\n"), /refused actions\/restart_otel_agent_pod .* not retried/);
});

test("Rundeck unreachable or timing out is logged and not thrown; the episode is not retried", async () => {
  const failures = [
    new OperationTimeoutError("Rundeck run job x", 10_000),
    new TypeError("fetch failed"),
    new RundeckError("run job x", 503, undefined, "Service Unavailable"),
  ];
  for (const failure of failures) {
    const rundeck = fakeRundeck({
      run: async () => {
        throw failure;
      },
    });
    const { remediator, logs } = harness(rundeck);

    const result = await remediator.handle(alert());
    const repeat = await remediator.handle(alert());

    assert.equal(result.status, "failed", failure.message);
    assert.equal(repeat.status, "duplicate");
    assert.equal(rundeck.runs.length, 1);
    assert.match(logs.join("\n"), /failed actions\/restart_otel_agent_pod/);
  }
});

test("a job lookup that fails is logged and not thrown", async () => {
  const rundeck = fakeRundeck({
    find: async () => {
      throw new RundeckError("find job actions/restart_otel_agent_pod", 403, "api.error.item.unauthorized", "Not authorized");
    },
  });
  const result = await harness(rundeck).remediator.handle(alert());
  assert.equal(result.status, "refused");
  assert.equal(rundeck.runs.length, 0);
});

test("when the claim cannot be written, nothing runs and the next repeat may try again", async () => {
  const rundeck = fakeRundeck();
  let writable = false;
  const { remediator, records } = harness(rundeck, {
    persist: () => {
      if (!writable) throw new Error("ENOSPC");
    },
  });

  const first = await remediator.handle(alert());
  assert.equal(first.status, "not_persisted");
  assert.equal(rundeck.finds.length + rundeck.runs.length, 0);
  assert.equal(records.size, 0);

  writable = true;
  assert.equal((await remediator.handle(alert())).status, "started");
  assert.equal(rundeck.runs.length, 1);
});

test("only sentinel_class=remediable entries are remediable, whatever the JSON holds", () => {
  assert.equal(isRemediable(alert()), true);
  assert.equal(isRemediable(alert({ labels: { sentinel_class: "hop" } })), false);
  for (const value of [null, undefined, 1, "remediable", [], {}, { labels: null }, { labels: "x" }]) {
    assert.equal(isRemediable(value), false, JSON.stringify(value));
  }
});

test("the shipped allowlist is exactly the two OTel restarts and the Skupper controller restart, in sentinel's actions group", () => {
  assert.deepEqual(readRemediationConfig(DEFAULT_REMEDIATION_CONFIG_PATH), {
    rundeckProject: "sentinel",
    jobGroup: "actions",
    actions: ["restart_otel_agent_pod", "restart_otel_collector", "restart_skupper_controller"],
  });
});

test("an invalid allowlist refuses to load", () => {
  const dir = mkdtempSync(join(tmpdir(), "sre-remediation-config-"));
  const cases: Array<[string, unknown]> = [
    ["free-form", { rundeckProject: "sentinel", jobGroup: "actions", actions: ["restart_*"] }],
    ["empty", { rundeckProject: "sentinel", jobGroup: "actions", actions: [] }],
    ["repeated", { rundeckProject: "sentinel", jobGroup: "actions", actions: ["a", "a"] }],
    ["unknown key", { rundeckProject: "sentinel", jobGroup: "actions", actions: ["a"], targets: [] }],
  ];
  for (const [name, content] of cases) {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify(content));
    assert.throws(() => readRemediationConfig(path), /is invalid/, name);
  }
  assert.throws(() => readRemediationConfig(join(dir, "missing.json")), /cannot read/);
});


// -- Fix alongside the ticket (B7) ----------------------------------------------------------

const SKUPPER_TARGET = "platform-dev/infrastructure/skupper-controller";
const SKUPPER_OPTIONS: RundeckJobOption[] = [
  { name: "target", enforced: true, values: [SKUPPER_TARGET] },
  { name: "fingerprint", enforced: false, values: [] },
  { name: "incident", enforced: false, values: [] },
];
const EXECUTION_URL = "http://10.66.0.1:30440/project/sentinel/execution/show/42";
const FILED: TicketOutcome = { status: "filed", issueKey: "SDS-1234", url: "https://example.atlassian.net/browse/SDS-1234", created: true, regressionOf: undefined, warning: undefined };
const MINUTE = 60 * 1000;

function alongside(overrides: { status?: string; labels?: Record<string, string>; startsAt?: string; fingerprint?: string } = {}): IncomingAlert {
  return {
    status: overrides.status ?? "firing",
    labels: {
      alertname: "Hop down: skupper_link",
      sentinel_class: "hop",
      severity: "ticket",
      hop: "skupper_link",
      data_plane_id: "27",
      environment: "dev",
      sentinel_fix: "alongside",
      sentinel_action: "restart_skupper_controller",
      sentinel_target: SKUPPER_TARGET,
      ...overrides.labels,
    },
    startsAt: overrides.startsAt ?? "2026-10-28T08:40:00Z",
    fingerprint: overrides.fingerprint ?? "fedcba9876543210",
  };
}

function skupperRundeck(behaviour: FakeBehaviour = {}): FakeRundeck {
  return fakeRundeck({ options: SKUPPER_OPTIONS, run: async () => ({ id: 42, permalink: EXECUTION_URL }), ...behaviour });
}

test("an alert asking for its fix alongside is recognised by its sentinel_fix label, on any JSON value", () => {
  assert.equal(isFixAlongside(alongside()), true);
  assert.equal(isFixAlongside(alert()), false);
  assert.equal(isFixAlongside(alongside({ labels: { sentinel_fix: "remediable" } })), false);
  for (const value of [null, 5, "x", [], {}, { labels: null }, { labels: "x" }]) assert.equal(isFixAlongside(value), false);
});

test("a fix alongside runs the job with the SDS key as incident, follows it, and comments the success once", async () => {
  const rundeck = skupperRundeck({ statuses: ["running", "running", "succeeded"] });
  const { remediator, records, comments, sleeps } = harness(rundeck);

  assert.deepEqual(await remediator.handleAlongside(alongside(), FILED), { status: "started", executionId: 42 });
  await remediator.idle();

  assert.deepEqual(rundeck.runs, [{ jobId: JOB_ID, options: { target: SKUPPER_TARGET, fingerprint: "fedcba9876543210", incident: "SDS-1234" } }]);
  assert.deepEqual(sleeps, [5_000, 10_000], "polls with a doubling delay");
  assert.equal(comments.length, 1);
  assert.equal(comments[0].issueKey, "SDS-1234");
  assert.match(comments[0].text, /restart_skupper_controller on platform-dev\/infrastructure\/skupper-controller: SUCCEEDED/);
  assert.ok(comments[0].text.includes("Execution 42"));
  assert.ok(comments[0].text.includes(EXECUTION_URL));
  const record = records.get("fedcba9876543210");
  assert.equal(record?.incident, "SDS-1234");
  assert.equal(record?.reported, true);
});

test("a fix alongside runs once per (fingerprint, startsAt): a repeat is a duplicate and a new episode runs again", async () => {
  const rundeck = skupperRundeck();
  const { remediator, comments } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  const repeat = await remediator.handleAlongside(alongside(), FILED);
  const later = await remediator.handleAlongside(alongside({ startsAt: "2026-11-02T14:05:00Z" }), FILED);
  await remediator.idle();

  assert.equal(repeat.status, "duplicate");
  assert.equal(later.status, "started");
  assert.equal(rundeck.runs.length, 2);
  assert.equal(comments.length, 2);
});

test("the once-per-episode rule survives a restart, through the store on disk", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "sre-remediation-")), "sentinel-remediations.json");
  const first = skupperRundeck();
  const store = createRemediationStore({ path, now: () => Date.UTC(2026, 9, 28, 9, 0) });
  const before = store.load();
  const run = harness(first, { records: before, persist: () => store.save(before) });
  await run.remediator.handleAlongside(alongside(), FILED);
  await run.remediator.idle();

  const second = skupperRundeck();
  const after = createRemediationStore({ path, now: () => Date.UTC(2026, 9, 28, 9, 5) }).load();
  const restarted = harness(second, { records: after });
  const repeat = await restarted.remediator.handleAlongside(alongside(), FILED);
  restarted.remediator.resume();
  await restarted.remediator.idle();

  assert.equal(first.runs.length, 1);
  assert.equal(repeat.status, "duplicate");
  assert.equal(second.runs.length, 0);
  assert.equal(restarted.comments.length, 0, "the outcome was already commented before the restart");
});

test("without an SDS issue the fix does not run, and it says so loudly", async () => {
  const cases: Array<[string, TicketOutcome | undefined, RegExp]> = [
    ["no ticket outcome", undefined, /not of a ticket kind/],
    ["filing failed", { status: "failed", reason: "Jira search failed with HTTP 503" }, /no SDS issue: Jira search failed with HTTP 503/],
  ];
  for (const [name, ticket, expected] of cases) {
    const rundeck = skupperRundeck();
    const { remediator, records, logs, comments } = harness(rundeck);

    const result = await remediator.handleAlongside(alongside(), ticket);

    assert.equal(result.status, "no_incident", name);
    assert.equal(rundeck.finds.length + rundeck.runs.length, 0, name);
    assert.equal(records.size, 0, name);
    assert.equal(comments.length, 0, name);
    assert.match(logs.join("\n"), /ERROR: fix alongside not run/, name);
    assert.match(logs.join("\n"), expected, name);
  }
});

test("a failed filing does not use up the episode: the same alert with an issue key runs", async () => {
  const rundeck = skupperRundeck();
  const { remediator } = harness(rundeck);

  await remediator.handleAlongside(alongside(), { status: "failed", reason: "down" });
  const retry = await remediator.handleAlongside(alongside(), FILED);

  assert.equal(retry.status, "started");
});

test("a resolved fix-alongside alert runs nothing", async () => {
  const rundeck = skupperRundeck();
  const { remediator, records } = harness(rundeck);

  assert.deepEqual(await remediator.handleAlongside(alongside({ status: "resolved" }), FILED), { status: "ignored_resolved" });
  assert.equal(rundeck.finds.length + rundeck.runs.length, 0);
  assert.equal(records.size, 0);
});

test("an action outside the allowlist, or a target that is not a plain path, never reaches Rundeck", async () => {
  // restart_uninstrumented_workload is deliberately not allowlisted here (bug #17 is outside this change)
  for (const labels of <Array<Record<string, string>>>[{ sentinel_action: "restart_uninstrumented_workload" }, { sentinel_action: "restart_deployment" }, { sentinel_target: "platform-dev/../x" }, { sentinel_target: "" }]) {
    const rundeck = skupperRundeck();
    const { remediator, records } = harness(rundeck);

    const result = await remediator.handleAlongside(alongside({ labels }), FILED);

    assert.equal(result.status, "invalid", JSON.stringify(labels));
    assert.equal(rundeck.finds.length + rundeck.runs.length, 0);
    assert.equal(records.size, 0);
  }
});

test("a target the live job does not list is refused before the run, and the refusal is commented", async () => {
  const rundeck = skupperRundeck({ options: [{ name: "target", enforced: true, values: ["platform-prod/infrastructure/skupper-controller"] }, ...SKUPPER_OPTIONS.slice(1)] });
  const { remediator, comments, records } = harness(rundeck);

  const result = await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(result.status, "refused");
  assert.equal(rundeck.runs.length, 0);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].issueKey, "SDS-1234");
  assert.match(comments[0].text, /REFUSED before it ran, no execution was started: target .* is not one of the job's values/);
  assert.equal(records.get("fedcba9876543210")?.reported, true);
});

test("a Rundeck 4xx on the run is a refusal, commented with Rundeck's own code", async () => {
  const rundeck = skupperRundeck({ run: async () => Promise.reject(new RundeckError("run job", 409, "api.error.execution.conflict", "Job is already running")) });
  const { remediator, comments } = harness(rundeck);

  const result = await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(result.status, "refused");
  assert.match(comments[0].text, /REFUSED before it ran.*Job is already running \(api\.error\.execution\.conflict\)/);
});

test("Rundeck down at the run is commented as not run, and is not retried", async () => {
  const rundeck = skupperRundeck({ find: async () => Promise.reject(new OperationTimeoutError("Rundeck find job", 10_000)) });
  const { remediator, comments } = harness(rundeck);

  const result = await remediator.handleAlongside(alongside(), FILED);
  const repeat = await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(result.status, "failed");
  assert.equal(repeat.status, "duplicate");
  assert.equal(comments.length, 1);
  assert.match(comments[0].text, /NOT RUN, Rundeck could not be asked.*timed out after 10000 ms/);
});

test("a breaker that refuses is reported as the breaker, with its last output and the execution link", async () => {
  const rundeck = skupperRundeck({
    statuses: ["running", "failed"],
    failedStep: { number: 2, output: ["checking limits", "fleet breaker: 6 action runs in the last hour (limit 6)"] },
  });
  const { remediator, comments } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(comments.length, 1);
  assert.match(comments[0].text, /REFUSED by the circuit breaker \(step 2\. breaker, execution status failed\)/);
  assert.match(comments[0].text, /Its last output: fleet breaker: 6 action runs in the last hour \(limit 6\)/);
  assert.ok(comments[0].text.includes(EXECUTION_URL));
});

test("a failed verify step is reported as a failure at that step", async () => {
  const rundeck = skupperRundeck({ statuses: ["failed"], failedStep: { number: 4, output: ["link did not come back within 10m"] } });
  const { remediator, comments } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.match(comments[0].text, /FAILED at step 4\. verify \(execution status failed\)\. Its last output: link did not come back within 10m/);
  assert.doesNotMatch(comments[0].text, /breaker/);
});

test("an execution that finishes failed with no step to name, or whose step cannot be read, still says how it ended", async () => {
  const unnamed = skupperRundeck({ statuses: ["aborted"], failedStep: undefined });
  const a = harness(unnamed);
  await a.remediator.handleAlongside(alongside(), FILED);
  await a.remediator.idle();
  assert.match(a.comments[0].text, /FAILED at an unidentified step \(execution status aborted\)/);

  const unreadable = skupperRundeck({ statuses: ["failed"], failedStep: new RundeckError("read state", 500, undefined, "boom") });
  const b = harness(unreadable);
  await b.remediator.handleAlongside(alongside(), FILED);
  await b.remediator.idle();
  assert.match(b.comments[0].text, /FAILED at an unidentified step.*The failed step could not be read: .*boom/);
});

test("an execution that never finishes is followed to the job's timeout plus grace, then reported still running", async () => {
  const rundeck = skupperRundeck({ statuses: ["running"], timeout: "30m" });
  const { remediator, comments, sleeps } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
  assert.ok(waited <= 32 * MINUTE, `waited ${waited} ms, past the 30 min timeout plus 2 min grace`);
  assert.ok(waited > 30 * MINUTE, `waited only ${waited} ms`);
  assert.deepEqual(sleeps.slice(0, 6), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000], "backs off to a ceiling");
  assert.equal(comments.length, 1);
  assert.match(comments[0].text, /still running after \d+ min; the agent stopped watching it/);
  assert.ok(rundeck.reads > 1 && rundeck.reads < 100, `${rundeck.reads} reads`);
});

test("a job with no timeout is followed no longer than the agent's own ceiling", async () => {
  const rundeck = skupperRundeck({ statuses: ["running"], timeout: undefined });
  const { remediator, comments, sleeps } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.ok(sleeps.reduce((sum, ms) => sum + ms, 0) <= 60 * MINUTE);
  assert.match(comments[0].text, /still running/);
});

test("a Rundeck that stops answering while the run is followed ends in an unknown outcome, not a loop", async () => {
  const rundeck = skupperRundeck({ statuses: [new RundeckError("read execution 42", 503, undefined, "down")] });
  const { remediator, comments, logs } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(rundeck.reads, 5);
  assert.match(comments[0].text, /OUTCOME UNKNOWN. Rundeck could not be read 5 times in a row/);
  assert.match(logs.join("\n"), /could not read execution 42 \(1\/5\)/);
});

test("a read that fails once is not the end: the follow carries on to the real outcome", async () => {
  const rundeck = skupperRundeck({ statuses: ["running", new RundeckError("read execution 42", 502, undefined, "blip"), "succeeded"] });
  const { remediator, comments } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.match(comments[0].text, /SUCCEEDED/);
});

test("Jira down when the outcome is ready: retried with backoff, then logged loudly and left for the next start", async () => {
  const rundeck = skupperRundeck();
  const down = new JiraError("add comment", 503, "Service Unavailable");
  const { remediator, comments, logs, sleeps, records } = harness(rundeck, { commentFailures: { count: 99, error: down } });

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(comments.length, 0);
  assert.deepEqual(sleeps.slice(-2), [2_000, 4_000], "three attempts, doubling the delay");
  assert.match(logs.join("\n"), /could not comment the outcome of .* on SDS-1234; it is retried at the next start.*HTTP 503.*SUCCEEDED/);
  const record = records.get("fedcba9876543210");
  assert.equal(record?.reported, undefined);
  assert.match(record?.report ?? "", /SUCCEEDED/);
});

test("a comment Jira refuses for good is not retried", async () => {
  const rundeck = skupperRundeck();
  const { remediator, logs, sleeps } = harness(rundeck, { commentFailures: { count: 99, error: new JiraError("add comment", 403, "forbidden") } });

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.deepEqual(sleeps, [], "no retry delay");
  assert.match(logs.join("\n"), /could not comment the outcome/);
});

test("the next start posts the comment Jira was down for, once", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "sre-remediation-")), "sentinel-remediations.json");
  const store = createRemediationStore({ path, now: () => Date.UTC(2026, 9, 28, 9, 0) });
  const before = store.load();
  const down = harness(skupperRundeck(), { records: before, persist: () => store.save(before), commentFailures: { count: 99, error: new JiraError("add comment", 503, "down") } });
  await down.remediator.handleAlongside(alongside(), FILED);
  await down.remediator.idle();

  const after = createRemediationStore({ path, now: () => Date.UTC(2026, 9, 28, 9, 5) }).load();
  const restarted = harness(skupperRundeck(), { records: after, persist: () => store.save(after) });
  restarted.remediator.resume();
  await restarted.remediator.idle();
  restarted.remediator.resume();
  await restarted.remediator.idle();

  assert.equal(restarted.comments.length, 1);
  assert.equal(restarted.comments[0].issueKey, "SDS-1234");
  assert.match(restarted.comments[0].text, /SUCCEEDED/);
  assert.equal(after.get("fedcba9876543210")?.reported, true);
});

test("a restart mid-run: the next start follows the execution on and comments its outcome", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "sre-remediation-")), "sentinel-remediations.json");
  const store = createRemediationStore({ path, now: () => Date.UTC(2026, 9, 28, 9, 0) });
  const before = store.load();
  // The process dies right after the run starts: the follow never gets to finish
  const dying = skupperRundeck({ statuses: () => new Promise(() => {}) });
  const first = harness(dying, { records: before, persist: () => store.save(before) });
  await first.remediator.handleAlongside(alongside(), FILED);

  const after = createRemediationStore({ path, now: () => Date.UTC(2026, 9, 28, 9, 5) }).load();
  assert.equal(after.get("fedcba9876543210")?.outcome, "started");
  const second = skupperRundeck({ statuses: ["succeeded"] });
  const restarted = harness(second, { records: after, persist: () => store.save(after) });
  restarted.remediator.resume();
  await restarted.remediator.idle();

  assert.equal(second.runs.length, 0, "the run is not repeated");
  assert.equal(restarted.comments.length, 1);
  assert.match(restarted.comments[0].text, /SUCCEEDED/);
});

test("a restart between the claim and the run is reported as an unknown outcome, never re-run", async () => {
  const claimed: RemediationRecord = {
    fingerprint: "fedcba9876543210",
    startsAt: "2026-10-28T08:40:00Z",
    alertName: "Hop down: skupper_link",
    action: "restart_skupper_controller",
    target: SKUPPER_TARGET,
    claimedAt: Date.UTC(2026, 9, 28, 8, 41),
    outcome: "claimed",
    executionId: undefined,
    executionUrl: undefined,
    detail: undefined,
    incident: "SDS-1234",
  };
  const rundeck = skupperRundeck();
  const { remediator, comments } = harness(rundeck, { records: new Map([[claimed.fingerprint, claimed]]) });

  remediator.resume();
  await remediator.idle();

  assert.equal(rundeck.runs.length, 0);
  assert.match(comments[0].text, /OUTCOME UNKNOWN. The agent restarted before it recorded whether Rundeck started a run/);
});

test("stage 1 is unchanged: no issue on the record, the execution is not followed, nothing is commented", async () => {
  const rundeck = fakeRundeck();
  const { remediator, records, comments, sleeps } = harness(rundeck);

  assert.deepEqual(await remediator.handle(alert()), { status: "started", executionId: 42 });
  await remediator.idle();
  remediator.resume();
  await remediator.idle();

  assert.deepEqual(rundeck.runs[0].options.incident, "none");
  assert.equal(rundeck.reads, 0);
  assert.deepEqual(comments, []);
  assert.deepEqual(sleeps, []);
  const record = records.get("0123456789abcdef");
  assert.equal("incident" in (record ?? {}), false);
  assert.equal(record?.pollUntil, undefined);
});

test("a job timeout the agent cannot read stops a fix alongside, but never a stage-1 run", async () => {
  const stage1 = fakeRundeck({ timeout: "1h 30m" });
  assert.equal((await harness(stage1).remediator.handle(alert())).status, "started");

  const unreadable = skupperRundeck({ timeout: "1h 30m" });
  const { remediator, comments } = harness(unreadable);
  const result = await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  assert.equal(result.status, "refused");
  assert.equal(unreadable.runs.length, 0);
  assert.match(comments[0].text, /REFUSED before it ran.*timeout cannot be read/);
});

test("a job whose timeout is 0 (none) is followed to the agent's own ceiling", async () => {
  const rundeck = skupperRundeck({ statuses: ["running"], timeout: "0" });
  const { remediator, sleeps } = harness(rundeck);

  await remediator.handleAlongside(alongside(), FILED);
  await remediator.idle();

  const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
  assert.ok(waited > 50 * MINUTE && waited <= 60 * MINUTE, `waited ${waited} ms`);
});

test("a new episode does not drop the comment an earlier one still owes its issue", async () => {
  const records = new Map<string, RemediationRecord>();
  const down = harness(skupperRundeck(), { records, commentFailures: { count: 3, error: new JiraError("add comment", 503, "down") } });
  await down.remediator.handleAlongside(alongside(), FILED);
  await down.remediator.idle();
  assert.equal(records.get("fedcba9876543210")?.reported, undefined, "the first episode's comment is owed");

  const next = await down.remediator.handleAlongside(alongside({ startsAt: "2026-11-02T14:05:00Z" }), { ...FILED, issueKey: "SDS-2000" });
  await down.remediator.idle();

  assert.equal(next.status, "started");
  assert.deepEqual(down.comments.map((c) => c.issueKey).sort(), ["SDS-1234", "SDS-2000"]);
});
