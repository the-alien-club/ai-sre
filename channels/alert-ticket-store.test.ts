// Tests for the group → SDS issue record. Run with: npm test
//
// It is what lets the nightly pm2 restart keep the issue a still-firing group already has.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAlertTicketStore, type AlertTicketRecord } from "./alert-ticket-store.js";

const NOW = Date.UTC(2026, 10, 27, 10, 0);
const DAY = 24 * 60 * 60 * 1000;

function scratchPath(): string {
  return join(mkdtempSync(join(tmpdir(), "sre-alert-tickets-")), "alert-tickets.json");
}

const RECORD: AlertTicketRecord = { identity: '{}:{hop="skupper_link"}', label: "ALERT{0123456789abcdef}", issueKey: "SDS-1234", recordedAt: NOW };

test("a record survives a save/load round-trip", () => {
  const path = scratchPath();
  const store = createAlertTicketStore({ path, now: () => NOW });

  store.save(new Map([[RECORD.identity, RECORD]]));

  assert.deepEqual([...createAlertTicketStore({ path, now: () => NOW }).load().values()], [RECORD]);
});

test("a missing, corrupt or wrong-shaped file loads as empty rather than throwing", () => {
  const missing = scratchPath();
  assert.equal(createAlertTicketStore({ path: missing }).load().size, 0);

  for (const content of ["{nope", '{"not":"an array"}']) {
    const path = scratchPath();
    writeFileSync(path, content);
    assert.equal(createAlertTicketStore({ path }).load().size, 0, content);
  }
});

test("malformed and stale entries are dropped, valid siblings survive", () => {
  const path = scratchPath();
  writeFileSync(path, JSON.stringify([RECORD, { identity: "x" }, "junk", { ...RECORD, identity: "old", recordedAt: NOW - 31 * DAY }]));

  const loaded = createAlertTicketStore({ path, now: () => NOW }).load();

  assert.deepEqual([...loaded.keys()], [RECORD.identity]);
});

test("a save leaves no temp file, creates the directory, and reports an unwritable path", () => {
  const path = join(mkdtempSync(join(tmpdir(), "sre-alert-tickets-")), "nested", "alert-tickets.json");
  const store = createAlertTicketStore({ path });

  store.save(new Map([[RECORD.identity, RECORD]]));
  assert.equal(existsSync(`${path}.tmp`), false);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).length, 1);

  const blocked = createAlertTicketStore({ path: join(path, "inside-a-file", "x.json") });
  assert.throws(() => blocked.save(new Map()), /failed to persist/);
});
