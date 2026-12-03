// Tests for the SDS issue filed when a ticket-kind alert group is accepted. Run with: npm test
//
// Fakes for Jira and for sentinel's incidents.json. What matters: one issue per Alertmanager group
// (found by its ALERT{hash} label, created when absent), the scope labels, the record that outlives
// a restart, that a Jira failure is loud and never stops the alert, and that no Jira call runs
// unbounded.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AlertmanagerAlert } from "./alert-delivery.js";
import { createAlertTicketStore, type AlertTicketRecord } from "./alert-ticket-store.js";
import { createAlertTicketer, groupIdentity, groupLabel, readTicketKinds, scopeLabels, type TicketKinds, type TicketOutcome } from "./alert-ticket.js";
import { createJiraClient, JiraError, type JiraClient, type JiraIssueRef, type NewJiraIssue } from "./jira-client.js";

const KINDS: TicketKinds = new Set([JSON.stringify(["hop", "ticket"]), JSON.stringify(["hop", "page"]), JSON.stringify(["journey", "page"])]);

const GROUP = { groupLabels: { hop: "skupper_link", cluster_slug: "alien-hosted-1771536058706", environment: "dev" } };

function alert(labels: Record<string, string> = {}, overrides: Partial<AlertmanagerAlert> = {}): AlertmanagerAlert {
  return {
    status: "firing",
    labels: {
      alertname: "Hop down: skupper_link",
      sentinel_class: "hop",
      severity: "ticket",
      hop: "skupper_link",
      cluster_slug: "alien-hosted-1771536058706",
      environment: "dev",
      ...labels,
    },
    annotations: { summary: "the Skupper link is down" },
    startsAt: "2026-11-27T10:00:00Z",
    endsAt: "0001-01-01T00:00:00Z",
    fingerprint: "a1b2c3d4e5f60718",
    ...overrides,
  };
}

const IDENTITY = groupIdentity(GROUP.groupLabels, alert());

interface FakeJira extends JiraClient {
  searches: string[];
  created: NewJiraIssue[];
  /** The issue keys read directly, which is strongly consistent where the search is not. */
  gets: string[];
  comments: Array<{ key: string; text: string }>;
  links: Array<{ type: string; inwardKey: string; outwardKey: string }>;
  /** Every call made, by name: the client has no way to transition or reopen, and none may be added. */
  calls: string[];
}

function fakeJira(
  behaviour: { open?: JiraIssueRef[]; search?: () => Promise<JiraIssueRef[]>; create?: () => Promise<string>; get?: (key: string) => Promise<{ key: string; done: boolean }>; linkTypes?: string[] } = {}
): FakeJira {
  const searches: string[] = [];
  const created: NewJiraIssue[] = [];
  const gets: string[] = [];
  const comments: Array<{ key: string; text: string }> = [];
  const links: Array<{ type: string; inwardKey: string; outwardKey: string }> = [];
  const calls: string[] = [];
  return {
    links,
    async linkTypes() {
      calls.push("linkTypes");
      return behaviour.linkTypes ?? ["Blocks", "Relates"];
    },
    async linkIssues(link) {
      calls.push("linkIssues");
      links.push(link);
    },
    searches,
    created,
    gets,
    comments,
    calls,
    async getIssue(key) {
      calls.push("getIssue");
      gets.push(key);
      return behaviour.get ? behaviour.get(key) : { key, done: false };
    },
    async search(jql) {
      calls.push("search");
      searches.push(jql);
      return behaviour.search ? behaviour.search() : (behaviour.open ?? []);
    },
    async createIssue(issue) {
      calls.push("createIssue");
      created.push(issue);
      return behaviour.create ? behaviour.create() : "SDS-1234";
    },
    async addComment(key, body) {
      calls.push("addComment");
      comments.push({ key, text: JSON.stringify(body) });
    },
    browseUrl: (key) => `https://example.atlassian.net/browse/${key}`,
  };
}

function ticketer(jira: JiraClient, options: { records?: Map<string, AlertTicketRecord>; persist?: () => void; kinds?: () => Promise<TicketKinds>; budgetMs?: number; callTimeoutMs?: number } = {}) {
  const records = options.records ?? new Map<string, AlertTicketRecord>();
  const logs: string[] = [];
  return {
    records,
    logs,
    ticketer: createAlertTicketer({
      jira,
      records,
      persist: options.persist ?? (() => {}),
      loadKinds: options.kinds ?? (async () => KINDS),
      callTimeoutMs: options.callTimeoutMs ?? 100,
      budgetMs: options.budgetMs ?? 1000,
      now: () => Date.UTC(2026, 10, 27, 10, 0),
      log: (line) => logs.push(line),
    }),
  };
}

function filed(outcome: TicketOutcome | undefined) {
  assert.ok(outcome && outcome.status === "filed", `expected a filed issue, got ${JSON.stringify(outcome)}`);
  return outcome;
}

test("a ticket-kind group with no open issue gets one, labelled by group hash and scope", async () => {
  const jira = fakeJira();
  const { ticketer: t, records } = ticketer(jira);

  const outcome = filed(await t.ticketFor(GROUP, [alert()]));

  assert.deepEqual([outcome.issueKey, outcome.created, outcome.url], ["SDS-1234", true, "https://example.atlassian.net/browse/SDS-1234"]);
  assert.equal(jira.created.length, 1);
  const [issue] = jira.created;
  assert.equal(issue.project, "SDS");
  assert.deepEqual(issue.labels, [groupLabel(IDENTITY), "t:alien-hosted-1771536058706", "h:skupper_link", "env:dev"]);
  assert.match(issue.summary, /^Hop down: skupper_link \(alien-hosted-1771536058706, skupper_link\) \[dev\]$/);
  assert.equal(jira.searches.length, 1);
  assert.match(jira.searches[0], new RegExp(`labels = "${groupLabel(IDENTITY).replace(/[{}]/g, "\\$&")}"`));
  assert.match(jira.searches[0], /ORDER BY created DESC$/, "the latest issue of the group, whatever its status");
  assert.doesNotMatch(jira.searches[0], /statusCategory/);
  assert.equal(records.get(IDENTITY)?.issueKey, "SDS-1234");
});

test("an open issue with the group's label is reused, not duplicated", async () => {
  const jira = fakeJira({ open: [{ key: "SDS-1000", summary: "made by AM-R", done: false }] });
  const { ticketer: t, records } = ticketer(jira);

  const outcome = filed(await t.ticketFor(GROUP, [alert()]));

  assert.deepEqual([outcome.issueKey, outcome.created], ["SDS-1000", false]);
  assert.equal(jira.created.length, 0);
  assert.equal(records.get(IDENTITY)?.issueKey, "SDS-1000");
});

test("journey alerts carry j:, and a prod alert without an environment carries no env: label", () => {
  assert.deepEqual(scopeLabels({ journey_id: "j-upload", cluster_slug: "alien-hosted" }), ["j:j-upload", "t:alien-hosted"]);
  assert.deepEqual(scopeLabels({ hop: "data_api", environment: "dev" }), ["h:data_api", "env:dev"]);
  assert.deepEqual(scopeLabels({ hop: "data_api" }), ["h:data_api"]);
  assert.deepEqual(scopeLabels({ hop: "a b\tc" }), ["h:a_b_c"], "a Jira label holds no whitespace");
});

test("two notifications of one group make one issue, even when concurrent", async () => {
  let release: (key: string) => void = () => {};
  const jira = fakeJira({ create: () => new Promise((resolve) => (release = resolve)) });
  const { ticketer: t } = ticketer(jira);

  const first = t.ticketFor(GROUP, [alert()]);
  const second = t.ticketFor(GROUP, [alert({}, { fingerprint: "other" })]);
  await new Promise((resolve) => setImmediate(resolve));
  release("SDS-1234");
  const [a, b] = await Promise.all([first, second]);

  assert.equal(jira.created.length, 1);
  assert.deepEqual([filed(a).issueKey, filed(b).issueKey], ["SDS-1234", "SDS-1234"]);
});

test("different groups get different issues", async () => {
  let n = 100;
  const jira = fakeJira({ create: async () => `SDS-${n++}` });
  const { ticketer: t } = ticketer(jira);

  const a = filed(await t.ticketFor(GROUP, [alert()]));
  const other = { groupLabels: { ...GROUP.groupLabels, hop: "data_api" } };
  const b = filed(await t.ticketFor(other, [alert()]));

  assert.notEqual(a.issueKey, b.issueKey);
  assert.notEqual(groupLabel(IDENTITY), groupLabel(groupIdentity(other.groupLabels, alert())));
});

test("the identity is the same whatever order the labels arrive in, and differs by route class and severity", () => {
  const a = groupIdentity({ hop: "x", environment: "dev" }, alert());
  assert.equal(a, groupIdentity({ environment: "dev", hop: "x" }, alert()));
  assert.notEqual(a, groupIdentity({ hop: "x", environment: "dev" }, alert({ severity: "page" })));
  assert.notEqual(a, groupIdentity({ hop: "x", environment: "prod" }, alert()));
  assert.throws(() => groupIdentity({}, alert()), /no groupLabels/);
});

test("the group label is a stable ALERT{hash} that holds no characters of the group key", () => {
  assert.match(groupLabel(IDENTITY), /^ALERT\{[0-9a-f]{16}\}$/);
  assert.equal(groupLabel(IDENTITY), groupLabel(IDENTITY));
});

test("alerts that are not of a ticket kind, resolved, or legacy get no issue and cost no Jira call", async () => {
  const jira = fakeJira();
  const { ticketer: t } = ticketer(jira);

  assert.equal(await t.ticketFor(GROUP, [alert({ severity: "warning" })]), undefined, "hop/warning is not a ticket kind");
  assert.equal(await t.ticketFor(GROUP, [alert({}, { status: "resolved" })]), undefined);
  assert.equal(await t.ticketFor(GROUP, [alert({ sentinel_class: "" })]), undefined, "legacy: out of scope");
  assert.equal(await t.ticketFor(GROUP, []), undefined);
  assert.equal(jira.searches.length + jira.created.length, 0);
});

test("the record survives a restart: Jira down afterwards, the recorded issue is used, with a warning", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "sre-alert-tickets-")), "alert-tickets.json");
  const clock = () => Date.UTC(2026, 10, 27, 10, 0);
  const store = createAlertTicketStore({ path, now: clock });
  const before = store.load();
  await ticketer(fakeJira(), { records: before, persist: () => store.save(before) }).ticketer.ticketFor(GROUP, [alert()]);

  const down = fakeJira({ get: () => Promise.reject(new JiraError("get issue", 503, "Service Unavailable")) });
  const after = createAlertTicketStore({ path, now: clock }).load();
  const { ticketer: restarted, logs } = ticketer(down, { records: after });
  const outcome = filed(await restarted.ticketFor(GROUP, [alert()]));

  assert.equal(outcome.issueKey, "SDS-1234");
  assert.equal(outcome.created, false);
  assert.match(outcome.warning ?? "", /could not be asked about SDS-1234.*HTTP 503/);
  assert.equal(down.created.length, 0);
  assert.match(logs.join("\n"), /WARNING: group ALERT/);
});

test("Jira down and nothing recorded: a failed outcome with the cause, logged as an error, and no throw", async () => {
  const jira = fakeJira({ search: () => Promise.reject(new JiraError("search", 401, "Unauthorized")) });
  const { ticketer: t, logs, records } = ticketer(jira);

  const outcome = await t.ticketFor(GROUP, [alert()]);

  assert.deepEqual(outcome, { status: "failed", reason: "Jira search failed with HTTP 401: Unauthorized" });
  assert.match(logs.join("\n"), /ERROR: could not file an SDS issue for group ALERT.*HTTP 401/);
  assert.equal(records.size, 0);
});

test("a create that fails is a failed outcome, and nothing is recorded", async () => {
  const jira = fakeJira({ create: () => Promise.reject(new JiraError("create issue", 400, "label invalid")) });
  const { ticketer: t, records } = ticketer(jira);

  const outcome = await t.ticketFor(GROUP, [alert()]);

  assert.equal(outcome?.status, "failed");
  assert.equal(records.size, 0);
});

test("a hung Jira ends at the budget with a failed outcome naming the timeout", async () => {
  const jira = fakeJira({ search: () => new Promise(() => {}) });
  const { ticketer: t } = ticketer(jira, { budgetMs: 15, callTimeoutMs: 5 });

  const started = Date.now();
  const outcome = await t.ticketFor(GROUP, [alert()]);

  assert.ok(Date.now() - started < 1000);
  assert.equal(outcome?.status, "failed");
  assert.match(outcome?.status === "failed" ? outcome.reason : "", /timed out after 15 ms/);
});

test("an issue that could not be recorded on disk is still returned, with a warning", async () => {
  const { ticketer: t, logs } = ticketer(fakeJira(), {
    persist: () => {
      throw new Error("disk full");
    },
  });

  const outcome = filed(await t.ticketFor(GROUP, [alert()]));

  assert.match(outcome.warning ?? "", /could not be recorded on disk \(disk full\)/);
  assert.match(logs.join("\n"), /WARNING/);
});

test("a payload with no grouping labels cannot be filed, and says so", async () => {
  const jira = fakeJira();
  const { ticketer: t, logs } = ticketer(jira);

  for (const groupLabels of [undefined, {}]) {
    const outcome = await t.ticketFor({ groupLabels }, [alert()]);
    assert.equal(outcome?.status, "failed");
    assert.match(outcome?.status === "failed" ? outcome.reason : "", /no groupLabels/);
  }
  assert.equal(jira.searches.length, 0);
  assert.match(logs.join("\n"), /ERROR: no SDS issue filed/);
});

test("unreadable ticket kinds fail the filing loudly instead of silently filing nothing", async () => {
  const jira = fakeJira();
  const { ticketer: t, logs } = ticketer(jira, { kinds: () => Promise.reject(new Error("ENOENT: no such file")) });

  const outcome = await t.ticketFor(GROUP, [alert()]);

  assert.equal(outcome?.status, "failed");
  assert.match(outcome?.status === "failed" ? outcome.reason : "", /cannot tell whether the alert is a ticket kind: ENOENT/);
  assert.match(logs.join("\n"), /ERROR/);
  assert.equal(jira.searches.length, 0);
});

// -- sentinel's incidents.json --------------------------------------------------------------

function sentinelClone(content: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "sre-sentinel-"));
  if (content !== undefined) {
    mkdirSync(join(dir, "generated", "rundeck"), { recursive: true });
    writeFileSync(join(dir, "generated", "rundeck", "incidents.json"), content);
  }
  return dir;
}

test("ticket kinds are read from generated/rundeck/incidents.json of the sentinel clone", async () => {
  const kinds = await readTicketKinds(
    sentinelClone(JSON.stringify({ generated: "x", kinds: [{ sentinel_class: "hop", severity: "ticket" }, { sentinel_class: "", severity: "critical" }] })),
    1000
  );

  assert.deepEqual([...kinds].sort(), [JSON.stringify(["", "critical"]), JSON.stringify(["hop", "ticket"])].sort());
});

test("a missing, malformed or empty incidents.json is an error, never an empty list", async () => {
  await assert.rejects(readTicketKinds(sentinelClone(undefined), 1000), /ENOENT/);
  await assert.rejects(readTicketKinds(sentinelClone("not json"), 1000), /is not JSON/);
  await assert.rejects(readTicketKinds(sentinelClone(JSON.stringify({ kinds: [] })), 1000), /expected shape/);
  await assert.rejects(readTicketKinds(sentinelClone(JSON.stringify({ kinds: [{ sentinel_class: "hop" }] })), 1000), /expected shape/);
});


// -- The record is checked first --------------------------------------------------------------

test("a recorded issue is read by key, so a search that has not indexed it yet cannot file a second one", async () => {
  // Jira's search is eventually consistent: it does not return an issue created seconds ago
  const jira = fakeJira({ search: async () => [] });
  const { ticketer: t, records } = ticketer(jira);

  const first = filed(await t.ticketFor(GROUP, [alert()]));
  const retry = filed(await t.ticketFor(GROUP, [alert({}, { fingerprint: "other" })]));

  assert.equal(jira.created.length, 1);
  assert.deepEqual([retry.issueKey, retry.created], [first.issueKey, false]);
  assert.deepEqual(jira.gets, ["SDS-1234"]);
  assert.equal(jira.searches.length, 1, "searched only for the first, when nothing was recorded");
  assert.equal(records.size, 1);
});

// -- One issue while open; a closed one is a regression, not reopened ------------------------------------

const ALLOWED = ["getIssue", "search", "createIssue", "addComment", "linkTypes", "linkIssues"];
/** The client has no transition call; this keeps it that way for the fake and for the code under test. */
function transitionsNothing(jira: FakeJira) {
  assert.deepEqual([...new Set(jira.calls)].filter((call) => !ALLOWED.includes(call)), []);
}

test("the first occurrence creates the issue, with no comment, no regression label and no link", async () => {
  const jira = fakeJira();
  const { ticketer: t } = ticketer(jira);

  const outcome = filed(await t.ticketFor(GROUP, [alert()]));

  assert.deepEqual([outcome.created, outcome.regressionOf], [true, undefined]);
  assert.equal(jira.created.length, 1);
  assert.deepEqual([jira.comments, jira.links], [[], []]);
  assert.ok(!jira.created[0].labels.includes("regression"));
  transitionsNothing(jira);
});

test("a repeat while the issue is open comments on it, with the time and the alerts, and creates and links nothing", async () => {
  const jira = fakeJira();
  const { ticketer: t, records } = ticketer(jira);
  await t.ticketFor(GROUP, [alert()]);

  const again = filed(await t.ticketFor(GROUP, [alert({}, { fingerprint: "bbbbbbbbbbbbbbbb", startsAt: "2026-11-30T08:00:00Z" })]));

  assert.deepEqual([again.issueKey, again.created, again.regressionOf], ["SDS-1234", false, undefined]);
  assert.equal(jira.created.length, 1);
  assert.equal(jira.links.length, 0);
  assert.equal(jira.comments.length, 1);
  assert.equal(jira.comments[0].key, "SDS-1234");
  assert.match(jira.comments[0].text, /2026-11-30T08:00:00Z/);
  assert.match(jira.comments[0].text, /Hop down: skupper_link/);
  assert.match(jira.comments[0].text, /bbbbbbbbbbbbbbbb/);
  assert.equal(records.get(IDENTITY)?.issueKey, "SDS-1234");
  transitionsNothing(jira);
});

/** A Jira whose issues have statuses, so closing one and filing the next can be played out. */
function lifecycleJira() {
  let next = 1;
  const done = new Set<string>();
  const jira = fakeJira({
    get: async (key) => ({ key, done: done.has(key) }),
    create: async () => `SDS-${next++}`,
  });
  return { jira, close: (key: string) => done.add(key) };
}

test("a repeat after the issue was closed files a NEW issue labelled regression, linked to the old one, and transitions nothing", async () => {
  const { jira, close } = lifecycleJira();
  const { ticketer: t, records } = ticketer(jira);
  await t.ticketFor(GROUP, [alert()]);
  close("SDS-1");

  const again = filed(await t.ticketFor(GROUP, [alert({}, { startsAt: "2026-11-30T08:00:00Z" })]));

  assert.deepEqual([again.issueKey, again.created, again.regressionOf], ["SDS-2", true, "SDS-1"]);
  assert.equal(jira.created.length, 2);
  const regression = jira.created[1];
  assert.ok(regression.labels.includes("regression"));
  assert.ok(regression.labels.includes(groupLabel(IDENTITY)), "it carries the group's label, so it is the latest by that label");
  assert.match(JSON.stringify(regression.description), /regression of SDS-1/);
  assert.deepEqual(jira.links, [{ type: "Relates", inwardKey: "SDS-1", outwardKey: "SDS-2" }]);
  assert.deepEqual(jira.comments, [], "the closed issue is not commented either");
  assert.equal(records.get(IDENTITY)?.issueKey, "SDS-2", "the record moves to the regression issue");
  transitionsNothing(jira);
});

test("a repeat after that, while the regression issue is open, comments on the regression issue", async () => {
  const { jira, close } = lifecycleJira();
  const { ticketer: t } = ticketer(jira);
  await t.ticketFor(GROUP, [alert()]);
  close("SDS-1");
  await t.ticketFor(GROUP, [alert({}, { startsAt: "2026-11-30T08:00:00Z" })]);

  const third = filed(await t.ticketFor(GROUP, [alert({}, { startsAt: "2026-11-30T09:00:00Z" })]));

  assert.deepEqual([third.issueKey, third.created, third.regressionOf], ["SDS-2", false, undefined]);
  assert.equal(jira.created.length, 2);
  assert.equal(jira.links.length, 1);
  assert.deepEqual(jira.comments.map((c) => c.key), ["SDS-2"]);
  transitionsNothing(jira);
});

test("without a record the LATEST issue of the label decides: open comments, closed is a regression", async () => {
  const openLatest = fakeJira({ open: [{ key: "SDS-900", summary: "s", done: false }] });
  const a = ticketer(openLatest);
  const commented = filed(await a.ticketer.ticketFor(GROUP, [alert()]));
  assert.deepEqual([commented.issueKey, commented.created], ["SDS-900", false]);
  assert.match(openLatest.searches[0], /ORDER BY created DESC$/);
  assert.equal(openLatest.created.length, 0);

  const closedLatest = fakeJira({ open: [{ key: "SDS-901", summary: "s", done: true }] });
  const b = ticketer(closedLatest);
  const regression = filed(await b.ticketer.ticketFor(GROUP, [alert()]));
  assert.deepEqual([regression.created, regression.regressionOf], [true, "SDS-901"]);
  assert.deepEqual(closedLatest.links, [{ type: "Relates", inwardKey: "SDS-901", outwardKey: "SDS-1234" }]);
  assert.equal(b.records.get(IDENTITY)?.issueKey, "SDS-1234");
});

test("a recorded issue that was deleted (404) falls to the label, and creates a plain issue only if nothing carries it", async () => {
  const gone = () => Promise.reject(new JiraError("get issue", 404, "Issue does not exist"));
  const other = fakeJira({ get: gone, open: [{ key: "SDS-901", summary: "s", done: false }] });
  const a = ticketer(other);
  a.records.set(IDENTITY, { identity: IDENTITY, label: groupLabel(IDENTITY), issueKey: "SDS-1", recordedAt: 0 });
  assert.equal(filed(await a.ticketer.ticketFor(GROUP, [alert()])).issueKey, "SDS-901");
  assert.equal(other.created.length, 0);

  const nothing = fakeJira({ get: gone });
  const b = ticketer(nothing);
  b.records.set(IDENTITY, { identity: IDENTITY, label: groupLabel(IDENTITY), issueKey: "SDS-1", recordedAt: 0 });
  const created = filed(await b.ticketer.ticketFor(GROUP, [alert()]));
  assert.deepEqual([created.created, created.regressionOf], [true, undefined]);
  assert.equal(nothing.links.length, 0);
});

test("a regression is still filed when the link cannot be made, with a warning, and the old issue is untouched", async () => {
  const noRelates = lifecycleJira();
  noRelates.jira.linkTypes = async () => ["Blocks"];
  const a = ticketer(noRelates.jira);
  await a.ticketer.ticketFor(GROUP, [alert()]);
  noRelates.close("SDS-1");
  const missing = filed(await a.ticketer.ticketFor(GROUP, [alert()]));
  assert.match(missing.warning ?? "", /no "Relates" issue link type.*SDS-2 is not linked to SDS-1/);

  const failing = lifecycleJira();
  failing.jira.linkIssues = async () => {
    throw new JiraError("link issues", 500, "boom");
  };
  const b = ticketer(failing.jira);
  await b.ticketer.ticketFor(GROUP, [alert()]);
  failing.close("SDS-1");
  const failed = filed(await b.ticketer.ticketFor(GROUP, [alert()]));
  assert.equal(failed.regressionOf, "SDS-1");
  assert.match(failed.warning ?? "", /could not link SDS-2 to SDS-1.*HTTP 500/);
  transitionsNothing(failing.jira);
});

test("a repeat whose comment cannot be posted still reaches the session with the issue and a warning", async () => {
  const jira = fakeJira();
  jira.addComment = async () => {
    throw new JiraError("add comment", 503, "unavailable");
  };
  const { ticketer: t, logs } = ticketer(jira);
  await t.ticketFor(GROUP, [alert()]);

  const again = filed(await t.ticketFor(GROUP, [alert({}, { startsAt: "2026-11-30T08:00:00Z" })]));

  assert.equal(again.issueKey, "SDS-1234");
  assert.match(again.warning ?? "", /could not comment on SDS-1234.*HTTP 503/);
  assert.match(logs.join("\n"), /WARNING/);
});

test("a recorded issue is kept, with a warning, when Jira cannot be read for it", async () => {
  const jira = fakeJira({ get: () => Promise.reject(new JiraError("get issue", 503, "unavailable")) });
  const { ticketer: t } = ticketer(jira);

  await t.ticketFor(GROUP, [alert()]);
  const again = filed(await t.ticketFor(GROUP, [alert()]));

  assert.equal(again.issueKey, "SDS-1234");
  assert.match(again.warning ?? "", /could not be asked about SDS-1234.*HTTP 503/);
  assert.equal(jira.created.length, 1);
});

test("a budget shorter than the calls a filing can make is refused at construction", () => {
  const make = (budgetMs: number) => () => createAlertTicketer({ jira: fakeJira(), records: new Map(), persist: () => {}, loadKinds: async () => KINDS, callTimeoutMs: 5000, budgetMs });
  assert.throws(make(9000), /must cover 3 Jira calls of 5000 ms each/);
  assert.doesNotThrow(make(15000));
});

test("a create that hangs after a successful search ends at the call bound, not the budget, so nothing is left in flight", async () => {
  const hanging = (_url: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  let step = 0;
  const jira = createJiraClient(
    { baseUrl: "https://example.atlassian.net", email: "a@b", apiToken: "t" },
    {
      timeoutMs: 20,
      fetch: async (url, init) => (step++ === 0 ? new Response(JSON.stringify({ issues: [] }), { status: 200 }) : hanging(url, init)),
    }
  );
  const { ticketer: t, records } = ticketer(jira, { budgetMs: 60, callTimeoutMs: 20 });

  const outcome = await t.ticketFor(GROUP, [alert()]);

  assert.equal(outcome?.status, "failed");
  assert.match(outcome?.status === "failed" ? outcome.reason : "", /Jira create issue timed out after 20 ms/);
  assert.equal(records.size, 0);
});
