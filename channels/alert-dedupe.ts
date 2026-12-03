// Dedupe of alert deliveries: across the two Alertmanagers, and across an episode's re-sends.
//
// Sentinel's AM-S (VM-A) and AM-R (Railway) both deliver every alert to POST /alert. The two
// copies carry the same per-alert `fingerprint`, the same `status` and a byte-identical
// `startsAt` (both relays pass SigNoz's through verbatim); only the payload's `receiver` and
// `groupKey` differ, and they arrive seconds to minutes apart. Each Alertmanager also re-sends a
// still-firing alert every `repeat_interval`, with the same startsAt. Without this, every copy
// reaches the session and costs it a triage.
//
// - The key is (fingerprint, status, startsAt): a resolve is never swallowed by its firing,
//   and `receiver` / `groupKey` are never part of it, because they are what differs.
// - One push per episode: a key is held for DEDUPE_TTL_MS (7 days), so neither the second
//   Alertmanager's copy nor any repeat_interval re-send of the same episode reaches the
//   session again. A new episode of the same alert has a new startsAt, hence a new key. The TTL
//   is the bound for an episode that never resolves: after 7 days it is pushed once more.
// - Persisted like the escalation store (escalation-store.ts), because the VM restarts the
//   agent nightly: an in-memory store forgot every held key at 03:00 and re-pushed every
//   still-firing alert. The file is written atomically (temp file + rename).
// - An alert without a fingerprint or startsAt is never deduped, so a malformed sender cannot
//   suppress real alerts.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** How long an accepted key is held: an episode's re-sends are dropped for this long. */
export const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A flood of distinct alerts cannot grow the store past this; the oldest entries go first. */
export const DEDUPE_MAX_ENTRIES = 10_000;

/** The fields of one Alertmanager alert the key is made of; `status` is the effective one. */
export interface AlertIdentity {
  fingerprint: unknown;
  status: unknown;
  startsAt: unknown;
}

export type DedupeVerdict =
  /** First delivery of this key: push it. `key` is what `release` takes if the push fails. */
  | { kind: "first"; key: string }
  /** Already accepted `ageMs` ago: do not push. */
  | { kind: "duplicate"; key: string; ageMs: number }
  /** Cannot be keyed: push it, and nothing was recorded. */
  | { kind: "unkeyed"; reason: string };

export interface AlertDedupe {
  /**
   * Classifies one delivery, and records it when it is the first of its key. The record is held in
   * memory at once (a concurrent copy is still a duplicate) and written to disk at once too, unless
   * `deferPersist` is set: then it is written by `flush()`, so a process that dies before the alert
   * was delivered leaves no key behind and the Alertmanager's retry is not taken for a copy.
   */
  claim(alert: AlertIdentity, options?: { deferPersist?: boolean }): DedupeVerdict;
  /** Writes the keys claimed with `deferPersist` to disk. */
  flush(): void;
  /** Forgets a key whose push failed, so the other Alertmanager's copy is not dropped. */
  release(key: string): void;
  /** The number of keys currently held. */
  size(): number;
}

export interface AlertDedupeOptions {
  /** Where the held keys live, so they survive a restart. Its directory is created if missing. */
  path?: string;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  /** Where persistence problems are reported. */
  log?: (line: string) => void;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The key of a delivery, or why it has none. */
export function dedupeKey(alert: AlertIdentity): { key: string } | { reason: string } {
  if (!nonEmptyString(alert.fingerprint)) return { reason: "the alert has no fingerprint" };
  if (!nonEmptyString(alert.startsAt)) return { reason: "the alert has no startsAt" };
  if (!nonEmptyString(alert.status)) return { reason: "the alert has no status" };
  return { key: `${alert.fingerprint}|${alert.status}|${alert.startsAt}` };
}

function isStoredEntry(value: unknown): value is { key: string; acceptedAt: number } {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.key === "string" && typeof candidate.acceptedAt === "number" && Number.isFinite(candidate.acceptedAt);
}

export function createAlertDedupe(options: AlertDedupeOptions = {}): AlertDedupe {
  const { path, ttlMs = DEDUPE_TTL_MS, maxEntries = DEDUPE_MAX_ENTRIES, now = Date.now, log = (line: string) => console.error(line) } = options;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError(`dedupe ttl must be a positive number of ms, got ${ttlMs}`);
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) throw new RangeError(`dedupe capacity must be a positive integer, got ${maxEntries}`);

  // key → accepted-at ms. A Map iterates in insertion order and a key is only ever inserted
  // when it is accepted, so the first entries are always the oldest.
  const accepted = new Map<string, number>();

  function restore(): void {
    if (path === undefined) return;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      // A missing file is the normal first run
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`[alert-dedupe] could not read ${path}, starting with no held keys: ${errorMessage(err)}`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      // Losing the keys costs at most one re-push per firing alert; refusing to start would cost the channel
      log(`[alert-dedupe] ${path} is not valid JSON, starting with no held keys: ${errorMessage(err)}`);
      return;
    }
    if (!Array.isArray(parsed)) {
      log(`[alert-dedupe] ${path} is not an array, starting with no held keys`);
      return;
    }
    const at = now();
    const entries = parsed.filter(isStoredEntry).filter((entry) => at - entry.acceptedAt < ttlMs);
    if (entries.length !== parsed.length) log(`[alert-dedupe] dropped ${parsed.length - entries.length} expired or malformed key(s) from ${path}`);
    // Oldest first, so the Map's insertion order is again the age order
    entries.sort((a, b) => a.acceptedAt - b.acceptedAt);
    for (const entry of entries.slice(-maxEntries)) accepted.set(entry.key, entry.acceptedAt);
  }

  function persist(): void {
    if (path === undefined) return;
    const tempPath = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(tempPath, JSON.stringify([...accepted].map(([key, acceptedAt]) => ({ key, acceptedAt }))), "utf8");
      renameSync(tempPath, path);
    } catch (err) {
      // The in-memory keys still hold until the next restart; what is lost is only the restart-proofing
      log(`[alert-dedupe] ERROR: failed to persist held keys to ${path}: ${errorMessage(err)}`);
      try {
        unlinkSync(tempPath);
      } catch {
        // Nothing to clean up, or the directory is unwritable: the error above is the one to report
      }
    }
  }

  /** Drops the expired keys; true when it dropped any. */
  function prune(at: number): boolean {
    let pruned = false;
    for (const [key, acceptedAt] of accepted) {
      if (at - acceptedAt < ttlMs) break;
      accepted.delete(key);
      pruned = true;
    }
    return pruned;
  }

  restore();

  let unwritten = false;

  return {
    claim(alert, claimOptions = {}) {
      const at = now();
      const pruned = prune(at);

      const identity = dedupeKey(alert);
      if ("reason" in identity) {
        if (pruned) persist();
        return { kind: "unkeyed", reason: identity.reason };
      }
      const { key } = identity;

      const acceptedAt = accepted.get(key);
      if (acceptedAt !== undefined) {
        if (pruned) persist();
        return { kind: "duplicate", key, ageMs: at - acceptedAt };
      }

      while (accepted.size >= maxEntries) {
        const oldest = accepted.keys().next();
        if (oldest.done) break;
        accepted.delete(oldest.value);
      }
      accepted.set(key, at);
      if (claimOptions.deferPersist) unwritten = true;
      else persist();
      return { kind: "first", key };
    },

    flush() {
      if (!unwritten) return;
      unwritten = false;
      persist();
    },

    release(key) {
      if (accepted.delete(key)) persist();
    },

    size() {
      return accepted.size;
    },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
