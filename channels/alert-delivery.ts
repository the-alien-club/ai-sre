// What POST /alert does with a parsed Alertmanager payload, apart from HTTP.
//
// Each alert takes exactly one path:
// - sentinel's remediable alerts go to the remediator (sentinel-remediation.ts), which has its
//   own per-episode dedupe and never reaches the session;
// - a copy of an alert already accepted (alert-dedupe.ts): the second Alertmanager's, or a
//   repeat_interval re-send of the same episode, is counted and dropped;
// - a resolved alert never reaches the session (resolved-reply.ts): when its fingerprint has a
//   live escalation thread it is answered there in code, otherwise it is dropped;
// - everything else is pushed to the session, all of one notification in ONE message (one
//   session turn for a Falco burst on 8 nodes), listing only the alerts the filters above kept.
//
// Each dropped duplicate and each pushed alert is one log line naming the alert's
// fingerprint, status and startsAt, so pm2's error log shows what the dedupe decided and why.
// Only those three fields are logged: they identify the episode and carry no secret (labels
// and annotations, which can, are never logged). Session heartbeats do not come through here
// and are never logged when they succeed.

import type { AlertDedupe } from "./alert-dedupe.js";
import type { LiveThread, ResolvedReplier } from "./resolved-reply.js";
import { isRemediable } from "./sentinel-remediation.js";

// -- Types for Alertmanager-compatible webhook payload ------------------------

export interface AlertmanagerAlert {
  status: "firing" | "resolved";
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: string;
  endsAt: string;
  generatorURL?: string;
  fingerprint: string;
}

export interface AlertmanagerPayload {
  version?: string;
  groupKey?: string;
  truncatedAlerts?: number;
  status: "firing" | "resolved";
  receiver: string;
  groupLabels: Record<string, string>;
  commonLabels: Record<string, string>;
  commonAnnotations: Record<string, string>;
  externalURL?: string;
  alerts: AlertmanagerAlert[];
}

// -- Delivery -----------------------------------------------------------------

export interface AlertDeliveryDeps {
  dedupe: AlertDedupe;
  /** Answers a resolve in its escalation thread, when there is one. */
  resolvedReplier: ResolvedReplier;
  /**
   * Pushes the alerts of one notification to the session as ONE message. Bounded by the caller;
   * rejects when the push failed, in which case none of them is taken as delivered.
   */
  push: (alerts: AlertmanagerAlert[], groupStatus: AlertmanagerPayload["status"]) => Promise<void>;
  /** Hands one remediable alert to the remediator. Must not throw; the work is not awaited. */
  remediate: (alert: AlertmanagerAlert) => void;
  log?: (line: string) => void;
}

export interface AlertDeliveryCounts {
  received: number;
  pushed: number;
  remediable: number;
  failed: number;
  duplicates: number;
  /** Resolves answered in their escalation thread. */
  resolvedReplied: number;
  /** Resolves with no live escalation thread: dropped, the session never sees them. */
  resolvedDropped: number;
}

export interface AlertDeliveryResult {
  /** 207 when at least one push failed, so the sender's log shows a partial delivery. */
  httpStatus: 200 | 207;
  counts: AlertDeliveryCounts;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

/**
 * The alert's identity for a log line. Each value is JSON-quoted: they come from the sender,
 * and a newline in one must not forge a second log line.
 */
function describeAlert(alert: Pick<AlertmanagerAlert, "fingerprint" | "startsAt">, status: unknown): string {
  const quote = (value: unknown) => (value === undefined ? "none" : JSON.stringify(value));
  return `fingerprint=${quote(alert.fingerprint)} status=${quote(status)} startsAt=${quote(alert.startsAt)}`;
}

interface PushedAlert {
  alert: AlertmanagerAlert;
  status: AlertmanagerAlert["status"];
  /** The dedupe key it was accepted under, or undefined when it could not be keyed. */
  key: string | undefined;
}

/**
 * One push for all of `accepted` (one session turn, however many alerts), logged per alert.
 * When it fails every alert's key is released: they were not delivered after all, so the other
 * Alertmanager's copy, or the next repeat, must be allowed through.
 */
async function pushGroup(
  accepted: PushedAlert[],
  groupStatus: AlertmanagerPayload["status"],
  deps: Pick<AlertDeliveryDeps, "dedupe" | "push"> & { log: (line: string) => void }
): Promise<{ failed: number }> {
  if (accepted.length === 0) return { failed: 0 };
  try {
    await deps.push(
      accepted.map(({ alert }) => alert),
      groupStatus
    );
  } catch (err) {
    for (const { alert, status, key } of accepted) {
      deps.log(`[signoz-webhook] could not push alert ${describeAlert(alert, status)} to the agent: ${errorMessage(err)}`);
      if (key !== undefined) deps.dedupe.release(key);
    }
    return { failed: accepted.length };
  }
  for (const { alert, status } of accepted) deps.log(`[signoz-webhook] pushed alert ${describeAlert(alert, status)}`);
  return { failed: 0 };
}

export async function deliverAlerts(payload: AlertmanagerPayload, deps: AlertDeliveryDeps): Promise<AlertDeliveryResult> {
  const { dedupe, resolvedReplier, push, remediate, log = (line: string) => console.error(line) } = deps;

  // Remediable alerts are handled in code and never reach the session. The Rundeck calls are
  // not awaited: Alertmanager needs no more than receipt, and a retry it made on a slow answer
  // would be deduplicated by the remediator anyway.
  const remediable = new Set(payload.alerts.filter((alert) => isRemediable(alert)));
  for (const alert of remediable) remediate(alert);

  // Claimed synchronously, before any push is awaited, so two copies in one payload or in
  // two concurrent requests cannot both pass.
  type Accepted = PushedAlert;
  const toPush: Accepted[] = [];
  const resolves: Accepted[] = [];
  let duplicates = 0;
  for (const alert of payload.alerts) {
    if (remediable.has(alert)) continue;
    const status = alert.status ?? payload.status;
    const verdict = dedupe.claim({ fingerprint: alert.fingerprint, status, startsAt: alert.startsAt });
    if (verdict.kind === "duplicate") {
      duplicates++;
      log(`[signoz-webhook] dropped duplicate alert ${describeAlert(alert, status)}: first accepted ${seconds(verdict.ageMs)} ago`);
      continue;
    }
    const accepted: Accepted = { alert, status, key: verdict.kind === "first" ? verdict.key : undefined };
    if (status === "resolved") {
      resolves.push(accepted);
      continue;
    }
    if (verdict.kind === "unkeyed") {
      log(`[signoz-webhook] WARNING: pushing an alert that cannot be deduplicated (${verdict.reason}); every copy of it will reach the agent`);
    }
    toPush.push(accepted);
  }

  // A resolve is answered in its escalation thread when it has one and dropped when it does not.
  // A reply that fails goes to the session instead: the resolution is then never lost, and the
  // agent can post it with its own tools.
  let resolvedReplied = 0;
  let resolvedDropped = 0;
  const replies: Array<{ accepted: Accepted; thread: LiveThread }> = [];
  for (const accepted of resolves) {
    const fingerprint = accepted.alert.fingerprint;
    const thread = typeof fingerprint === "string" && fingerprint.length > 0 ? resolvedReplier.find(fingerprint) : undefined;
    if (thread === undefined) {
      resolvedDropped++;
      log(`[signoz-webhook] dropped resolved alert ${describeAlert(accepted.alert, accepted.status)}: no live escalation thread`);
      continue;
    }
    replies.push({ accepted, thread });
  }
  const replyResults = await Promise.allSettled(replies.map(({ accepted, thread }) => resolvedReplier.reply(thread, accepted.alert)));
  replyResults.forEach((result, index) => {
    const { accepted, thread } = replies[index];
    if (result.status === "fulfilled") {
      resolvedReplied++;
      log(`[signoz-webhook] answered resolved alert ${describeAlert(accepted.alert, accepted.status)} in its escalation thread ${JSON.stringify(thread.threadTs)}`);
      return;
    }
    log(`[signoz-webhook] could not answer resolved alert ${describeAlert(accepted.alert, accepted.status)} in its escalation thread, pushing it to the agent: ${errorMessage(result.reason)}`);
    toPush.push(accepted);
  });

  const { failed } = await pushGroup(toPush, payload.status, { dedupe, push, log });

  return {
    httpStatus: failed > 0 ? 207 : 200,
    counts: {
      received: payload.alerts.length,
      pushed: toPush.length - failed,
      remediable: remediable.size,
      failed,
      duplicates,
      resolvedReplied,
      resolvedDropped,
    },
  };
}
