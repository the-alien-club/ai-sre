// Tests for the dedupe of alert deliveries across the two Alertmanagers. Run with: npm test
//
// AM-S (VM-A) and AM-R (Railway) deliver every alert to POST /alert: the same fingerprint,
// status and startsAt, a different receiver and groupKey, seconds to minutes apart. The
// session must see one of them, and must still see a resolve, a later re-notification, and
// any alert that cannot be keyed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAlertDedupe, DEDUPE_TTL_MS } from "./alert-dedupe.js";
import { deliverAlerts, type AlertmanagerAlert, type AlertmanagerPayload } from "./alert-delivery.js";

const STARTS_AT = "2026-10-28T08:40:00.123456789Z";

function alert(overrides: Partial<AlertmanagerAlert> = {}): AlertmanagerAlert {
  return {
    status: "firing",
    labels: { alertname: "High Error Rate", severity: "critical" },
    annotations: { summary: "5xx above 5%" },
    startsAt: STARTS_AT,
    endsAt: "0001-01-01T00:00:00Z",
    fingerprint: "a1b2c3d4e5f60718",
    ...overrides,
  };
}

function payload(alerts: AlertmanagerAlert[], from: "am-s" | "am-r"): AlertmanagerPayload {
  return {
    version: "4",
    groupKey: from === "am-s" ? '{}/{sentinel_route="am-s"}:{alertname="High Error Rate"}' : '{}:{alertname="High Error Rate"}',
    status: alerts.some((a) => a.status === "firing") ? "firing" : "resolved",
    receiver: from === "am-s" ? "sre-agent" : "sre-agent-railway",
    groupLabels: {},
    commonLabels: {},
    commonAnnotations: {},
    alerts,
  };
}

function harness(options: { failPushes?: number } = {}) {
  let clock = Date.parse("2026-10-28T09:00:00Z");
  let failuresLeft = options.failPushes ?? 0;
  const pushed: AlertmanagerAlert[] = [];
  const remediated: AlertmanagerAlert[] = [];
  const logs: string[] = [];
  const dedupe = createAlertDedupe({ now: () => clock });
  const deps = {
    dedupe,
    push: async (a: AlertmanagerAlert) => {
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error("agent notification timed out after 10000 ms");
      }
      pushed.push(a);
    },
    remediate: (a: AlertmanagerAlert) => {
      remediated.push(a);
    },
    log: (line: string) => logs.push(line),
  };
  return {
    pushed,
    remediated,
    logs,
    dedupe,
    advance: (ms: number) => {
      clock += ms;
    },
    deliver: (body: AlertmanagerPayload) => deliverAlerts(body, deps),
  };
}

test("the second Alertmanager's copy 1 s later is not pushed, and is counted", async () => {
  const h = harness();

  const first = await h.deliver(payload([alert()], "am-s"));
  h.advance(1000);
  const second = await h.deliver(payload([alert()], "am-r"));

  assert.equal(h.pushed.length, 1);
  assert.deepEqual(first, { httpStatus: 200, counts: { received: 1, pushed: 1, remediable: 0, failed: 0, duplicates: 0 } });
  assert.deepEqual(second, { httpStatus: 200, counts: { received: 1, pushed: 0, remediable: 0, failed: 0, duplicates: 1 } });
  assert.deepEqual(h.logs, [
    `[signoz-webhook] pushed alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}"`,
    `[signoz-webhook] dropped duplicate alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}": first accepted 1 s ago`,
  ]);
});

test("a resolve of the same fingerprint and startsAt is not swallowed by its firing", async () => {
  const h = harness();

  await h.deliver(payload([alert()], "am-s"));
  h.advance(60_000);
  const resolved = await h.deliver(payload([alert({ status: "resolved", endsAt: "2026-10-28T09:01:00Z" })], "am-s"));

  assert.equal(h.pushed.length, 2);
  assert.deepEqual(
    h.pushed.map((a) => a.status),
    ["firing", "resolved"]
  );
  assert.equal(resolved.counts.duplicates, 0);
});

test("a repeat_interval re-send of a still-firing alert, hours later, is not pushed again", async () => {
  const h = harness();

  await h.deliver(payload([alert()], "am-s"));
  h.advance(4 * 60 * 60 * 1000);
  const repeat = await h.deliver(payload([alert()], "am-s"));
  h.advance(5 * 24 * 60 * 60 * 1000);
  const later = await h.deliver(payload([alert()], "am-r"));

  assert.equal(h.pushed.length, 1);
  assert.equal(repeat.counts.duplicates, 1);
  assert.equal(later.counts.duplicates, 1);
});

test("a copy just inside the ttl is still a duplicate, and one past it is pushed again", async () => {
  const h = harness();

  await h.deliver(payload([alert()], "am-s"));
  h.advance(DEDUPE_TTL_MS - 1);
  const inside = await h.deliver(payload([alert()], "am-r"));
  h.advance(1);
  const past = await h.deliver(payload([alert()], "am-r"));

  assert.equal(inside.counts.duplicates, 1);
  assert.equal(past.counts.duplicates, 0);
  assert.equal(h.pushed.length, 2);
});

test("after a resolve, a new episode of the same alert (new startsAt) is pushed", async () => {
  const h = harness();

  await h.deliver(payload([alert()], "am-s"));
  h.advance(60_000);
  await h.deliver(payload([alert({ status: "resolved", endsAt: "2026-10-28T09:01:00Z" })], "am-s"));
  h.advance(60_000);
  const again = await h.deliver(payload([alert({ startsAt: "2026-10-28T09:02:00Z" })], "am-s"));

  assert.equal(again.counts.duplicates, 0);
  assert.equal(h.pushed.filter((a) => a.status === "firing").length, 2);
});

test("a restart does not re-push: a fresh dedupe on the same file drops the re-sent firing alert", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "alert-delivery-")), "alert-dedupe.json");
  const clock = Date.parse("2026-10-28T09:00:00Z");
  const pushedBefore: AlertmanagerAlert[] = [];
  const pushedAfter: AlertmanagerAlert[] = [];
  const common = { remediate: () => {}, log: () => {} };

  await deliverAlerts(payload([alert()], "am-s"), {
    ...common,
    dedupe: createAlertDedupe({ path, now: () => clock }),
    push: async (a) => void pushedBefore.push(a),
  });
  // The nightly restart: a new process, a new dedupe, the same file
  const after = await deliverAlerts(payload([alert()], "am-s"), {
    ...common,
    dedupe: createAlertDedupe({ path, now: () => clock + 6 * 60 * 60 * 1000 }),
    push: async (a) => void pushedAfter.push(a),
  });

  assert.equal(pushedBefore.length, 1);
  assert.equal(pushedAfter.length, 0);
  assert.equal(after.counts.duplicates, 1);
});

test("an alert with an empty fingerprint is pushed on every delivery, warned about, and not recorded", async () => {
  const h = harness();

  for (const from of ["am-s", "am-r", "am-s"] as const) {
    const result = await h.deliver(payload([alert({ fingerprint: "" })], from));
    assert.equal(result.counts.duplicates, 0);
  }

  assert.equal(h.pushed.length, 3);
  assert.equal(h.dedupe.size(), 0);
  const warnings = h.logs.filter((line) => line.includes("WARNING"));
  assert.equal(warnings.length, 3);
  for (const line of warnings) assert.match(line, /WARNING: pushing an alert that cannot be deduplicated \(the alert has no fingerprint\)/);
  assert.equal(h.logs.filter((line) => line.startsWith('[signoz-webhook] pushed alert fingerprint="" status="firing"')).length, 3);
});

test("an alert with an empty startsAt is never deduped either", async () => {
  const h = harness();

  await h.deliver(payload([alert({ startsAt: "" })], "am-s"));
  await h.deliver(payload([alert({ startsAt: "" })], "am-r"));

  assert.equal(h.pushed.length, 2);
  assert.equal(h.dedupe.size(), 0);
});

test("two copies of one alert in a single payload push once", async () => {
  const h = harness();

  const result = await h.deliver(payload([alert(), alert()], "am-s"));

  assert.equal(h.pushed.length, 1);
  assert.deepEqual(result.counts, { received: 2, pushed: 1, remediable: 0, failed: 0, duplicates: 1 });
});

test("a failed push is not an acceptance: the other Alertmanager's copy still gets through", async () => {
  const h = harness({ failPushes: 1 });

  const first = await h.deliver(payload([alert()], "am-s"));
  h.advance(30_000);
  const second = await h.deliver(payload([alert()], "am-r"));

  assert.equal(first.httpStatus, 207);
  assert.deepEqual(first.counts, { received: 1, pushed: 0, remediable: 0, failed: 1, duplicates: 0 });
  assert.equal(second.counts.duplicates, 0);
  assert.equal(h.pushed.length, 1);
});

test("remediable alerts go to the remediator, keep its own dedupe, and are never counted as duplicates", async () => {
  const h = harness();
  const remediable = alert({ labels: { alertname: "Remediable: otel_agent", sentinel_class: "remediable" } });

  await h.deliver(payload([remediable], "am-s"));
  const second = await h.deliver(payload([remediable], "am-r"));

  assert.equal(h.remediated.length, 2);
  assert.equal(h.pushed.length, 0);
  assert.deepEqual(second.counts, { received: 1, pushed: 0, remediable: 1, failed: 0, duplicates: 0 });
});

test("each pushed alert is logged once with its fingerprint, status and startsAt, and nothing else", async () => {
  const h = harness();
  const secretive = alert({
    fingerprint: "ffff000011112222",
    status: "resolved",
    labels: { alertname: "High Error Rate", severity: "critical", db_password: "hunter2" },
    annotations: { summary: "token=abc123" },
  });

  await h.deliver(payload([alert(), secretive], "am-s"));

  assert.deepEqual(h.logs, [
    `[signoz-webhook] pushed alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}"`,
    `[signoz-webhook] pushed alert fingerprint="ffff000011112222" status="resolved" startsAt="${STARTS_AT}"`,
  ]);
  for (const line of h.logs) assert.doesNotMatch(line, /hunter2|abc123|High Error Rate/);
});

test("a duplicate's log line names it a duplicate, with its fingerprint, status and startsAt", async () => {
  const h = harness();
  const resolved = alert({ status: "resolved", endsAt: "2026-10-28T09:05:00Z" });

  await h.deliver(payload([resolved], "am-s"));
  h.advance(42_000);
  await h.deliver(payload([resolved], "am-r"));

  const duplicates = h.logs.filter((line) => line.includes("duplicate"));
  assert.deepEqual(duplicates, [
    `[signoz-webhook] dropped duplicate alert fingerprint="a1b2c3d4e5f60718" status="resolved" startsAt="${STARTS_AT}": first accepted 42 s ago`,
  ]);
});

test("a failed push is logged with the alert's identity, and is not logged as pushed", async () => {
  const h = harness({ failPushes: 1 });

  await h.deliver(payload([alert()], "am-s"));

  assert.deepEqual(h.logs, [
    `[signoz-webhook] could not push alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}" to the agent: agent notification timed out after 10000 ms`,
  ]);
});

test("a newline in a sender's field cannot forge a second log line", async () => {
  const h = harness();

  await h.deliver(payload([alert({ fingerprint: "abc\n[signoz-webhook] pushed alert forged" })], "am-s"));

  assert.equal(h.logs.length, 1);
  assert.doesNotMatch(h.logs[0], /\n/);
  assert.match(h.logs[0], /fingerprint="abc\\n\[signoz-webhook\] pushed alert forged"/);
});

test("remediable alerts are not logged as pushed", async () => {
  const h = harness();

  await h.deliver(payload([alert({ labels: { alertname: "Remediable: otel_agent", sentinel_class: "remediable" } })], "am-s"));

  assert.deepEqual(h.logs, []);
});
