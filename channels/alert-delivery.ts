// What POST /alert does with a parsed Alertmanager payload, apart from HTTP.
//
// Each alert takes exactly one path, and the filters run in this order. Order matters: the
// dedupe goes first so that a second copy never reaches a later filter (a resolve is answered
// in its thread once, a held alert is held once).
//   0. remediable (sentinel_class=remediable): the remediator, nothing else sees it;
//   1. B1 dedupe: a copy of an episode already accepted is dropped;
//   2. B2 resolves: cancel the held firing alert it ends (B3, logged `flapping`), then answer in
//      the escalation thread if there is one, else drop; a resolve never reaches the session;
//   3. B3 flap hold: a firing legacy alert (no sentinel_class label) waits 10 min; sentinel
//      alerts never wait; the held alerts of one notification are released together by
//      releaseHeldAlerts, after the hold, through step 4;
//   4. B4 collapse: whatever is left of the notification is ONE push to the session. Before it,
//      a firing alert of a ticket kind gets its SDS issue filed (alert-ticket.ts) and the issue
//      goes to the session with it; a firing alert asking sentinel_fix="alongside" has its fix
//      started with that issue key (sentinel-remediation.ts).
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

import { dedupeKey, type AlertDedupe } from "./alert-dedupe.js";
import { FLAP_HOLD_MS, isHoldable, type FlapHold } from "./alert-hold.js";
import type { AlertTicketer, TicketOutcome } from "./alert-ticket.js";
import type { LiveThread, ResolvedReplier } from "./resolved-reply.js";
import { isFixAlongside, isRemediable } from "./sentinel-remediation.js";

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
  /** Holds firing legacy alerts, and drops them if they resolve first. */
  flapHold: FlapHold;
  /** Answers a resolve in its escalation thread, when there is one. */
  resolvedReplier: ResolvedReplier;
  /**
   * Pushes the alerts of one notification to the session as ONE message. Bounded by the caller;
   * rejects when the push failed, in which case none of them is taken as delivered.
   */
  push: (alerts: AlertmanagerAlert[], groupStatus: AlertmanagerPayload["status"], ticket?: TicketOutcome) => Promise<void>;
  /** Hands one remediable alert to the remediator. Must not throw; the work is not awaited. */
  remediate: (alert: AlertmanagerAlert) => void;
  /** Files the SDS issue of the group a ticket-kind alert belongs to. Never rejects. */
  ticketer: AlertTicketer;
  /** Hands one fix-alongside alert, with what the ticketer returned, to the remediator. Must not throw; not awaited. */
  fixAlongside: (alert: AlertmanagerAlert, ticket: TicketOutcome | undefined) => void;
  log?: (line: string) => void;
}

export interface AlertDeliveryCounts {
  received: number;
  pushed: number;
  remediable: number;
  failed: number;
  duplicates: number;
  /** Firing legacy alerts held for the flap hold. */
  held: number;
  /** Held alerts dropped because they resolved first. */
  flapping: number;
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
  deps: Pick<AlertDeliveryDeps, "dedupe" | "push"> & { log: (line: string) => void },
  ticket?: TicketOutcome
): Promise<{ failed: number }> {
  if (accepted.length === 0) return { failed: 0 };
  try {
    await deps.push(
      accepted.map(({ alert }) => alert),
      groupStatus,
      ticket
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
  const { dedupe, flapHold, resolvedReplier, push, remediate, ticketer, fixAlongside, log = (line: string) => console.error(line) } = deps;

  // Remediable alerts are handled in code and never reach the session. The Rundeck calls are
  // not awaited: Alertmanager needs no more than receipt, and a retry it made on a slow answer
  // would be deduplicated by the remediator anyway.
  const remediable = new Set(payload.alerts.filter((alert) => isRemediable(alert)));
  for (const alert of remediable) remediate(alert);

  // Claimed synchronously, before any push is awaited, so two copies in one payload or in
  // two concurrent requests cannot both pass.
  type Accepted = PushedAlert;
  const toPush: Accepted[] = [];
  const toHold: Accepted[] = [];
  const resolves: Accepted[] = [];
  let duplicates = 0;
  // Firing duplicates of a sentinel alert: the session has the alert already, but its group may have
  // no issue (the filing failed when it first came), and the fix waits for one
  const refile: AlertmanagerAlert[] = [];
  for (const alert of payload.alerts) {
    if (remediable.has(alert)) continue;
    const status = alert.status ?? payload.status;
    // A firing sentinel alert waits on Jira before its push; its claim reaches the disk after it
    const filesIssue = status === "firing" && Boolean(alert.labels?.sentinel_class);
    const verdict = dedupe.claim({ fingerprint: alert.fingerprint, status, startsAt: alert.startsAt }, { deferPersist: filesIssue });
    if (verdict.kind === "duplicate") {
      duplicates++;
      log(`[signoz-webhook] dropped duplicate alert ${describeAlert(alert, status)}: first accepted ${seconds(verdict.ageMs)} ago`);
      if (status === "firing" && alert.labels?.sentinel_class) refile.push(alert);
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
    // Only a keyed alert is held: an unkeyed one has no identity its resolve could cancel it by
    if (verdict.kind === "first" && isHoldable(alert)) {
      toHold.push(accepted);
      continue;
    }
    toPush.push(accepted);
  }
  // Written in the same tick as the claims above, so a restart cannot see a claimed key and no held alert
  flapHold.hold(
    toHold.map(({ alert }) => alert),
    payload.status
  );
  if (toHold.length > 0) log(`[signoz-webhook] holding ${toHold.length} legacy alert(s) for ${FLAP_HOLD_MS / 60_000} min; a resolve inside that drops them`);

  // A resolve first cancels the held firing alert it ends: that alert flapped, and never reaches
  // the session. It is then answered in its escalation thread when it has one and dropped when
  // it does not. in its escalation thread when it has one and dropped when it does not.
  // A reply that fails goes to the session instead: the resolution is then never lost, and the
  // agent can post it with its own tools.
  let resolvedReplied = 0;
  let resolvedDropped = 0;
  let flapping = 0;
  const replies: Array<{ accepted: Accepted; thread: LiveThread }> = [];
  for (const accepted of resolves) {
    const fingerprint = accepted.alert.fingerprint;
    const keyed = typeof fingerprint === "string" && fingerprint.length > 0;
    const cancelled = keyed ? flapHold.cancel(fingerprint, accepted.alert.startsAt) : undefined;
    if (cancelled !== undefined) {
      flapping++;
      log(`[signoz-webhook] dropped flapping alert ${describeAlert(accepted.alert, accepted.status)}: it resolved ${seconds(cancelled.heldMs)} into its ${FLAP_HOLD_MS / 60_000} min hold`);
    }
    const thread = keyed ? resolvedReplier.find(fingerprint) : undefined;
    if (thread === undefined) {
      if (cancelled === undefined) {
        resolvedDropped++;
        log(`[signoz-webhook] dropped resolved alert ${describeAlert(accepted.alert, accepted.status)}: no live escalation thread`);
      }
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

  // The issue is filed before the push, so the session is told its key (or that filing failed), and
  // before the fix, which runs only with a key. A copy of the group dropped above never gets here.
  const firing = toPush.filter(({ status }) => status === "firing").map(({ alert }) => alert);
  const ticket = firing.length > 0 ? await ticketer.ticketFor({ groupLabels: payload.groupLabels }, firing) : undefined;
  if (ticket?.status === "failed") log(`[signoz-webhook] ERROR: no SDS issue for this notification, the agent is told: ${ticket.reason}`);
  for (const alert of firing) {
    if (isFixAlongside(alert)) fixAlongside(alert, ticket);
  }

  const { failed } = await pushGroup(toPush, payload.status, { dedupe, push, log }, ticket);
  dedupe.flush();

  // A re-send is the only retry a failed filing gets: the group's issue is filed now if it still has
  // none, and the fix starts with it (the remediator's own record stops a second run). Skipped when
  // this notification just tried the group.
  if (refile.length > 0 && ticket === undefined) {
    const late = await ticketer.ticketFor({ groupLabels: payload.groupLabels }, refile, { onlyIfUnrecorded: true });
    if (late?.status === "filed") {
      log(`[signoz-webhook] filed ${late.issueKey} for a re-sent alert whose group had no issue`);
      for (const alert of refile) {
        if (isFixAlongside(alert)) fixAlongside(alert, late);
      }
    } else if (late?.status === "failed") {
      log(`[signoz-webhook] ERROR: a re-sent alert's group still has no SDS issue: ${late.reason}`);
    }
  }

  return {
    httpStatus: failed > 0 ? 207 : 200,
    counts: {
      received: payload.alerts.length,
      pushed: toPush.length - failed,
      remediable: remediable.size,
      failed,
      duplicates,
      held: toHold.length,
      flapping,
      resolvedReplied,
      resolvedDropped,
    },
  };
}

/**
 * Pushes the held alerts of one notification, now that their hold is over, as one message. It
 * is the flap hold's release callback (alert-hold.ts) and never rejects: an alert that cannot be
 * pushed is logged and its dedupe key released, so the Alertmanager's next repeat_interval
 * re-send reaches the session instead of being dropped as a copy of an alert nobody saw.
 */
export async function releaseHeldAlerts(
  alerts: AlertmanagerAlert[],
  groupStatus: AlertmanagerPayload["status"],
  deps: Pick<AlertDeliveryDeps, "dedupe" | "push"> & { log?: (line: string) => void }
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const accepted: PushedAlert[] = alerts.map((alert) => {
    const status = alert.status ?? groupStatus;
    const identity = dedupeKey({ fingerprint: alert.fingerprint, status, startsAt: alert.startsAt });
    return { alert, status, key: "key" in identity ? identity.key : undefined };
  });
  log(`[signoz-webhook] releasing ${accepted.length} legacy alert(s) held for ${FLAP_HOLD_MS / 60_000} min`);
  await pushGroup(accepted, groupStatus, { dedupe: deps.dedupe, push: deps.push, log });
}
