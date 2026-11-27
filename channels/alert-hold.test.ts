// Tests for the flap hold's own bounds: persistence, restart and timers. Run with: npm test
//
// What the hold does to an alert's path is tested through deliverAlerts in alert-delivery.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AlertmanagerAlert } from "./alert-delivery.js";
import { createFlapHold, FLAP_HOLD_MS, isHoldable } from "./alert-hold.js";

function alert(fingerprint: string, labels: Record<string, string> = { alertname: "x" }): AlertmanagerAlert {
  return { status: "firing", labels, annotations: {}, startsAt: "2026-10-28T08:40:00Z", endsAt: "0001-01-01T00:00:00Z", fingerprint };
}

function fakeTimers() {
  let clock = 1_000_000;
  const timers: Array<{ at: number; ms: number; fn: () => void; cancelled: boolean }> = [];
  return {
    now: () => clock,
    schedule: (fn: () => void, ms: number) => {
      const timer = { at: clock + ms, ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    timers,
    /** Moves the clock without firing any timer: the process was not running. */
    jump: (ms: number) => {
      clock += ms;
    },
    advance: async (ms: number) => {
      clock += ms;
      for (const timer of timers.filter((t) => !t.cancelled && t.at <= clock)) {
        timer.cancelled = true;
        timer.fn();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "alert-hold-")), "data", "alert-held.json");
}

test("only an alert with no sentinel_class label, and an identity, is holdable", () => {
  assert.equal(isHoldable(alert("a")), true);
  assert.equal(isHoldable(alert("a", { sentinel_class: "journey" })), false);
  assert.equal(isHoldable(alert("a", { sentinel_class: "" })), false);
  assert.equal(isHoldable(alert("")), false);
  assert.equal(isHoldable({ ...alert("a"), startsAt: "" }), false);
});

test("a batch is released once, after the hold, with its alerts and group status", async () => {
  const t = fakeTimers();
  const released: Array<{ alerts: string[]; status: string }> = [];
  const hold = createFlapHold({ now: t.now, schedule: t.schedule });
  hold.start(async (alerts, status) => void released.push({ alerts: alerts.map((a) => a.fingerprint), status }));

  hold.hold([alert("a"), alert("b")], "firing");
  assert.equal(t.timers[0].ms, FLAP_HOLD_MS);
  await t.advance(FLAP_HOLD_MS - 1);
  assert.equal(released.length, 0);
  await t.advance(1);

  assert.deepEqual(released, [{ alerts: ["a", "b"], status: "firing" }]);
  assert.equal(hold.size(), 0);
});

test("cancelling the last alert of a batch cancels its timer, and nothing is released", async () => {
  const t = fakeTimers();
  const released: string[][] = [];
  const hold = createFlapHold({ now: t.now, schedule: t.schedule });
  hold.start(async (alerts) => void released.push(alerts.map((a) => a.fingerprint)));
  hold.hold([alert("a")], "firing");

  await t.advance(60_000);
  assert.deepEqual(hold.cancel("a", "2026-10-28T08:40:00Z"), { heldMs: 60_000 });
  assert.equal(t.timers[0].cancelled, true);
  await t.advance(FLAP_HOLD_MS);

  assert.deepEqual(released, []);
  assert.equal(hold.cancel("a", "2026-10-28T08:40:00Z"), undefined);
});

test("cancel matches the fingerprint and startsAt, not the fingerprint alone", () => {
  const t = fakeTimers();
  const hold = createFlapHold({ now: t.now, schedule: t.schedule });
  hold.start(async () => {});
  hold.hold([alert("a")], "firing");

  assert.equal(hold.cancel("a", "2026-10-28T09:00:00Z"), undefined);
  assert.equal(hold.size(), 1);
});

test("a restart re-arms a batch for its remaining time, and releases it exactly then", async () => {
  const path = tempPath();
  const t = fakeTimers();
  const first = createFlapHold({ path, now: t.now, schedule: t.schedule });
  first.start(async () => {});
  first.hold([alert("a")], "firing");
  await t.advance(4 * 60 * 1000);

  const released: string[][] = [];
  const second = createFlapHold({ path, now: t.now, schedule: t.schedule, log: () => {} });
  second.start(async (alerts) => void released.push(alerts.map((a) => a.fingerprint)));
  assert.equal(second.size(), 1);
  assert.equal(t.timers.at(-1)?.ms, FLAP_HOLD_MS - 4 * 60 * 1000);
  await t.advance(FLAP_HOLD_MS - 4 * 60 * 1000);

  assert.deepEqual(released, [["a"]]);
});

test("a batch that came due while the process was down is released at once on startup, not dropped", async () => {
  const path = tempPath();
  const t = fakeTimers();
  const first = createFlapHold({ path, now: t.now, schedule: t.schedule });
  first.start(async () => {});
  first.hold([alert("a")], "firing");
  t.jump(3 * FLAP_HOLD_MS);

  const released: string[][] = [];
  const second = createFlapHold({ path, now: t.now, schedule: t.schedule, log: () => {} });
  second.start(async (alerts) => void released.push(alerts.map((a) => a.fingerprint)));
  assert.equal(t.timers.at(-1)?.ms, 0);
  await t.advance(0);

  assert.deepEqual(released, [["a"]]);
});

test("the file keeps a batch until its release returned, and drops it after", async () => {
  const path = tempPath();
  const t = fakeTimers();
  let finish: () => void = () => {};
  const hold = createFlapHold({ path, now: t.now, schedule: t.schedule });
  hold.start(() => new Promise<void>((resolve) => (finish = resolve)));
  hold.hold([alert("a")], "firing");

  await t.advance(FLAP_HOLD_MS);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).length, 1, "released but not finished: still on disk");
  assert.equal(hold.cancel("a", "2026-10-28T08:40:00Z"), undefined, "an alert being released can no longer be cancelled");
  finish();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), []);
});

test("an unreadable or malformed file is reported as an error and never stops the start", () => {
  const path = tempPath();
  const t = fakeTimers();
  const logs: string[] = [];
  createFlapHold({ path, now: t.now, schedule: t.schedule }).start(async () => {});
  const good = createFlapHold({ path, now: t.now, schedule: t.schedule });
  good.start(async () => {});
  good.hold([alert("a")], "firing");
  const stored = JSON.parse(readFileSync(path, "utf8"));

  writeFileSync(path, JSON.stringify([...stored, { id: 1 }]), "utf8");
  const partial = createFlapHold({ path, now: t.now, schedule: t.schedule, log: (line) => logs.push(line) });
  partial.start(async () => {});
  assert.equal(partial.size(), 1);
  assert.match(logs.join("\n"), /ERROR: dropped 1 malformed batch\(es\)/);

  writeFileSync(path, "{nope", "utf8");
  createFlapHold({ path, now: t.now, schedule: t.schedule, log: (line) => logs.push(line) }).start(async () => {});
  assert.match(logs.join("\n"), /ERROR: .* is not valid JSON; the alerts it held are lost/);
});

test("hold before start, a second start, and a hold that bounds nothing are refused", () => {
  const hold = createFlapHold({});
  assert.throws(() => hold.hold([alert("a")], "firing"), /not started/);
  hold.start(async () => {});
  assert.throws(() => hold.start(async () => {}), /already started/);
  assert.throws(() => createFlapHold({ holdMs: 0 }), RangeError);
});

test("a clock set back cannot park a batch for longer than the hold", async () => {
  const path = tempPath();
  const t = fakeTimers();
  const first = createFlapHold({ path, now: t.now, schedule: t.schedule });
  first.start(async () => {});
  first.hold([alert("a")], "firing");

  const later = createFlapHold({ path, now: () => t.now() - 24 * 60 * 60 * 1000, schedule: t.schedule, log: () => {} });
  later.start(async () => {});

  assert.equal(t.timers.at(-1)?.ms, FLAP_HOLD_MS);
});
