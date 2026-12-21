// Restore write gate (adversarial audit 2, 2026-12-21): the
// safety-backup watermark aborted the restore on ANY write during
// the safety backup, making restore practically impossible under
// load, while the locked phase froze writers behind ACCESS
// EXCLUSIVE locks with no explanation. Now the owner restore
// raises this gate BEFORE the safety backup: HTTP writes get an
// explicit, retryable 503 (reads keep working), so the watermark
// window is quiet and the restore can actually complete. The
// watermark hash check under lock remains the safety net for
// writes that bypass HTTP (scheduler/internal jobs, other
// replicas — this gate is per-process; a multi-replica deploy
// must still restore in a quiet window or scale to one replica,
// and the watermark abort stays explicit with no silent loss).
//
// Adv3 P1-3: the gate now has a hard deadline
// (RESTORE_GATE_MAX_MINUTES, default 45) and an owner cancel flag.
// The deadline is an ABORT checkpoint, never an auto-open: writes
// stay 503 until the restore actually ends, but before any wipe
// the restore checks the deadline/cancel and aborts explicitly
// (no wipe, gate released) instead of freezing production writes
// for an unbounded B2/retention duration. The safety backup's
// offsite export is deferred until after the restore, so B2 is
// outside the gate window entirely.
//
// Adv4 P1-3: the deadline actually bounds the freeze. The safety
// build is capped to a share of the remaining gate time and is
// interrupted by owner cancel; inside the restore transaction
// every statement gets statement_timeout = time REMAINING (no
// 60s floor) and deadline/cancel are re-checked between tables
// and insert batches — aborting rolls the whole transaction
// back, so cancel stays honourable even after TRUNCATE. The
// only point of no return is COMMIT itself: cancel after that
// is answered honestly as too-late, never cancelRequested:true
// for a restore that will commit anyway.
import { parseRestoreGateMaxMinutes } from './backup-math';
import { normalizePathForRateLimit } from '../rate-limit-window';

let activeSince: number | null = null;
let deadlineMs: number | null = null;
let cancelRequested = false;
let pointOfNoReturn = false;

export function beginRestoreWriteGate(nowMs = Date.now()): void {
  activeSince = nowMs;
  deadlineMs =
    nowMs +
    parseRestoreGateMaxMinutes(process.env.RESTORE_GATE_MAX_MINUTES) * 60_000;
  cancelRequested = false;
  pointOfNoReturn = false;
}
export function endRestoreWriteGate(): void {
  activeSince = null;
  deadlineMs = null;
  cancelRequested = false;
  pointOfNoReturn = false;
}
export function restoreWriteGateActive(): boolean {
  return activeSince !== null;
}
/** Owner cancel (POST /admin/backups/restore-cancel, exempt from
 *  the gate): honoured at the next checkpoint — safety build,
 *  watermark, insert/verify batches — by aborting/rolling back.
 *  After COMMIT starts it is too late and says so (adv4 P1-3). */
export type RestoreCancelState =
  'not-active' | 'cancel-requested' | 'too-late-point-of-no-return';
export function requestRestoreCancelState(): RestoreCancelState {
  if (activeSince === null) return 'not-active';
  if (pointOfNoReturn) return 'too-late-point-of-no-return';
  cancelRequested = true;
  return 'cancel-requested';
}
export function requestRestoreCancel(): boolean {
  return requestRestoreCancelState() === 'cancel-requested';
}
/** Called immediately before COMMIT of the restore transaction:
 *  from here a cancel cannot be honoured and must not be
 *  reported as accepted. */
export function markRestorePointOfNoReturn(): void {
  pointOfNoReturn = true;
}
export function restorePointOfNoReturnReached(): boolean {
  return pointOfNoReturn;
}
export function restoreCancelRequested(): boolean {
  return cancelRequested;
}
export function restoreGateDeadlineExceeded(nowMs = Date.now()): boolean {
  return deadlineMs !== null && nowMs > deadlineMs;
}
export function restoreGateRemainingMs(nowMs = Date.now()): number | null {
  return deadlineMs === null ? null : Math.max(0, deadlineMs - nowMs);
}
export function restoreGateDeadlineMs(): number | null {
  return deadlineMs;
}
/** Deadline/cancel checkpoint: throws a coded error the restore
 *  maps to an explicit abort/rollback (gate released by the
 *  caller's finally). Checked before the safety build, before
 *  the wipe, and between tables/batches inside the transaction. */
export function assertRestoreGateWithinDeadline(nowMs = Date.now()): void {
  if (cancelRequested) {
    const e = new Error('restore-cancelled-by-owner');
    (e as { code?: string }).code = 'restore-cancelled-by-owner';
    throw e;
  }
  if (restoreGateDeadlineExceeded(nowMs)) {
    const e = new Error('restore-gate-deadline-exceeded');
    (e as { code?: string }).code = 'restore-gate-deadline-exceeded';
    throw e;
  }
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Express middleware: while a restore runs, non-read requests
 *  are refused 503 + Retry-After instead of being silently wiped
 *  by the restore or hanging behind table locks. Health and the
 *  restore execute call itself (already in flight when the gate
 *  rose) are unaffected — the gate is raised inside execute.
 *  The owner cancel endpoint stays reachable through the gate. */
export function restoreWriteGateMiddleware() {
  return (
    req: { method?: string; path?: string; url?: string },
    res: {
      set(name: string, value: string): unknown;
      status(code: number): { json(body: unknown): unknown };
    },
    next: () => void,
  ): void => {
    if (activeSince === null) return next();
    if (READ_METHODS.has((req.method ?? 'GET').toUpperCase())) return next();
    // Sec-adv4 P2-3: same normalization as the auth allowlist
    // (case/encoded/dot/;param/backslash/duplicate + trailing
    // slash) with EQUALITY, never endsWith — the owner's
    // restore-cancel emergency button must stay reachable in every
    // spelling Express routes to it, and no other path may ride
    // the exemption by suffix.
    const path = normalizePathForRateLimit(String(req.path ?? req.url ?? ''));
    if (path === '/health' || path.startsWith('/health/')) return next();
    if (path === '/admin/backups/restore-cancel') return next();
    res.set('Retry-After', '60');
    res.status(503).json({
      statusCode: 503,
      message:
        'فيه استعادة نسخة احتياطية شغالة دلوقتي — الكتابة واقفة مؤقتًا حمايةً لبياناتك، حاول تاني بعد دقيقة',
      code: 'restore-in-progress',
    });
  };
}
