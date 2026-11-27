// A resolved alert, answered in code.
//
// The session used to receive every resolve, and the runbook told it to drop it: one LLM turn
// per resolve for nothing. A resolve now never reaches the session. The one place it matters is
// a thread the team is already watching: when the alert has a live escalation, this posts
// "resolved" in that thread itself, with no model in the loop.
//
// The escalations belong to slack-sre.ts, a separate process: it holds them in memory and writes
// data/slack-escalations.json (escalation-store.ts). This channel only reads that file, one
// read per resolve, and never writes it, because a write here would be overwritten by the
// next one from slack-sre. It does not stop the escalation's nag timer for the same reason:
// the nag stops when an operator replies or the agent calls resolve_escalation, as before.
//
// Posting uses the same bot as slack-sre.ts, through the same bounded, single-attempt poster
// (slack-poster.ts).

import type { AlertmanagerAlert } from "./alert-delivery.js";
import type { Escalation } from "./escalation-store.js";
import type { SlackPoster } from "./slack-poster.js";
import { escapeSlackText } from "./slack-text.js";

/** The Slack thread of a live escalation. */
export interface LiveThread {
  channel: string;
  threadTs: string;
  alertName: string;
  environment: string;
}

export interface ResolvedReplier {
  /** The live escalation thread of this fingerprint, or undefined when there is none. */
  find(fingerprint: string): LiveThread | undefined;
  /** Posts the resolution in the thread. Rejects when it could not be posted. */
  reply(thread: LiveThread, alert: AlertmanagerAlert): Promise<void>;
}

/**
 * A live thread: one that was posted (it has a channel and a ts) and was not superseded by a
 * newer escalation or retired for age. An acknowledged one is still live: the operators who
 * answered are following it, and it is where they expect to read the resolution.
 */
export function findLiveThread(escalations: Map<string, Escalation>, fingerprint: string): LiveThread | undefined {
  const escalation = escalations.get(fingerprint);
  if (escalation === undefined || escalation.superseded) return undefined;
  if (escalation.slackChannel === undefined || escalation.slackThreadTs === undefined) return undefined;
  return {
    channel: escalation.slackChannel,
    threadTs: escalation.slackThreadTs,
    alertName: escalation.alertName,
    environment: escalation.environment,
  };
}

/** The in-thread message. Everything that came from the sender is escaped, so it cannot mention anyone. */
export function resolvedText(thread: LiveThread, alert: AlertmanagerAlert): string {
  const endedAt = alert.endsAt && !alert.endsAt.startsWith("0001-") ? ` at ${escapeSlackText(alert.endsAt)}` : "";
  return `:white_check_mark: *Resolved*: alert *${escapeSlackText(thread.alertName)}* [${escapeSlackText(thread.environment.toUpperCase())}] cleared${endedAt}. Posted by the alert channel, no investigation was run.`;
}

export interface ResolvedReplierOptions {
  /** Reads the escalations slack-sre.ts persisted. Called once per resolve. */
  loadEscalations: () => Map<string, Escalation>;
  poster: SlackPoster;
}

export function createResolvedReplier(options: ResolvedReplierOptions): ResolvedReplier {
  const { loadEscalations, poster } = options;
  return {
    find: (fingerprint) => findLiveThread(loadEscalations(), fingerprint),
    async reply(thread, alert) {
      await poster.post({ channel: thread.channel, thread_ts: thread.threadTs, text: resolvedText(thread, alert) });
    },
  };
}
