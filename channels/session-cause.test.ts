// Tests for the session cause GET /health/session reports. Run with: npm test
//
// The record is written by scripts/session-watchdog.sh (its own tests cover the round trip). A
// missing one means no known cause; a broken one is visible, never read as "no cause".

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionCauseReader } from "./session-cause.js";

function reader(content?: string) {
  const path = join(mkdtempSync(join(tmpdir(), "sre-session-cause-")), "session_cause");
  if (content !== undefined) writeFileSync(path, content);
  const logs: string[] = [];
  const read = createSessionCauseReader({ path, log: (line) => logs.push(line) });
  return { read, logs };
}

test("no record means no known cause, and nothing is logged", async () => {
  const r = reader();

  assert.deepEqual(await r.read(), { cause: null, cause_since: null });
  assert.deepEqual(r.logs, []);
});

test("an expired OAuth token is reported with when it expired", async () => {
  const r = reader('{"cause":"oauth_expired","since":"2026-11-11T09:51:18Z"}\n');

  assert.deepEqual(await r.read(), { cause: "oauth_expired", cause_since: "2026-11-11T09:51:18Z" });
});

test("a malformed record is logged and reported as unreadable, never as no cause", async () => {
  for (const content of ["{not json", '{"cause":"cosmic_rays","since":"2026-11-11T09:51:18Z"}', '{"cause":"oauth_expired","since":"yesterday"}']) {
    const r = reader(content);

    assert.deepEqual(await r.read(), { cause: "record_unreadable", cause_since: null });
    assert.equal(r.logs.length, 1);
    assert.match(r.logs[0], /\[signoz-webhook\] the watchdog's session cause .*session_cause is malformed/);
  }
});

test("an unreadable record is logged and reported as unreadable", async () => {
  // A directory where the file should be: readFile fails with EISDIR, not ENOENT
  const dir = mkdtempSync(join(tmpdir(), "sre-session-cause-"));
  const logs: string[] = [];
  const read = createSessionCauseReader({ path: dir, log: (line) => logs.push(line) });

  assert.deepEqual(await read(), { cause: "record_unreadable", cause_since: null });
  assert.match(logs[0], /could not read the watchdog's session cause/);
});
