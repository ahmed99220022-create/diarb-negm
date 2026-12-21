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
let activeSince: number | null = null;

export function beginRestoreWriteGate(): void {
  activeSince = Date.now();
}
export function endRestoreWriteGate(): void {
  activeSince = null;
}
export function restoreWriteGateActive(): boolean {
  return activeSince !== null;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Express middleware: while a restore runs, non-read requests
 *  are refused 503 + Retry-After instead of being silently wiped
 *  by the restore or hanging behind table locks. Health and the
 *  restore execute call itself (already in flight when the gate
 *  rose) are unaffected — the gate is raised inside execute. */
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
    const path = (req.path ?? req.url ?? '').toLowerCase();
    if (path === '/health' || path.startsWith('/health/')) return next();
    res.set('Retry-After', '60');
    res.status(503).json({
      statusCode: 503,
      message:
        'فيه استعادة نسخة احتياطية شغالة دلوقتي — الكتابة واقفة مؤقتًا حمايةً لبياناتك، حاول تاني بعد دقيقة',
      code: 'restore-in-progress',
    });
  };
}
