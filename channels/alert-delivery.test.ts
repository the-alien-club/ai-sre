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
import type { LiveThread, ResolvedReplier } from "./resolved-reply.js";
import { createFlapHold, FLAP_HOLD_MS } from "./alert-hold.js";
import { deliverAlerts, releaseHeldAlerts, type AlertmanagerAlert, type AlertmanagerPayload } from "./alert-delivery.js";
import { createAlertTicketer, type AlertTicketer, type TicketKinds, type TicketOutcome } from "./alert-ticket.js";
import type { AlertTicketRecord } from "./alert-ticket-store.js";
import type { JiraClient } from "./jira-client.js";

const NO_TICKETS: AlertTicketer = { ticketFor: async () => undefined };

const STARTS_AT = "2026-10-28T08:40:00.123456789Z";

function alert(overrides: Partial<AlertmanagerAlert> = {}): AlertmanagerAlert {
  return {
    status: "firing",
    labels: { alertname: "High Error Rate", severity: "critical", sentinel_class: "journey" },
    annotations: { summary: "5xx above 5%" },
    startsAt: STARTS_AT,
    endsAt: "0001-01-01T00:00:00Z",
    fingerprint: "a1b2c3d4e5f60718",
    ...overrides,
  };
}

/** A legacy alert: no sentinel_class label, so the flap hold applies. */
function legacy(overrides: Partial<AlertmanagerAlert> = {}): AlertmanagerAlert {
  return alert({ labels: { alertname: "Pod CrashLooping", severity: "warning" }, fingerprint: "legacyfp00000001", ...overrides });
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

/** The live escalation threads the harness knows, by fingerprint. */
const THREAD: LiveThread = { channel: "C0SRE", threadTs: "1700000000.000100", alertName: "High Error Rate", environment: "prod" };

function harness(
  options: {
    failPushes?: number;
    threads?: Record<string, LiveThread>;
    failReplies?: number;
    holdPath?: string;
    deferStart?: boolean;
    /** What the ticketer answers; none by default. */
    ticket?: TicketOutcome;
    /** A real ticketer instead of a canned answer. */
    ticketer?: AlertTicketer;
  } = {}
) {
  let clock = Date.parse("2026-10-28T09:00:00Z");
  let failuresLeft = options.failPushes ?? 0;
  let replyFailuresLeft = options.failReplies ?? 0;
  const replies: Array<{ thread: LiveThread; alert: AlertmanagerAlert }> = [];
  const pushed: AlertmanagerAlert[] = [];
  /** One entry per push to the session: the alerts that message listed. */
  const pushes: AlertmanagerAlert[][] = [];
  const remediated: AlertmanagerAlert[] = [];
  const ticketAsks: Array<{ groupLabels: Record<string, string> | undefined; alerts: AlertmanagerAlert[] }> = [];
  const fixes: Array<{ alert: AlertmanagerAlert; ticket: TicketOutcome | undefined }> = [];
  const pushedTickets: Array<TicketOutcome | undefined> = [];
  const logs: string[] = [];
  const dedupe = createAlertDedupe({ now: () => clock });
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const flapHold = createFlapHold({
    path: options.holdPath,
    now: () => clock,
    log: () => {},
    schedule: (fn, ms) => {
      const timer = { at: clock + ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const resolvedReplier: ResolvedReplier = {
    find: (fingerprint) => options.threads?.[fingerprint],
    reply: async (thread, a) => {
      if (replyFailuresLeft > 0) {
        replyFailuresLeft--;
        throw new Error("slack chat.postMessage refused: channel_not_found");
      }
      replies.push({ thread, alert: a });
    },
  };
  const deps = {
    dedupe,
    flapHold,
    resolvedReplier,
    push: async (sent: AlertmanagerAlert[] | AlertmanagerAlert, _status?: unknown, ticket?: TicketOutcome) => {
      pushedTickets.push(ticket);
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error("agent notification timed out after 10000 ms");
      }
      const group = Array.isArray(sent) ? sent : [sent];
      pushes.push(group);
      pushed.push(...group);
    },
    remediate: (a: AlertmanagerAlert) => {
      remediated.push(a);
    },
    ticketer:
      options.ticketer !== undefined
        ? options.ticketer
        : options.ticket === undefined
        ? NO_TICKETS
        : {
            ticketFor: async (group: { groupLabels: Record<string, string> | undefined }, alerts: AlertmanagerAlert[], asked?: { onlyIfUnrecorded?: boolean }) => {
              // A canned answer stands for a group that has its issue: a retry has nothing to file
              if (asked?.onlyIfUnrecorded) return undefined;
              ticketAsks.push({ groupLabels: group.groupLabels, alerts });
              return options.ticket;
            },
          },
    fixAlongside: (alert: AlertmanagerAlert, ticket: TicketOutcome | undefined) => {
      fixes.push({ alert, ticket });
    },
    log: (line: string) => logs.push(line),
  };
  const start = () => flapHold.start((alerts, groupStatus) => releaseHeldAlerts(alerts, groupStatus, deps));
  if (options.deferStart !== true) start();
  return {
    pushed,
    pushes,
    pushedTickets,
    ticketAsks,
    fixes,
    replies,
    remediated,
    logs,
    dedupe,
    advance: (ms: number) => {
      clock += ms;
    },
    deliver: (body: AlertmanagerPayload) => deliverAlerts(body, deps),
    flapHold,
    /** Fires every timer that is due at the current clock, and waits for its release. */
    runTimers: async () => {
      for (const timer of timers.filter((t) => !t.cancelled && t.at <= clock)) {
        timer.cancelled = true;
        timer.fn();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    /** What the process does at startup: restore the held batches, release the due ones. */
    start,
  };
}

test("the second Alertmanager's copy 1 s later is not pushed, and is counted", async () => {
  const h = harness();

  const first = await h.deliver(payload([alert()], "am-s"));
  h.advance(1000);
  const second = await h.deliver(payload([alert()], "am-r"));

  assert.equal(h.pushed.length, 1);
  assert.deepEqual(first, { httpStatus: 200, counts: { received: 1, pushed: 1, remediable: 0, failed: 0, duplicates: 0, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 0 } });
  assert.deepEqual(second, { httpStatus: 200, counts: { received: 1, pushed: 0, remediable: 0, failed: 0, duplicates: 1, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 0 } });
  assert.deepEqual(h.logs, [
    `[signoz-webhook] pushed alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}"`,
    `[signoz-webhook] dropped duplicate alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}": first accepted 1 s ago`,
  ]);
});

test("a resolve of the same fingerprint and startsAt is not swallowed by its firing as a duplicate", async () => {
  const h = harness();

  await h.deliver(payload([alert()], "am-s"));
  h.advance(60_000);
  const resolved = await h.deliver(payload([alert({ status: "resolved", endsAt: "2026-10-28T09:01:00Z" })], "am-s"));

  // Not a duplicate of its firing: it is a resolve, handled as one (dropped, no thread)
  assert.equal(resolved.counts.duplicates, 0);
  assert.equal(resolved.counts.resolvedDropped, 1);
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
  const common = { remediate: () => {}, ticketer: NO_TICKETS, fixAlongside: () => {}, log: () => {}, resolvedReplier: { find: () => undefined, reply: async () => {} }, flapHold: createFlapHold({ now: () => clock }) };

  await deliverAlerts(payload([alert()], "am-s"), {
    ...common,
    dedupe: createAlertDedupe({ path, now: () => clock }),
    push: async (a) => void pushedBefore.push(...a),
  });
  // The nightly restart: a new process, a new dedupe, the same file
  const after = await deliverAlerts(payload([alert()], "am-s"), {
    ...common,
    dedupe: createAlertDedupe({ path, now: () => clock + 6 * 60 * 60 * 1000 }),
    push: async (a) => void pushedAfter.push(...a),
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
  assert.deepEqual(result.counts, { received: 2, pushed: 1, remediable: 0, failed: 0, duplicates: 1, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 0 });
});

test("a failed push is not an acceptance: the other Alertmanager's copy still gets through", async () => {
  const h = harness({ failPushes: 1 });

  const first = await h.deliver(payload([alert()], "am-s"));
  h.advance(30_000);
  const second = await h.deliver(payload([alert()], "am-r"));

  assert.equal(first.httpStatus, 207);
  assert.deepEqual(first.counts, { received: 1, pushed: 0, remediable: 0, failed: 1, duplicates: 0, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 0 });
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
  assert.deepEqual(second.counts, { received: 1, pushed: 0, remediable: 1, failed: 0, duplicates: 0, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 0 });
});

test("each pushed alert is logged once with its fingerprint, status and startsAt, and nothing else", async () => {
  const h = harness();
  const secretive = alert({
    fingerprint: "ffff000011112222",
    startsAt: "2026-10-28T08:41:00Z",
    labels: { alertname: "High Error Rate", severity: "critical", sentinel_class: "hop", db_password: "hunter2" },
    annotations: { summary: "token=abc123" },
  });

  await h.deliver(payload([alert(), secretive], "am-s"));

  assert.deepEqual(h.logs, [
    `[signoz-webhook] pushed alert fingerprint="a1b2c3d4e5f60718" status="firing" startsAt="${STARTS_AT}"`,
    `[signoz-webhook] pushed alert fingerprint="ffff000011112222" status="firing" startsAt="2026-10-28T08:41:00Z"`,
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

// -- B2: a resolve never reaches the session ------------------------------------------------

const RESOLVED = { status: "resolved" as const, endsAt: "2026-10-28T09:05:00Z" };

test("a resolved alert with no escalation thread does not reach the session", async () => {
  const h = harness();

  const result = await h.deliver(payload([alert(RESOLVED)], "am-s"));

  assert.equal(h.pushed.length, 0);
  assert.equal(h.replies.length, 0);
  assert.deepEqual(result, {
    httpStatus: 200,
    counts: { received: 1, pushed: 0, remediable: 0, failed: 0, duplicates: 0, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 1 },
  });
  assert.deepEqual(h.logs, [`[signoz-webhook] dropped resolved alert fingerprint="a1b2c3d4e5f60718" status="resolved" startsAt="${STARTS_AT}": no live escalation thread`]);
});

test("a resolved alert with a live escalation thread is answered in that thread, and does not reach the session", async () => {
  const h = harness({ threads: { a1b2c3d4e5f60718: THREAD } });

  const result = await h.deliver(payload([alert(RESOLVED)], "am-s"));

  assert.equal(h.pushed.length, 0);
  assert.deepEqual(h.replies, [{ thread: THREAD, alert: alert(RESOLVED) }]);
  assert.equal(result.counts.resolvedReplied, 1);
  assert.equal(result.counts.pushed, 0);
  assert.deepEqual(h.logs, [
    `[signoz-webhook] answered resolved alert fingerprint="a1b2c3d4e5f60718" status="resolved" startsAt="${STARTS_AT}" in its escalation thread "1700000000.000100"`,
  ]);
});

test("the second Alertmanager's copy of a resolve is not answered in the thread twice", async () => {
  const h = harness({ threads: { a1b2c3d4e5f60718: THREAD } });

  await h.deliver(payload([alert(RESOLVED)], "am-s"));
  h.advance(30_000);
  const second = await h.deliver(payload([alert(RESOLVED)], "am-r"));

  assert.equal(h.replies.length, 1);
  assert.equal(second.counts.duplicates, 1);
});

test("a resolved alert whose thread reply fails goes to the session, so the resolution is never lost", async () => {
  const h = harness({ threads: { a1b2c3d4e5f60718: THREAD }, failReplies: 1 });

  const result = await h.deliver(payload([alert(RESOLVED)], "am-s"));

  assert.deepEqual(
    h.pushed.map((a) => a.status),
    ["resolved"]
  );
  assert.equal(result.counts.resolvedReplied, 0);
  assert.match(h.logs[0], /could not answer resolved alert .* pushing it to the agent: slack chat.postMessage refused: channel_not_found/);
});

test("a resolved alert that cannot be keyed has no thread to find: dropped, not pushed", async () => {
  const h = harness({ threads: { "": THREAD } });

  const result = await h.deliver(payload([alert({ ...RESOLVED, fingerprint: "" })], "am-s"));

  assert.equal(h.pushed.length, 0);
  assert.equal(result.counts.resolvedDropped, 1);
});

test("in one payload, the firing alert is pushed and the resolved one is answered in its thread", async () => {
  const h = harness({ threads: { resolvedfp: THREAD } });

  const result = await h.deliver(payload([alert(), alert({ ...RESOLVED, fingerprint: "resolvedfp" })], "am-s"));

  assert.deepEqual(
    h.pushed.map((a) => a.fingerprint),
    ["a1b2c3d4e5f60718"]
  );
  assert.equal(h.replies.length, 1);
  assert.equal(result.counts.pushed, 1);
});

// -- B4: one push per notification, listing only the alerts not yet seen --------------------

function burst(fingerprints: string[]): AlertmanagerAlert[] {
  return fingerprints.map((fingerprint) => alert({ fingerprint, labels: { alertname: "Falco Suspicious Process", severity: "warning", sentinel_class: "hop" } }));
}

test("a notification of 3 new alerts is one push listing all 3", async () => {
  const h = harness();

  const result = await h.deliver(payload(burst(["n1", "n2", "n3"]), "am-s"));

  assert.equal(h.pushes.length, 1);
  assert.deepEqual(
    h.pushes[0].map((a) => a.fingerprint),
    ["n1", "n2", "n3"]
  );
  assert.equal(result.counts.pushed, 3);
});

test("a group of 5 with 3 already seen is one push listing the 2 new ones", async () => {
  const h = harness();
  await h.deliver(payload(burst(["s1", "s2", "s3"]), "am-s"));
  h.advance(60_000);

  const result = await h.deliver(payload(burst(["s1", "s2", "s3", "n1", "n2"]), "am-r"));

  assert.equal(h.pushes.length, 2);
  assert.deepEqual(
    h.pushes[1].map((a) => a.fingerprint),
    ["n1", "n2"]
  );
  assert.deepEqual(result.counts, { received: 5, pushed: 2, remediable: 0, failed: 0, duplicates: 3, held: 0, flapping: 0, resolvedReplied: 0, resolvedDropped: 0 });
});

test("a group whose alerts were all seen is not pushed at all", async () => {
  const h = harness();
  await h.deliver(payload(burst(["s1", "s2"]), "am-s"));

  const result = await h.deliver(payload(burst(["s1", "s2"]), "am-s"));

  assert.equal(h.pushes.length, 1);
  assert.equal(result.counts.pushed, 0);
});

test("a failed group push fails every alert in it and releases their keys", async () => {
  const h = harness({ failPushes: 1 });

  const first = await h.deliver(payload(burst(["n1", "n2"]), "am-s"));
  const retry = await h.deliver(payload(burst(["n1", "n2"]), "am-r"));

  assert.equal(first.httpStatus, 207);
  assert.equal(first.counts.failed, 2);
  assert.equal(h.logs.filter((line) => line.includes("could not push alert")).length, 2);
  assert.deepEqual(
    h.pushes[0].map((a) => a.fingerprint),
    ["n1", "n2"]
  );
  assert.equal(retry.counts.duplicates, 0);
});

test("resolved alerts in the notification are not listed in the push", async () => {
  const h = harness();

  await h.deliver(payload([...burst(["n1", "n2"]), alert({ fingerprint: "r1", ...RESOLVED })], "am-s"));

  assert.equal(h.pushes.length, 1);
  assert.deepEqual(
    h.pushes[0].map((a) => a.fingerprint),
    ["n1", "n2"]
  );
});

// -- B3: the flap hold, for legacy alerts only ----------------------------------------------

const HOLD = FLAP_HOLD_MS;

test("a legacy alert is held, not pushed, when it fires", async () => {
  const h = harness();

  const result = await h.deliver(payload([legacy()], "am-s"));

  assert.equal(h.pushes.length, 0);
  assert.equal(result.counts.held, 1);
  assert.equal(h.flapHold.size(), 1);
});

test("a legacy alert that resolves inside the hold is dropped as flapping and never reaches the session", async () => {
  const h = harness();

  await h.deliver(payload([legacy()], "am-s"));
  h.advance(4 * 60 * 1000);
  const resolved = await h.deliver(payload([legacy({ ...RESOLVED })], "am-s"));
  h.advance(HOLD);
  await h.runTimers();

  assert.equal(h.pushes.length, 0);
  assert.equal(h.replies.length, 0);
  assert.equal(h.flapHold.size(), 0);
  assert.equal(resolved.counts.flapping, 1);
  assert.equal(resolved.counts.resolvedDropped, 0);
  assert.ok(h.logs.includes(`[signoz-webhook] dropped flapping alert fingerprint="legacyfp00000001" status="resolved" startsAt="${STARTS_AT}": it resolved 240 s into its 10 min hold`));
});

test("a legacy alert still firing after the hold is pushed, once, with its notification", async () => {
  const h = harness();

  await h.deliver(payload([legacy(), legacy({ fingerprint: "legacyfp00000002" })], "am-s"));
  h.advance(HOLD - 1);
  await h.runTimers();
  assert.equal(h.pushes.length, 0);
  h.advance(1);
  await h.runTimers();

  assert.equal(h.pushes.length, 1);
  assert.deepEqual(
    h.pushes[0].map((a) => a.fingerprint),
    ["legacyfp00000001", "legacyfp00000002"]
  );
  assert.equal(h.flapHold.size(), 0);
});

test("when one of two held alerts of a notification flaps, the other is still pushed alone after the hold", async () => {
  const h = harness();

  await h.deliver(payload([legacy(), legacy({ fingerprint: "legacyfp00000002" })], "am-s"));
  h.advance(60_000);
  await h.deliver(payload([legacy({ fingerprint: "legacyfp00000002", ...RESOLVED })], "am-s"));
  h.advance(HOLD);
  await h.runTimers();

  assert.deepEqual(
    h.pushes.map((group) => group.map((a) => a.fingerprint)),
    [["legacyfp00000001"]]
  );
});

test("a sentinel_class alert is never held: journeys, hops and any other class are pushed at once", async () => {
  for (const sentinelClass of ["journey", "hop", "remediable-stage2", ""]) {
    const h = harness();

    const result = await h.deliver(payload([alert({ labels: { alertname: "Journey down: login", severity: "critical", sentinel_class: sentinelClass } })], "am-s"));

    assert.equal(h.pushes.length, 1, `class "${sentinelClass}" must be pushed at once`);
    assert.equal(result.counts.held, 0);
    assert.equal(h.flapHold.size(), 0);
  }
});

test("a critical legacy alert is held like any other legacy alert", async () => {
  const h = harness();

  await h.deliver(payload([legacy({ labels: { alertname: "Pod CrashLooping", severity: "critical" } })], "am-s"));

  assert.equal(h.pushes.length, 0);
  assert.equal(h.flapHold.size(), 1);
});

test("the other Alertmanager's copy of a held alert is a duplicate, not a second hold", async () => {
  const h = harness();

  await h.deliver(payload([legacy()], "am-s"));
  h.advance(30_000);
  const second = await h.deliver(payload([legacy()], "am-r"));

  assert.equal(second.counts.duplicates, 1);
  assert.equal(h.flapHold.size(), 1);
});

test("a legacy alert that cannot be keyed is pushed at once: its resolve could never cancel a hold", async () => {
  const h = harness();

  await h.deliver(payload([legacy({ fingerprint: "" })], "am-s"));

  assert.equal(h.pushes.length, 1);
  assert.equal(h.flapHold.size(), 0);
});

test("a held alert survives a restart: the batch is restored, still flaps, and is otherwise pushed on time", async () => {
  const holdPath = join(mkdtempSync(join(tmpdir(), "alert-held-")), "alert-held.json");
  const before = harness({ holdPath });
  await before.deliver(payload([legacy()], "am-s"));

  // The nightly restart: new process, same files. The held alert must not be lost.
  const after = harness({ holdPath, deferStart: true });
  after.start();
  assert.equal(after.flapHold.size(), 1);
  after.advance(HOLD);
  await after.runTimers();

  assert.equal(after.pushes.length, 1);
  assert.equal(after.pushes[0][0].fingerprint, "legacyfp00000001");
});

test("a held alert that resolves after a restart is still dropped as flapping", async () => {
  const holdPath = join(mkdtempSync(join(tmpdir(), "alert-held-")), "alert-held.json");
  await harness({ holdPath }).deliver(payload([legacy()], "am-s"));

  const after = harness({ holdPath, deferStart: true });
  after.start();
  const resolved = await after.deliver(payload([legacy({ ...RESOLVED })], "am-s"));
  after.advance(HOLD);
  await after.runTimers();

  assert.equal(resolved.counts.flapping, 1);
  assert.equal(after.pushes.length, 0);
});

test("a held alert whose push fails after the hold releases its key, so the next repeat is not dropped as a copy", async () => {
  const h = harness({ failPushes: 1 });

  await h.deliver(payload([legacy()], "am-s"));
  h.advance(HOLD);
  await h.runTimers();
  const repeat = await h.deliver(payload([legacy()], "am-s"));

  assert.ok(h.logs.some((line) => line.includes("could not push alert")));
  assert.equal(repeat.counts.duplicates, 0);
  assert.equal(h.flapHold.size(), 1);
});


// -- SDS issue at creation, and the fix alongside it ---------------------------------

const FILED: TicketOutcome = { status: "filed", issueKey: "SDS-1234", url: "https://example.atlassian.net/browse/SDS-1234", created: true, regressionOf: undefined, warning: undefined };
const HOP_DOWN = {
  labels: { alertname: "Hop down: skupper_link", severity: "ticket", sentinel_class: "hop", hop: "skupper_link", environment: "dev" },
};
const ALONGSIDE_LABELS = {
  ...HOP_DOWN.labels,
  sentinel_fix: "alongside",
  sentinel_action: "restart_skupper_controller",
  sentinel_target: "platform-dev/infrastructure/skupper-controller",
};

test("the ticketer is asked once per notification, with the group labels and the firing alerts, before the push", async () => {
  const h = harness({ ticket: FILED });

  await h.deliver({ ...payload([alert(HOP_DOWN)], "am-s"), groupLabels: { hop: "skupper_link" } });

  assert.equal(h.ticketAsks.length, 1);
  assert.deepEqual(h.ticketAsks[0].groupLabels, { hop: "skupper_link" });
  assert.equal(h.ticketAsks[0].alerts.length, 1);
  assert.deepEqual(h.pushedTickets, [FILED]);
});

test("a copy of the group dropped as a duplicate never reaches the ticketer", async () => {
  const h = harness({ ticket: FILED });

  await h.deliver(payload([alert(HOP_DOWN)], "am-s"));
  await h.deliver(payload([alert(HOP_DOWN)], "am-r"));

  assert.equal(h.ticketAsks.length, 1);
  assert.equal(h.pushes.length, 1);
});

test("a resolve is not ticketed", async () => {
  const h = harness({ ticket: FILED, threads: { a1b2c3d4e5f60718: THREAD } });

  await h.deliver(payload([alert({ ...HOP_DOWN, ...RESOLVED })], "am-s"));

  assert.equal(h.ticketAsks.length, 0);
});

test("a failed filing is logged, and the alert is still pushed with the failure", async () => {
  const failed: TicketOutcome = { status: "failed", reason: "Jira search failed with HTTP 503" };
  const h = harness({ ticket: failed });

  const result = await h.deliver(payload([alert(HOP_DOWN)], "am-s"));

  assert.equal(result.httpStatus, 200);
  assert.equal(h.pushes.length, 1);
  assert.deepEqual(h.pushedTickets, [failed]);
  assert.ok(h.logs.some((line) => line.includes("ERROR: no SDS issue") && line.includes("HTTP 503")));
});

test("a fix-alongside alert is handed to the fixer with the ticket, and still pushed", async () => {
  const h = harness({ ticket: FILED });

  await h.deliver(payload([alert({ labels: ALONGSIDE_LABELS })], "am-s"));

  assert.equal(h.fixes.length, 1);
  assert.equal(h.fixes[0].alert.labels.sentinel_action, "restart_skupper_controller");
  assert.deepEqual(h.fixes[0].ticket, FILED);
  assert.equal(h.pushes.length, 1);
  assert.equal(h.remediated.length, 0, "it is not a stage-1 remediable alert");
});

test("a fix-alongside alert with no ticket outcome is still handed to the fixer, which refuses it loudly", async () => {
  const h = harness();

  await h.deliver(payload([alert({ labels: ALONGSIDE_LABELS })], "am-s"));

  assert.equal(h.fixes.length, 1);
  assert.equal(h.fixes[0].ticket, undefined);
});

test("an ordinary alert is not handed to the fixer", async () => {
  const h = harness({ ticket: FILED });

  await h.deliver(payload([alert(HOP_DOWN)], "am-s"));

  assert.equal(h.fixes.length, 0);
});


// -- One issue per group, whichever Alertmanager delivers --------------------------------------

const HOP_KINDS: TicketKinds = new Set([JSON.stringify(["hop", "ticket"])]);

interface CountingJira extends JiraClient {
  created: string[][];
  labelled: Map<string, string>;
  comments: string[];
}

/** A Jira that finds an issue by its labels, as the real one does. */
function countingJira(): CountingJira {
  const labelled = new Map<string, string>();
  const created: string[][] = [];
  const comments: string[] = [];
  return {
    created,
    labelled,
    comments,
    async search(jql) {
      const label = /labels = "([^"]+)"/.exec(jql)?.[1] ?? "";
      const key = labelled.get(label);
      return key === undefined ? [] : [{ key, summary: "s", done: false }];
    },
    async getIssue(key) {
      return { key, done: false };
    },
    async createIssue(issue) {
      const key = `SDS-${100 + created.length}`;
      created.push(issue.labels);
      for (const label of issue.labels) labelled.set(label, key);
      return key;
    },
    async linkTypes() {
      return ["Relates"];
    },
    async linkIssues() {},
    async addComment(key) {
      comments.push(key);
    },
    browseUrl: (key) => `https://example.atlassian.net/browse/${key}`,
  };
}

const GROUP_LABELS = { hop: "skupper_link", data_plane_id: "27", cluster_slug: "alien-hosted-1771536058706", environment: "dev" };

function groupPayload(alerts: AlertmanagerAlert[], from: "am-s" | "am-r"): AlertmanagerPayload {
  return {
    ...payload(alerts, from),
    // As the two Alertmanagers write them: the same group, a different key and receiver
    groupKey: from === "am-s" ? '{}/{sentinel_route="am-s"}:{hop="skupper_link"}' : '{}:{hop="skupper_link"}',
    groupLabels: GROUP_LABELS,
  };
}

test("two alerts of one group delivered first by different Alertmanagers share one issue", async () => {
  const jira = countingJira();
  const records = new Map<string, AlertTicketRecord>();
  const ticketer = createAlertTicketer({ jira, records, persist: () => {}, loadKinds: async () => HOP_KINDS, callTimeoutMs: 100, budgetMs: 1000, log: () => {} });
  const h = harness({ ticketer });
  const first = alert({ ...HOP_DOWN, fingerprint: "aaaaaaaaaaaaaaaa" });
  const second = alert({ ...HOP_DOWN, fingerprint: "bbbbbbbbbbbbbbbb" });

  await h.deliver(groupPayload([first], "am-s"));
  h.advance(60_000);
  await h.deliver(groupPayload([second], "am-r"));

  assert.equal(jira.created.length, 1, "the group's issue is found by its label, not filed again");
  assert.deepEqual(jira.comments, ["SDS-100"], "and the second alert is recorded on it as a comment");
  assert.deepEqual(h.pushedTickets.map((t) => (t?.status === "filed" ? t.issueKey : undefined)), ["SDS-100", "SDS-100"]);
});

// -- A failed filing is retried, and a restart during it loses nothing ------------------------------

test("an alert whose filing failed gets its issue and its fix when it is re-sent, though the session already has it", async () => {
  const jira = countingJira();
  let jiraDown = true;
  const search = jira.search.bind(jira);
  jira.search = async (jql, max) => {
    if (jiraDown) throw new Error("Jira search failed with HTTP 503");
    return search(jql, max);
  };
  const records = new Map<string, AlertTicketRecord>();
  const ticketer = createAlertTicketer({ jira, records, persist: () => {}, loadKinds: async () => HOP_KINDS, callTimeoutMs: 100, budgetMs: 1000, log: () => {} });
  const h = harness({ ticketer });
  const fixing = alert({ labels: ALONGSIDE_LABELS });

  await h.deliver(groupPayload([fixing], "am-s"));
  assert.deepEqual(h.fixes.map((f) => f.ticket?.status), ["failed"], "the fixer is told there is no issue, and refuses");
  assert.equal(h.pushedTickets[0]?.status, "failed");

  jiraDown = false;
  h.advance(60_000);
  const resent = await h.deliver(groupPayload([fixing], "am-r"));

  assert.equal(resent.counts.duplicates, 1, "the session is not pushed the alert again");
  assert.equal(h.pushes.length, 1);
  assert.equal(jira.created.length, 1, "the issue is filed on the re-send");
  assert.deepEqual(h.fixes.map((f) => f.ticket?.status), ["failed", "filed"]);
  const late = h.fixes[1].ticket;
  assert.equal(late?.status === "filed" ? late.issueKey : undefined, "SDS-100");
});

test("a re-sent alert whose group already has its issue costs no Jira call and starts no second fix", async () => {
  const jira = countingJira();
  const records = new Map<string, AlertTicketRecord>();
  const ticketer = createAlertTicketer({ jira, records, persist: () => {}, loadKinds: async () => HOP_KINDS, callTimeoutMs: 100, budgetMs: 1000, log: () => {} });
  const h = harness({ ticketer });
  const fixing = alert({ labels: ALONGSIDE_LABELS });

  await h.deliver(groupPayload([fixing], "am-s"));
  h.advance(60_000);
  await h.deliver(groupPayload([fixing], "am-r"));

  assert.equal(jira.created.length, 1);
  assert.equal(h.fixes.length, 1);
});

test("a restart while the issue is being filed does not turn the alert's retry into a dropped duplicate", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "alert-delivery-")), "alert-dedupe.json");
  const clock = Date.parse("2026-10-28T09:00:00Z");
  let release: () => void = () => {};
  const slow: AlertTicketer = { ticketFor: () => new Promise((resolve) => (release = () => resolve(undefined))) };
  const common = { remediate: () => {}, fixAlongside: () => {}, log: () => {}, resolvedReplier: { find: () => undefined, reply: async () => {} }, flapHold: createFlapHold({ now: () => clock }) };
  const pushedAfter: AlertmanagerAlert[] = [];

  const filing = deliverAlerts(groupPayload([alert(HOP_DOWN)], "am-s"), { ...common, ticketer: slow, dedupe: createAlertDedupe({ path, now: () => clock }), push: async () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  // The process dies here: a new one reads the file the old one wrote so far
  const after = await deliverAlerts(groupPayload([alert(HOP_DOWN)], "am-r"), {
    ...common,
    ticketer: NO_TICKETS,
    dedupe: createAlertDedupe({ path, now: () => clock + 20_000 }),
    push: async (a) => void pushedAfter.push(...a),
  });
  release();
  await filing;

  assert.equal(after.counts.duplicates, 0);
  assert.equal(pushedAfter.length, 1, "the retry reaches the session");
});

test("the claim is on disk once the push is done", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "alert-delivery-")), "alert-dedupe.json");
  const clock = Date.parse("2026-10-28T09:00:00Z");
  const common = { remediate: () => {}, fixAlongside: () => {}, ticketer: NO_TICKETS, log: () => {}, resolvedReplier: { find: () => undefined, reply: async () => {} }, flapHold: createFlapHold({ now: () => clock }) };

  await deliverAlerts(groupPayload([alert(HOP_DOWN)], "am-s"), { ...common, dedupe: createAlertDedupe({ path, now: () => clock }), push: async () => {} });
  const again = await deliverAlerts(groupPayload([alert(HOP_DOWN)], "am-s"), { ...common, dedupe: createAlertDedupe({ path, now: () => clock }), push: async () => {} });

  assert.equal(again.counts.duplicates, 1);
});
