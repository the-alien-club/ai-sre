// Tests for the alert dedupe store. Run with: npm test
//
// The delivery path is tested in alert-delivery.test.ts; this covers the store's own bounds:
// the key, the window, and the cap that keeps a flood from growing it without limit.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAlertDedupe, dedupeKey, DEDUPE_TTL_MS } from "./alert-dedupe.js";

const STARTS_AT = "2026-10-28T08:40:00Z";

function identity(fingerprint: string, status = "firing") {
  return { fingerprint, status, startsAt: STARTS_AT };
}

test("the key is fingerprint, status and startsAt, and nothing else", () => {
  assert.deepEqual(dedupeKey(identity("a1b2")), { key: `a1b2|firing|${STARTS_AT}` });
  assert.deepEqual(dedupeKey({ fingerprint: "", status: "firing", startsAt: STARTS_AT }), { reason: "the alert has no fingerprint" });
  assert.deepEqual(dedupeKey({ fingerprint: "a1b2", status: "firing", startsAt: undefined }), { reason: "the alert has no startsAt" });
  assert.deepEqual(dedupeKey({ fingerprint: 42, status: "firing", startsAt: STARTS_AT }), { reason: "the alert has no fingerprint" });
});

test("a duplicate reports how long ago the first copy was accepted", () => {
  let clock = 1_000_000;
  const dedupe = createAlertDedupe({ now: () => clock });

  assert.equal(dedupe.claim(identity("a")).kind, "first");
  clock += 42_000;
  assert.deepEqual(dedupe.claim(identity("a")), { kind: "duplicate", key: `a|firing|${STARTS_AT}`, ageMs: 42_000 });
});

test("entries past the window are pruned, and the store never holds more than its cap", () => {
  let clock = 0;
  const dedupe = createAlertDedupe({ now: () => clock, maxEntries: 3 });

  for (const fingerprint of ["a", "b", "c", "d"]) {
    assert.equal(dedupe.claim(identity(fingerprint)).kind, "first");
    clock += 1000;
  }
  assert.equal(dedupe.size(), 3);
  // "a" was the oldest and was dropped to make room, so it is accepted again
  assert.equal(dedupe.claim(identity("a")).kind, "first");
  assert.equal(dedupe.claim(identity("d")).kind, "duplicate");

  clock += DEDUPE_TTL_MS;
  assert.equal(dedupe.claim(identity("z")).kind, "first");
  assert.equal(dedupe.size(), 1);
});

test("a released key is accepted again", () => {
  const dedupe = createAlertDedupe({ now: () => 0 });
  const first = dedupe.claim(identity("a"));
  assert.equal(first.kind, "first");
  if (first.kind !== "first") return;

  dedupe.release(first.key);
  assert.equal(dedupe.claim(identity("a")).kind, "first");
});

test("a window or cap that bounds nothing is refused", () => {
  assert.throws(() => createAlertDedupe({ ttlMs: 0 }), RangeError);
  assert.throws(() => createAlertDedupe({ maxEntries: 0 }), RangeError);
});

function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "alert-dedupe-")), "data", "alert-dedupe.json");
}

test("a held key survives a restart: a fresh instance on the same file still drops it", () => {
  const path = tempPath();
  const before = createAlertDedupe({ path, now: () => 0 });
  assert.equal(before.claim(identity("a")).kind, "first");

  const after = createAlertDedupe({ path, now: () => 3_600_000 });
  assert.equal(after.size(), 1);
  assert.deepEqual(after.claim(identity("a")), { kind: "duplicate", key: `a|firing|${STARTS_AT}`, ageMs: 3_600_000 });
});

test("a released key is gone from the file too", () => {
  const path = tempPath();
  const before = createAlertDedupe({ path, now: () => 0 });
  const first = before.claim(identity("a"));
  assert.equal(first.kind, "first");
  if (first.kind !== "first") return;
  before.release(first.key);

  assert.equal(createAlertDedupe({ path, now: () => 0 }).claim(identity("a")).kind, "first");
});

test("keys older than the ttl are not restored", () => {
  const path = tempPath();
  createAlertDedupe({ path, now: () => 0 }).claim(identity("a"));

  const after = createAlertDedupe({ path, now: () => DEDUPE_TTL_MS, log: () => {} });
  assert.equal(after.size(), 0);
  assert.equal(after.claim(identity("a")).kind, "first");
});

test("a key is held for 7 days, and a re-send inside that is a duplicate", () => {
  let clock = 0;
  const dedupe = createAlertDedupe({ now: () => clock });
  dedupe.claim(identity("a"));

  clock = 3 * 24 * 60 * 60 * 1000;
  assert.equal(dedupe.claim(identity("a")).kind, "duplicate");
  clock = DEDUPE_TTL_MS - 1;
  assert.equal(dedupe.claim(identity("a")).kind, "duplicate");
  clock = DEDUPE_TTL_MS;
  assert.equal(dedupe.claim(identity("a")).kind, "first");
});

test("a corrupt or non-array file starts empty, says so, and is replaced on the next claim", () => {
  const path = tempPath();
  createAlertDedupe({ path }).claim(identity("seed"));
  writeFileSync(path, "{not json", "utf8");
  const logs: string[] = [];

  const dedupe = createAlertDedupe({ path, log: (line) => logs.push(line) });
  assert.equal(dedupe.size(), 0);
  assert.match(logs[0], /is not valid JSON/);

  writeFileSync(path, JSON.stringify({ a: 1 }), "utf8");
  const second = createAlertDedupe({ path, log: (line) => logs.push(line) });
  assert.equal(second.size(), 0);
  assert.match(logs[1], /is not an array/);

  second.claim(identity("a"));
  assert.equal(JSON.parse(readFileSync(path, "utf8")).length, 1);
});

test("malformed entries in the file are dropped and reported, the good ones kept", () => {
  const path = tempPath();
  createAlertDedupe({ path, now: () => 10 }).claim(identity("good"));
  const stored = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify([...stored, { key: 5 }, "x", { key: "k", acceptedAt: "never" }]), "utf8");
  const logs: string[] = [];

  const dedupe = createAlertDedupe({ path, now: () => 10, log: (line) => logs.push(line) });

  assert.equal(dedupe.size(), 1);
  assert.match(logs[0], /dropped 3 expired or malformed key\(s\)/);
});

test("a file that cannot be written is reported as an error, and the keys still hold in memory", () => {
  const logs: string[] = [];
  // A directory that is a file: mkdir fails on the first write
  const file = join(mkdtempSync(join(tmpdir(), "alert-dedupe-")), "a-file");
  writeFileSync(file, "", "utf8");
  const dedupe = createAlertDedupe({ path: join(file, "sub", "held.json"), log: (line) => logs.push(line) });
  assert.equal(dedupe.claim(identity("a")).kind, "first");
  assert.equal(dedupe.claim(identity("a")).kind, "duplicate");
  assert.ok(logs.some((line) => /ERROR: failed to persist held keys/.test(line)));
});

test("a claim made with deferPersist is held in memory at once but reaches the disk only on flush", () => {
  const path = join(mkdtempSync(join(tmpdir(), "alert-dedupe-")), "alert-dedupe.json");
  const dedupe = createAlertDedupe({ path });

  assert.equal(dedupe.claim(identity("a"), { deferPersist: true }).kind, "first");
  assert.equal(dedupe.claim(identity("a")).kind, "duplicate", "a concurrent copy is still a duplicate");
  assert.equal(createAlertDedupe({ path }).claim(identity("a")).kind, "first", "a process that died here left no key");

  dedupe.flush();
  assert.equal(createAlertDedupe({ path }).claim(identity("a")).kind, "duplicate");
});

test("flush with nothing deferred writes nothing", () => {
  const path = join(mkdtempSync(join(tmpdir(), "alert-dedupe-")), "alert-dedupe.json");
  createAlertDedupe({ path }).flush();
  assert.throws(() => readFileSync(path), /ENOENT/);
});
