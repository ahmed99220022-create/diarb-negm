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
import { parseRestoreGateMaxMinutes } from './backup-math';
import { normalizePathForRateLimit } from '../rate-limit-window';

let activeSince: number | null = null;
let deadlineMs: number | null = null;
let cancelRequested = false;

export function beginRestoreWriteGate(nowMs = Date.now()): void {
  activeSince = nowMs;
  deadlineMs =
    nowMs +
    parseRestoreGateMaxMinutes(process.env.RESTORE_GATE_MAX_MINUTES) * 60_000;
  cancelRequested = false;
}
export function endRestoreWriteGate(): void {
  activeSince = null;
  deadlineMs = null;
  cancelRequested = false;
}
export function restoreWriteGateActive(): boolean {
  return activeSince !== null;
}
/** Owner cancel (POST /admin/backups/restore-cancel, exempt from
 *  the gate): honoured at the next pre-wipe checkpoint. */
export function requestRestoreCancel(): boolean {
  if (activeSince === null) return false;
  cancelRequested = true;
  return true;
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
/** Pre-wipe checkpoint: throws a coded error the restore maps to
 *  an explicit abort (gate released by the caller's finally). */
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
