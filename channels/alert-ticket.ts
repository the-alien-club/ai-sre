// One SDS issue per Alertmanager group, filed by this channel when the alert is accepted, before
// anything reaches the Claude session.
//
// Leo's 10-28 rule: no Alertmanager writes Jira, the agent owns it. And it is done here, in code,
// rather than by the session: it must work while the session is down, and the issue key has to
// exist before a fix can run `incident=<key>` (sentinel-remediation.ts).
//
// Which alerts: a firing alert that carries a sentinel_class and whose (sentinel_class, severity)
// is a ticket kind in sentinel's generated/rundeck/incidents.json, the same list Rundeck's breaker
// counts open incidents by. The list is read from the sentinel clone the KEDB already uses
// (SRE_SENTINEL_DIR) at each use, so a `git pull` of that clone is picked up and an unreadable one
// is reported on the alert instead of silently filing nothing. Legacy alerts (no sentinel_class)
// are out of scope: they are held and pushed on their own path.
//
// One incident, one issue, until it is closed: the same group identity coming back
// - with no issue: creates one;
// - with its latest issue not closed (status category not Done): comments the new episode on it;
// - with its latest issue closed: that is a REGRESSION. A NEW issue is created, labelled `regression`,
//   linked to the closed one and naming it. The closed issue is never reopened or transitioned (the
//   client has no call that could), and later repeats comment on the regression issue, which is
//   then the latest.
//
// Find or create: the issue carries the label ALERT{<hash of the group identity>}. The identity is
// the group's labels and its route's class and severity, NOT Alertmanager's group key: AM-S and AM-R
// write different keys for one group (the route path differs) and either may deliver a given alert
// first, so only what the two share can name the group. An open issue with the label is reused, else
// one is created; the label lookup also makes a retry after a timeout (which may have created the
// issue) find it instead of filing another.
//
// A failure never stops the alert: it is logged with its cause, returned as a `failed` outcome,
// and the session is told in the alert text.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AlertmanagerAlert } from "./alert-delivery.js";
import type { AlertTicketRecord } from "./alert-ticket-store.js";
import { adfDocument, JiraError, type JiraClient, type NewJiraIssue } from "./jira-client.js";
import { withTimeout } from "./with-timeout.js";

/** Where the read-only sentinel clone is when SRE_SENTINEL_DIR does not say (INSTALL.md §4b). */
export const DEFAULT_SENTINEL_DIR = "/home/sre-agent/repos/sentinel";

export const ALERT_JIRA_PROJECT = "SDS";
export const ALERT_JIRA_ISSUE_TYPE = "Task";
/** The label of an issue filed because the group's previous issue was closed. */
export const REGRESSION_LABEL = "regression";
/** The Jira link type that ties a regression to the issue it regresses; read from the site, never assumed. */
export const REGRESSION_LINK_TYPE = "Relates";

const LABEL_VALUE_MAX_CHARS = 100;
const SUMMARY_MAX_CHARS = 200;
const KINDS_RELATIVE_PATH = ["generated", "rundeck", "incidents.json"] as const;

export type TicketOutcome =
  | {
      status: "filed";
      issueKey: string;
      url: string;
      created: boolean;
      /** The closed issue this one is a regression of; undefined unless it was created for a regression. */
      regressionOf: string | undefined;
      /** Set when the issue could not be confirmed or recorded, or a comment could not be posted; shown to the session. */
      warning: string | undefined;
    }
  | { status: "failed"; reason: string };

// -- Which alerts are ticket kinds -------------------------------------------

const IncidentKinds = z.object({
  kinds: z.array(z.object({ sentinel_class: z.string(), severity: z.string() })).min(1),
});

export type TicketKinds = Set<string>;

function kindKey(sentinelClass: string, severity: string): string {
  return JSON.stringify([sentinelClass, severity]);
}

/**
 * Reads sentinel's ticket kinds from a clone of its repo.
 * @throws Error when the file is missing, not JSON, or empty: an empty list would mean no ticket, ever.
 */
export async function readTicketKinds(sentinelDir: string, timeoutMs: number): Promise<TicketKinds> {
  const path = join(sentinelDir, ...KINDS_RELATIVE_PATH);
  const text = await withTimeout(readFile(path, "utf8"), timeoutMs, `reading ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = IncidentKinds.safeParse(raw);
  if (!parsed.success) throw new Error(`${path} does not have the expected shape: ${parsed.error.issues[0].message}`);
  return new Set(parsed.data.kinds.map((kind) => kindKey(kind.sentinel_class, kind.severity)));
}

// -- Group identity and issue content ------------------------------------------

/**
 * What names a group for both Alertmanagers: its grouping labels, sorted, and the class and severity
 * of its route. Alertmanager's group key is not used: it differs between AM-S and AM-R.
 * @throws Error when the payload carries no grouping labels, which would merge unrelated groups.
 */
export function groupIdentity(groupLabels: Record<string, string> | undefined, alert: AlertmanagerAlert): string {
  const entries = Object.entries(groupLabels ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) throw new Error("the Alertmanager payload has no groupLabels, so the group cannot be identified");
  return JSON.stringify({ class: alert.labels.sentinel_class ?? "", severity: alert.labels.severity ?? "", labels: entries });
}

/** The label that finds a group's issue. A hash: an identity holds braces, quotes and spaces. */
export function groupLabel(identity: string): string {
  return `ALERT{${createHash("sha256").update(identity).digest("hex").slice(0, 16)}}`;
}

/** A Jira label value: no whitespace, bounded. Alert label values are the sender's. */
function labelValue(value: string): string {
  return value.replace(/\s+/g, "_").slice(0, LABEL_VALUE_MAX_CHARS);
}

/** The scope labels: j: journey, t: cluster, h: hop, env: environment, each only when the alert has it. */
export function scopeLabels(labels: Record<string, string>): string[] {
  const scope: Array<[string, string | undefined]> = [
    ["j", labels.journey_id],
    ["t", labels.cluster_slug],
    ["h", labels.hop],
    ["env", labels.environment],
  ];
  return scope.filter(([, value]) => value !== undefined && value !== "").map(([prefix, value]) => `${prefix}:${labelValue(value as string)}`);
}

function summaryFor(alert: AlertmanagerAlert): string {
  const name = alert.labels.alertname ?? "Alert";
  const scope = scopeLabels(alert.labels)
    .filter((label) => !label.startsWith("env:"))
    .map((label) => label.slice(label.indexOf(":") + 1));
  const env = alert.labels.environment ? ` [${alert.labels.environment}]` : "";
  return `${name}${scope.length > 0 ? ` (${scope.join(", ")})` : ""}${env}`.slice(0, SUMMARY_MAX_CHARS);
}

// -- The ticketer ---------------------------------------------------------------

export interface AlertTicketerDeps {
  jira: JiraClient;
  /** group identity → record; the caller loads it from the store. */
  records: Map<string, AlertTicketRecord>;
  /** Writes `records` to disk. @throws when it cannot. */
  persist: () => void;
  loadKinds: () => Promise<TicketKinds>;
  /** The bound on each Jira call (the client's own timeout). */
  callTimeoutMs: number;
  /**
   * Ceiling on the whole filing. At least the three calls it can make (read the record, search,
   * create), so it never ends while a create is in flight: that create would land unrecorded.
   */
  budgetMs: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface AlertTicketer {
  /**
   * The issue for the group the firing `alerts` belong to, filed if it does not exist yet; undefined
   * when none of them is of a ticket kind. Never throws: a failure is the `failed` outcome.
   * With `onlyIfUnrecorded` it also answers undefined, without a Jira call, for a group whose issue
   * is already recorded: the retry of a filing that failed.
   */
  ticketFor(
    group: { groupLabels: Record<string, string> | undefined },
    alerts: AlertmanagerAlert[],
    options?: { onlyIfUnrecorded?: boolean }
  ): Promise<TicketOutcome | undefined>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The most Jira calls one filing makes. */
const CALLS_PER_FILING = 3;

export function createAlertTicketer(deps: AlertTicketerDeps): AlertTicketer {
  const { jira, records, persist, loadKinds, callTimeoutMs, budgetMs, now = Date.now, log = (line: string) => console.error(line) } = deps;
  if (!Number.isFinite(callTimeoutMs) || callTimeoutMs <= 0 || budgetMs < CALLS_PER_FILING * callTimeoutMs) {
    throw new RangeError(`the filing budget (${budgetMs} ms) must cover ${CALLS_PER_FILING} Jira calls of ${callTimeoutMs} ms each`);
  }
  // One find-or-create per group at a time: a second payload of the group waits for the first
  const inflight = new Map<string, Promise<TicketOutcome>>();

  interface Existing {
    issueKey: string;
    done: boolean;
  }

  /**
   * The group's LATEST issue, whatever its status. The recorded one is read by key first (the search
   * is eventually consistent and may not return an issue created seconds ago); only a 404 on that,
   * meaning it was deleted, falls to the label, newest first. undefined when none exists at all.
   */
  async function latestIssue(label: string, stored: AlertTicketRecord | undefined): Promise<Existing | undefined> {
    if (stored !== undefined) {
      try {
        const issue = await jira.getIssue(stored.issueKey);
        return { issueKey: issue.key, done: issue.done };
      } catch (err) {
        if (!(err instanceof JiraError && err.status === 404)) throw err;
      }
    }
    const [newest] = await jira.search(`project = ${ALERT_JIRA_PROJECT} AND labels = "${label}" ORDER BY created DESC`, 1);
    return newest === undefined ? undefined : { issueKey: newest.key, done: newest.done };
  }

  function newIssue(identity: string, label: string, alert: AlertmanagerAlert, regressionOf: string | undefined): NewJiraIssue {
    return {
      project: ALERT_JIRA_PROJECT,
      issueType: ALERT_JIRA_ISSUE_TYPE,
      summary: `${regressionOf === undefined ? "" : "Regression: "}${summaryFor(alert)}`.slice(0, SUMMARY_MAX_CHARS),
      labels: [label, ...scopeLabels(alert.labels), ...(regressionOf === undefined ? [] : [REGRESSION_LABEL])],
      description: adfDocument([
        {
          paragraph:
            regressionOf === undefined
              ? "Filed by the SRE agent when this Alertmanager group first fired: one issue per group while it is open, and the agent comments what it does about it here. Close it once the condition is resolved."
              : `This condition came back after ${regressionOf} was closed: a regression of ${regressionOf}, which is left as it is. The agent comments here while this issue is open.`,
        },
        {
          bullets: [
            `Alert: ${alert.labels.alertname ?? "unknown"}`,
            `Class / severity: ${alert.labels.sentinel_class ?? "none"} / ${alert.labels.severity ?? "unknown"}`,
            `Firing since: ${alert.startsAt}`,
            `Group: ${identity}`,
            ...(regressionOf === undefined ? [] : [`Regression of: ${regressionOf}`]),
            ...(alert.annotations.summary ? [`Summary: ${alert.annotations.summary}`] : []),
            ...(alert.generatorURL ? [`Source: ${alert.generatorURL}`] : []),
          ],
        },
      ]),
    };
  }

  interface Placed {
    issueKey: string;
    created: boolean;
    regressionOf: string | undefined;
  }

  /** Finds the group's latest issue and, when there is none or it is closed, creates the issue the case calls for. */
  async function place(identity: string, label: string, alert: AlertmanagerAlert, stored: AlertTicketRecord | undefined): Promise<Placed> {
    const latest = await latestIssue(label, stored);
    if (latest !== undefined && !latest.done) return { issueKey: latest.issueKey, created: false, regressionOf: undefined };
    const regressionOf = latest?.issueKey;
    return { issueKey: await jira.createIssue(newIssue(identity, label, alert, regressionOf)), created: true, regressionOf };
  }

  /** Links a regression to the issue it regresses. A site without the link type, or a failed link, is a warning: the description names it. */
  async function linkRegression(issueKey: string, previousKey: string): Promise<string | undefined> {
    try {
      if (!(await jira.linkTypes()).includes(REGRESSION_LINK_TYPE)) {
        return `the site has no "${REGRESSION_LINK_TYPE}" issue link type, so ${issueKey} is not linked to ${previousKey} (its description names it)`;
      }
      await jira.linkIssues({ type: REGRESSION_LINK_TYPE, inwardKey: previousKey, outwardKey: issueKey });
      return undefined;
    } catch (err) {
      return `could not link ${issueKey} to ${previousKey} (${errorMessage(err)}); its description names it`;
    }
  }

  /** The comment a repeat leaves on the group's open issue. Never a transition. */
  function recurrenceComment(alerts: AlertmanagerAlert[]) {
    return adfDocument([
      { paragraph: `The condition fired again at ${new Date(now()).toISOString()}.` },
      {
        bullets: alerts.map(
          (alert) => `${alert.labels.alertname ?? "unknown"} (severity ${alert.labels.severity ?? "unknown"}), firing since ${alert.startsAt}, fingerprint ${alert.fingerprint}`
        ),
      },
    ]);
  }

  async function file(identity: string, alerts: AlertmanagerAlert[]): Promise<TicketOutcome> {
    const label = groupLabel(identity);
    const stored = records.get(identity);

    let placed: Placed;
    try {
      placed = await withTimeout(place(identity, label, alerts[0], stored), budgetMs, `SDS issue for ${label}`);
    } catch (err) {
      const cause = errorMessage(err);
      if (stored === undefined) {
        log(`[alert-ticket] ERROR: could not file an SDS issue for group ${label}: ${cause}`);
        return { status: "failed", reason: cause };
      }
      // The issue exists: say so, and say that it could not be confirmed
      const warning = `Jira could not be asked about ${stored.issueKey} (${cause}); it is used as recorded`;
      log(`[alert-ticket] WARNING: group ${label}: ${warning}`);
      return { status: "filed", issueKey: stored.issueKey, url: jira.browseUrl(stored.issueKey), created: false, regressionOf: undefined, warning };
    }

    const warnings: string[] = [];
    records.set(identity, { identity, label, issueKey: placed.issueKey, recordedAt: now() });
    try {
      persist();
    } catch (err) {
      // Not fatal: the label finds the issue again after a restart
      warnings.push(`the issue could not be recorded on disk (${errorMessage(err)}); it is found again by its label`);
    }

    // What follows is bounded by the client's own call timeout, and only ever a warning
    if (placed.regressionOf !== undefined) {
      const linkWarning = await linkRegression(placed.issueKey, placed.regressionOf);
      if (linkWarning !== undefined) warnings.push(linkWarning);
    } else if (!placed.created) {
      try {
        await jira.addComment(placed.issueKey, recurrenceComment(alerts));
      } catch (err) {
        warnings.push(`could not comment on ${placed.issueKey} to record the repeat (${errorMessage(err)})`);
      }
    }
    for (const warning of warnings) log(`[alert-ticket] WARNING: group ${label}: ${warning}`);
    const what = placed.regressionOf !== undefined ? `created ${placed.issueKey}, a regression of ${placed.regressionOf},` : placed.created ? `created ${placed.issueKey}` : `commented on ${placed.issueKey}`;
    log(`[alert-ticket] ${what} for group ${label}`);
    return {
      status: "filed",
      issueKey: placed.issueKey,
      url: jira.browseUrl(placed.issueKey),
      created: placed.created,
      regressionOf: placed.regressionOf,
      warning: warnings.length > 0 ? warnings.join("; ") : undefined,
    };
  }

  return {
    async ticketFor(group, alerts, options = {}) {
      const candidates = alerts.filter((alert) => alert.status === "firing" && alert.labels.sentinel_class);
      if (candidates.length === 0) return undefined;

      let kinds: TicketKinds;
      try {
        kinds = await loadKinds();
      } catch (err) {
        const reason = `cannot tell whether the alert is a ticket kind: ${errorMessage(err)}`;
        log(`[alert-ticket] ERROR: no SDS issue filed: ${reason}`);
        return { status: "failed", reason };
      }

      const ticketable = candidates.filter((alert) => kinds.has(kindKey(alert.labels.sentinel_class, alert.labels.severity ?? "")));
      if (ticketable.length === 0) return undefined;

      let identity: string;
      try {
        identity = groupIdentity(group.groupLabels, ticketable[0]);
      } catch (err) {
        const reason = errorMessage(err);
        log(`[alert-ticket] ERROR: no SDS issue filed: ${reason}`);
        return { status: "failed", reason };
      }

      if (options.onlyIfUnrecorded && records.has(identity)) return undefined;

      const running = inflight.get(identity);
      if (running !== undefined) return running;
      const work = file(identity, ticketable).finally(() => inflight.delete(identity));
      inflight.set(identity, work);
      return work;
    },
  };
}
