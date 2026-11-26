// The flap hold: legacy alerts wait before they reach the session, and are dropped if they
// resolve first.
//
// 363 legacy alert episodes in 7 days ended in under 10 minutes: each cost the session a
// firing triage and a resolve for nothing. A legacy alert (no `sentinel_class` label) is held
// for FLAP_HOLD_MS. Its resolve inside that time cancels it, and it never reaches the session.
// Sentinel alerts (any `sentinel_class`) are never held: journeys and hops carry their own
// holds in the sentinel, and a real outage must page at once (isHoldable, alert-delivery.ts).
//
// The held alerts of one notification wait together and are released together, so a Falco
// burst held for 10 minutes is still one push afterwards (alert-delivery.ts).
//
// A held alert must never be lost to a restart, so the batches persist (atomic write, like the
// escalation store). On startup a batch not yet due is re-armed for its remaining time, and one
// that came due while the process was down is released at once: late, never dropped. A batch
// is removed from the file only after its release returned, so a crash mid-release delivers it
// again rather than not at all. Every wait is one bounded timer of at most `holdMs`.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AlertmanagerAlert, AlertmanagerPayload } from "./alert-delivery.js";

/** 10 min: a flap shorter than this never reaches the session. */
export const FLAP_HOLD_MS = 10 * 60 * 1000;

/** Releases the alerts of one batch. Must handle its own failures: it is called once. */
export type ReleaseHeld = (alerts: AlertmanagerAlert[], groupStatus: AlertmanagerPayload["status"]) => Promise<void>;

export interface FlapHold {
  /** Restores the persisted batches and arms their timers; `release` gets each when it is due. Call once, before `hold`. */
  start(release: ReleaseHeld): void;
  /** Holds the alerts of one notification for the hold time. */
  hold(alerts: AlertmanagerAlert[], groupStatus: AlertmanagerPayload["status"]): void;
  /**
   * Drops the held alert (fingerprint, startsAt) because it resolved. Returns how long it had been
   * held, or undefined when it is not held (never held, already released, or being released).
   */
  cancel(fingerprint: string, startsAt: string): { heldMs: number } | undefined;
  /** The number of alerts held. */
  size(): number;
}

export interface FlapHoldOptions {
  /** Where the batches live, so they survive a restart. Its directory is created if missing. */
  path?: string;
  holdMs?: number;
  now?: () => number;
  /** Runs `fn` once after `ms`; returns what cancels it. Injectable so tests need no real wait. */
  schedule?: (fn: () => void, ms: number) => () => void;
  log?: (line: string) => void;
}

interface Batch {
  id: string;
  /** When the batch was first held. */
  heldAt: number;
  dueAt: number;
  groupStatus: AlertmanagerPayload["status"];
  alerts: AlertmanagerAlert[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isStoredAlert(value: unknown): value is AlertmanagerAlert {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.fingerprint === "string" &&
    typeof candidate.startsAt === "string" &&
    typeof candidate.labels === "object" &&
    candidate.labels !== null &&
    typeof candidate.annotations === "object" &&
    candidate.annotations !== null
  );
}

function isStoredBatch(value: unknown): value is Batch {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.heldAt === "number" &&
    typeof candidate.dueAt === "number" &&
    (candidate.groupStatus === "firing" || candidate.groupStatus === "resolved") &&
    Array.isArray(candidate.alerts) &&
    candidate.alerts.length > 0 &&
    candidate.alerts.every(isStoredAlert)
  );
}

/** A legacy alert is one with no `sentinel_class` label at all: an empty one still marks a sentinel alert. */
export function isHoldable(alert: Pick<AlertmanagerAlert, "labels" | "fingerprint" | "startsAt">): boolean {
  if (typeof alert.labels === "object" && alert.labels !== null && "sentinel_class" in alert.labels) return false;
  // Without a fingerprint and startsAt its resolve could never find it: holding it would only delay it
  return typeof alert.fingerprint === "string" && alert.fingerprint.length > 0 && typeof alert.startsAt === "string" && alert.startsAt.length > 0;
}

export function createFlapHold(options: FlapHoldOptions = {}): FlapHold {
  const {
    path,
    holdMs = FLAP_HOLD_MS,
    now = Date.now,
    schedule = (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    log = (line: string) => console.error(line),
  } = options;
  if (!Number.isFinite(holdMs) || holdMs <= 0) throw new RangeError(`flap hold must be a positive number of ms, got ${holdMs}`);

  const batches = new Map<string, Batch>();
  const timers = new Map<string, () => void>();
  const releasing = new Set<string>();
  let releaseHeld: ReleaseHeld | undefined;

  function persist(): void {
    if (path === undefined) return;
    const tempPath = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(tempPath, JSON.stringify([...batches.values()]), "utf8");
      renameSync(tempPath, path);
    } catch (err) {
      // The batches still release from memory; what is lost is only their survival of a restart
      log(`[alert-hold] ERROR: failed to persist the held alerts to ${path}: ${errorMessage(err)}`);
      try {
        unlinkSync(tempPath);
      } catch {
        // Nothing to clean up, or the directory is unwritable: the error above is the one to report
      }
    }
  }

  function restore(): Batch[] {
    if (path === undefined) return [];
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`[alert-hold] ERROR: could not read ${path}; the alerts it held are lost: ${errorMessage(err)}`);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      log(`[alert-hold] ERROR: ${path} is not valid JSON; the alerts it held are lost: ${errorMessage(err)}`);
      return [];
    }
    if (!Array.isArray(parsed)) {
      log(`[alert-hold] ERROR: ${path} is not an array; the alerts it held are lost`);
      return [];
    }
    const valid = parsed.filter(isStoredBatch);
    if (valid.length !== parsed.length) log(`[alert-hold] ERROR: dropped ${parsed.length - valid.length} malformed batch(es) from ${path}`);
    return valid;
  }

  function arm(batch: Batch): void {
    // Never longer than the hold: a clock set back cannot park a batch for hours
    const wait = Math.min(Math.max(0, batch.dueAt - now()), holdMs);
    timers.set(batch.id, schedule(() => void release(batch), wait));
  }

  async function release(batch: Batch): Promise<void> {
    timers.delete(batch.id);
    if (!batches.has(batch.id) || releaseHeld === undefined) return;
    releasing.add(batch.id);
    try {
      await releaseHeld([...batch.alerts], batch.groupStatus);
    } catch (err) {
      // The release function handles its own failures; reaching here is a bug, and it is loud
      log(`[alert-hold] ERROR: releasing ${batch.alerts.length} held alert(s) threw: ${errorMessage(err)}`);
    } finally {
      releasing.delete(batch.id);
      batches.delete(batch.id);
      persist();
    }
  }

  return {
    start(release_) {
      if (releaseHeld !== undefined) throw new Error("the flap hold is already started");
      releaseHeld = release_;
      const restored = restore();
      for (const batch of restored) {
        batches.set(batch.id, batch);
        arm(batch);
      }
      if (restored.length > 0) {
        const alerts = restored.reduce((sum, batch) => sum + batch.alerts.length, 0);
        log(`[alert-hold] restored ${alerts} held alert(s) in ${restored.length} batch(es) from ${path}`);
      }
    },

    hold(alerts, groupStatus) {
      if (alerts.length === 0) return;
      if (releaseHeld === undefined) throw new Error("the flap hold is not started");
      const at = now();
      const batch: Batch = { id: randomUUID(), heldAt: at, dueAt: at + holdMs, groupStatus, alerts: [...alerts] };
      batches.set(batch.id, batch);
      persist();
      arm(batch);
    },

    cancel(fingerprint, startsAt) {
      for (const batch of batches.values()) {
        if (releasing.has(batch.id)) continue;
        const index = batch.alerts.findIndex((alert) => alert.fingerprint === fingerprint && alert.startsAt === startsAt);
        if (index === -1) continue;
        batch.alerts.splice(index, 1);
        if (batch.alerts.length === 0) {
          timers.get(batch.id)?.();
          timers.delete(batch.id);
          batches.delete(batch.id);
        }
        persist();
        return { heldMs: now() - batch.heldAt };
      }
      return undefined;
    },

    size() {
      let held = 0;
      for (const batch of batches.values()) held += batch.alerts.length;
      return held;
    },
  };
}
