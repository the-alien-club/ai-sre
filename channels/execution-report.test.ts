// Tests for following a Rundeck execution and wording its outcome. Run with: npm test
//
// The paths through a whole fix are in sentinel-remediation.test.ts; these pin the loop's bounds
// and the comment retries on their own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { describeNotRun, describeOutcome, watchExecution, withCommentRetries, COMMENT_ATTEMPTS } from "./execution-report.js";
import { JiraError } from "./jira-client.js";

function watcher(statuses: Array<string | Error>, deadlineMs: number) {
  let clock = 0;
  const sleeps: number[] = [];
  const logs: string[] = [];
  let reads = 0;
  return {
    sleeps,
    logs,
    reads: () => reads,
    run: () =>
      watchExecution({
        rundeck: {
          execution: async () => {
            const answer = statuses[Math.min(reads++, statuses.length - 1)];
            if (answer instanceof Error) throw answer;
            return { status: answer };
          },
          failedStep: async () => ({ number: 3, output: ["x"] }),
        },
        executionId: 7,
        deadline: deadlineMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        now: () => clock,
        log: (line) => logs.push(line),
      }),
  };
}

test("an execution that succeeds on the first read ends the watch with no wait", async () => {
  const w = watcher(["succeeded"], 60_000);
  assert.deepEqual(await w.run(), { kind: "succeeded" });
  assert.deepEqual(w.sleeps, []);
});

test("the delay doubles from 5 s to a 60 s ceiling", async () => {
  const w = watcher(["running"], 10 * 60_000);
  await w.run();
  assert.deepEqual(w.sleeps.slice(0, 7), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
});

test("no look is taken that would start past the deadline", async () => {
  const w = watcher(["running"], 20_000);

  const outcome = await w.run();

  assert.equal(outcome.kind, "still_running");
  assert.deepEqual(w.sleeps, [5_000, 10_000], "after 15 s the next 20 s wait would overshoot 20 s");
});

test("every non-success status that is not in progress is a failure, scheduled and running are not", async () => {
  for (const status of ["failed", "aborted", "timedout", "failed-with-retry", "other"]) {
    const outcome = await watcher([status], 60_000).run();
    assert.equal(outcome.kind, "failed", status);
  }
  const scheduled = await watcher(["scheduled", "running", "succeeded"], 60_000).run();
  assert.equal(scheduled.kind, "succeeded");
});

test("five reads in a row that fail end the watch as unknown, and a success in between resets the count", async () => {
  const err = new Error("connection refused");
  const dead = watcher([err], 60 * 60_000);
  assert.equal((await dead.run()).kind, "unknown");
  assert.equal(dead.reads(), 5);

  const flaky = watcher([err, err, err, err, "running", err, err, err, err, "succeeded"], 60 * 60_000);
  assert.equal((await flaky.run()).kind, "succeeded");
});

test("the outcome wording names the step, the breaker, the execution and the status", () => {
  const subject = { action: "restart_skupper_controller", target: "platform-dev/infrastructure/skupper-controller", executionId: 42, executionUrl: "http://r/42" };
  const failed = { kind: "failed" as const, status: "failed", step: { number: 4, output: ["", " not  back "] }, stepDetailError: undefined };

  assert.equal(
    describeOutcome(subject, failed, "4. verify"),
    "Sentinel fix restart_skupper_controller on platform-dev/infrastructure/skupper-controller: FAILED at step 4. verify (execution status failed). Its last output: not back Execution 42: http://r/42."
  );
  assert.match(describeOutcome(subject, failed, "2. breaker"), /REFUSED by the circuit breaker/);
  assert.match(describeOutcome({ ...subject, executionId: undefined }, { kind: "succeeded" }, undefined), /SUCCEEDED\.$/);
  assert.match(describeNotRun(subject, "refused", "no\nway"), /REFUSED before it ran, no execution was started: no way$/);
});

test("a comment is tried COMMENT_ATTEMPTS times on transient errors, and not again on a permanent one", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);

  await assert.rejects(
    withCommentRetries(async () => {
      calls++;
      throw new JiraError("add comment", 502, "bad gateway");
    }, sleep),
    /HTTP 502/
  );
  assert.equal(calls, COMMENT_ATTEMPTS);
  assert.deepEqual(sleeps, [2_000, 4_000]);

  calls = 0;
  await assert.rejects(
    withCommentRetries(async () => {
      calls++;
      throw new JiraError("add comment", 404, "no such issue");
    }, sleep),
    /HTTP 404/
  );
  assert.equal(calls, 1);

  calls = 0;
  await withCommentRetries(async () => {
    if (++calls < 3) throw new JiraError("add comment", 429, "slow down");
  }, sleep);
  assert.equal(calls, 3);
});
