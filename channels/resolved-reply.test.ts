// Tests for answering a resolve in its escalation thread. Run with: npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AlertmanagerAlert } from "./alert-delivery.js";
import type { Escalation } from "./escalation-store.js";
import { createResolvedReplier, findLiveThread, resolvedText } from "./resolved-reply.js";
import type { SlackMessage, SlackPoster } from "./slack-poster.js";

function escalation(overrides: Partial<Escalation> = {}): Escalation {
  return {
    alertFingerprint: "fp1",
    alertName: "High Error Rate",
    severity: "critical",
    environment: "prod",
    slackThreadTs: "1700000000.000100",
    slackChannel: "C0SRE",
    escalatedAt: 0,
    lastNagAt: 0,
    acknowledged: false,
    acknowledgedBy: undefined,
    nagCount: 0,
    superseded: false,
    earlierThreadTs: [],
    lastRequestedAt: 0,
    ...overrides,
  };
}

function alert(overrides: Partial<AlertmanagerAlert> = {}): AlertmanagerAlert {
  return {
    status: "resolved",
    labels: { alertname: "High Error Rate" },
    annotations: {},
    startsAt: "2026-10-28T08:40:00Z",
    endsAt: "2026-10-28T09:05:00Z",
    fingerprint: "fp1",
    ...overrides,
  };
}

test("a posted, unsuperseded escalation is a live thread, acknowledged or not", () => {
  const expected = { channel: "C0SRE", threadTs: "1700000000.000100", alertName: "High Error Rate", environment: "prod" };
  assert.deepEqual(findLiveThread(new Map([["fp1", escalation()]]), "fp1"), expected);
  assert.deepEqual(findLiveThread(new Map([["fp1", escalation({ acknowledged: true, acknowledgedBy: "Leo" })]]), "fp1"), expected);
});

test("no escalation, a superseded one, or one that was never posted is not a live thread", () => {
  assert.equal(findLiveThread(new Map(), "fp1"), undefined);
  assert.equal(findLiveThread(new Map([["fp1", escalation({ superseded: true })]]), "fp1"), undefined);
  assert.equal(findLiveThread(new Map([["fp1", escalation({ slackThreadTs: undefined })]]), "fp1"), undefined);
  assert.equal(findLiveThread(new Map([["fp1", escalation({ slackChannel: undefined })]]), "fp1"), undefined);
  assert.equal(findLiveThread(new Map([["other", escalation()]]), "fp1"), undefined);
});

test("the reply is posted in the escalation's thread of its channel, once", async () => {
  const posted: SlackMessage[] = [];
  const poster: SlackPoster = { post: async (m) => (posted.push(m), "1"), findRecent: async () => undefined };
  const replier = createResolvedReplier({ loadEscalations: () => new Map([["fp1", escalation()]]), poster });

  const thread = replier.find("fp1");
  assert.ok(thread);
  await replier.reply(thread, alert());

  assert.equal(posted.length, 1);
  assert.equal(posted[0].channel, "C0SRE");
  assert.equal(posted[0].thread_ts, "1700000000.000100");
  assert.equal(posted[0].reply_broadcast, undefined);
  assert.match(posted[0].text, /Resolved/);
});

test("a failed post rejects, so the caller can fall back", async () => {
  const poster: SlackPoster = { post: async () => { throw new Error("boom"); }, findRecent: async () => undefined };
  const replier = createResolvedReplier({ loadEscalations: () => new Map([["fp1", escalation()]]), poster });
  const thread = replier.find("fp1");
  assert.ok(thread);

  await assert.rejects(replier.reply(thread, alert()), /boom/);
});

test("the text escapes what the sender wrote, so a payload cannot mention anyone", () => {
  const thread = { channel: "C", threadTs: "1", alertName: "<!channel> down", environment: "prod" };
  const text = resolvedText(thread, alert({ endsAt: "<@U1>" }));

  assert.doesNotMatch(text, /<!channel>|<@U1>/);
  assert.match(text, /&lt;!channel&gt; down/);
});

test("a zero endsAt (still-open alert) leaves the time out", () => {
  const thread = { channel: "C", threadTs: "1", alertName: "x", environment: "dev" };
  assert.doesNotMatch(resolvedText(thread, alert({ endsAt: "0001-01-01T00:00:00Z" })), / at /);
});
