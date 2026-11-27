// Why the session is down, when the session watchdog can tell, as GET /health/session reports it.
//
// scripts/session-watchdog.sh writes a `session_cause` file in its state directory while the probe
// fails for a cause no restart fixes, and removes it once the probe answers 200:
//
//   {"cause":"oauth_expired","since":"<ISO>"}
//
// Today the only such cause is a Claude OAuth token whose refresh failed. From 2026-11-11 to
// 2026-11-26 every turn answered 401 while /health/session said only `never_acked`, and nothing
// outside the session's own tmux pane named the reason.
//
// These fields are added to the /health/session body, beside the heartbeat's own; they never
// change its HTTP status, which sentinel's `sre_agent` hop reads.

import { readFile } from "node:fs/promises";
import { z } from "zod";

/** Where the watchdog's systemd unit keeps its state (StateDirectory=sre-agent-watchdog). */
export const DEFAULT_SESSION_CAUSE_PATH = "/var/lib/sre-agent-watchdog/session_cause";

export interface SessionCause {
  /**
   * null when the watchdog names no cause; "record_unreadable" when its record exists but could
   * not be read, which is never reported as "no cause".
   */
  cause: "oauth_expired" | "record_unreadable" | null;
  /** When the cause began (for oauth_expired, when the token expired), or null. */
  cause_since: string | null;
}

const CauseRecord = z.object({
  cause: z.literal("oauth_expired"),
  since: z.string().datetime(),
});

export interface SessionCauseDeps {
  path: string;
  log?: (line: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissingFile(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/**
 * Reads the record. Never rejects: no record is "no known cause", and an unreadable or malformed
 * one is logged and reported as "record_unreadable", so the probe still answers and the problem is
 * visible.
 */
export function createSessionCauseReader(deps: SessionCauseDeps): () => Promise<SessionCause> {
  const { path, log = (line: string) => console.error(line) } = deps;

  return async () => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if (isMissingFile(err)) return { cause: null, cause_since: null };
      log(`[signoz-webhook] could not read the watchdog's session cause ${path}: ${errorMessage(err)}`);
      return { cause: "record_unreadable", cause_since: null };
    }

    try {
      const record = CauseRecord.parse(JSON.parse(text));
      return { cause: record.cause, cause_since: record.since };
    } catch (err) {
      log(`[signoz-webhook] the watchdog's session cause ${path} is malformed: ${errorMessage(err)}`);
      return { cause: "record_unreadable", cause_since: null };
    }
  };
}
