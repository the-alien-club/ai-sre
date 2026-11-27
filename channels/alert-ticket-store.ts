// Which SDS issue this agent filed for which Alertmanager group.
//
// One issue per group (alert-ticket.ts), keyed by the group's identity. The Jira label is the source of
// truth for "does an issue exist"; this record is what the channel falls back on when Jira cannot
// be asked, and what survives the nightly pm2 restart.
//
// Same file discipline as remediation-store.ts: atomic write (temp file + rename); a corrupt or
// unreadable file is logged and treated as empty rather than stopping the channel.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AlertTicketRecord {
  identity: string; // the group's identity (alert-ticket.ts groupIdentity), the same from either Alertmanager
  label: string; // the ALERT{<hash>} Jira label that finds the issue
  issueKey: string; // SDS-<n>
  recordedAt: number;
}

export interface AlertTicketStoreOptions {
  path: string;
  /** Records older than this are dropped on load. */
  maxAgeMs?: number;
  now?: () => number;
}

export interface AlertTicketStore {
  load(): Map<string, AlertTicketRecord>;
  /** @throws Error when the records cannot be written; the caller decides what that means. */
  save(records: Map<string, AlertTicketRecord>): void;
}

// Longer than an incident stays open in practice; a group that is still firing is re-recorded
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is AlertTicketRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.identity === "string" &&
    candidate.identity !== "" &&
    typeof candidate.label === "string" &&
    typeof candidate.issueKey === "string" &&
    typeof candidate.recordedAt === "number"
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createAlertTicketStore(options: AlertTicketStoreOptions): AlertTicketStore {
  const { path, maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now } = options;
  const tempPath = `${path}.tmp`;

  return {
    load() {
      const restored = new Map<string, AlertTicketRecord>();

      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch (err) {
        // A missing file is the normal first-run case and says nothing worth logging.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          console.error(`[alert-ticket-store] could not read ${path}, starting with no records: ${errorMessage(err)}`);
        }
        return restored;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        console.error(`[alert-ticket-store] ${path} is not valid JSON, starting with no records: ${errorMessage(err)}`);
        return restored;
      }
      if (!Array.isArray(parsed)) {
        console.error(`[alert-ticket-store] ${path} is not an array, starting with no records`);
        return restored;
      }

      const cutoff = now() - maxAgeMs;
      let dropped = 0;
      for (const entry of parsed) {
        if (!isRecord(entry) || entry.recordedAt < cutoff) {
          dropped++;
          continue;
        }
        restored.set(entry.identity, { identity: entry.identity, label: entry.label, issueKey: entry.issueKey, recordedAt: entry.recordedAt });
      }
      if (dropped > 0) console.error(`[alert-ticket-store] dropped ${dropped} stale or malformed record(s) from ${path}`);

      return restored;
    },

    save(records) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(tempPath, JSON.stringify([...records.values()], null, 2), "utf8");
        renameSync(tempPath, path);
      } catch (err) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Nothing to clean up, or the directory is unwritable: the error below is the one to report.
        }
        throw new Error(`[alert-ticket-store] failed to persist ${path}: ${errorMessage(err)}`);
      }
    },
  };
}
