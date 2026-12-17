// R64 Path A (D17) — سجلّات التشغيل الواحد المشتركة بين حذف
// المستخدم (deleteUser) وإعادة تعيين المنصة (POST /admin/reset).
// كانت خريطة inflightUserDeletes ثابتًا محليًا في admin.module.ts؛
// نُقلت هنا لأن خدمة إعادة التعيين (ResetService) يجب أن تراها هي
// الأخرى: إعادة التعيين ترفض 409 أثناء حذف مستخدم جارٍ، وحذف
// المستخدم يرفض 409 أثناء إعادة تعيين جارية. كائن واحد مشترك
// (resetFlight) بدل قيمة بدائية حتى يرى كل مستورِد التغيير.
export const inflightUserDeletes = new Map<
  string,
  { fullName: string; startedAt: number }
>();

/** إعادة تعيين جارية الآن؟ (409 RESET_IN_PROGRESS لأي إعادة ثانية
 *  أو حذف مستخدم أثناءها). */
export const resetFlight = { running: false, startedAt: 0 };

/** Phase6 Team C — cross-instance platform-destructive lock.
 *  resetFlight / inflightUserDeletes / demoSeedRunning above are
 *  per-process: on two replicas a reset on A and a user-delete (or
 *  second reset / demo seed) on B ran concurrently, and a reset
 *  replayed to B re-executed because resetResults is per-process.
 *  One pg session advisory lock (same mechanism as the scheduler
 *  leader lock; session-mode pooling or SCHEDULER_LOCK_DATABASE_URL
 *  caveat applies) now serialises reset + demo-seed + user-delete
 *  across replicas. Returns:
 *   - a release function when this process won the lock,
 *   - null when another process holds it (caller refuses 409),
 *   - undefined when no lock infra is available (unit-test fakes
 *     without createQueryRunner — historical in-process guards only).
 *  Lock-infra errors throw: destructive work fails closed rather
 *  than running unlocked because the lock check hiccuped. */
export const PLATFORM_DESTRUCTIVE_LOCK = 'dn-platform:destructive';

interface LockRunner {
  connect(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<Array<Record<string, unknown>>>;
  release(): Promise<void>;
}

export async function tryPlatformDestructiveLock(
  ds: unknown,
): Promise<(() => Promise<void>) | null | undefined> {
  const create = (ds as { createQueryRunner?: unknown })?.createQueryRunner;
  if (typeof create !== 'function') return undefined;
  // Method invocation on ds itself keeps the factory's `this` binding
  // (TypeORM's createQueryRunner reads this.options) while the cast
  // gives the runner a typed shape instead of Function.call's any.
  const runner = (
    ds as { createQueryRunner: () => LockRunner }
  ).createQueryRunner();
  let locked = false;
  try {
    await runner.connect();
    const rows = await runner.query(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [PLATFORM_DESTRUCTIVE_LOCK],
    );
    if (typeof rows?.[0]?.locked !== 'boolean') {
      throw new Error('malformed advisory-lock answer');
    }
    locked = rows[0].locked;
  } catch (e) {
    await runner.release().catch(() => undefined);
    throw e;
  }
  if (!locked) {
    await runner.release().catch(() => undefined);
    return null;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      const rows = await runner.query(
        'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
        [PLATFORM_DESTRUCTIVE_LOCK],
      );
      if (rows?.[0]?.unlocked !== true) throw new Error('unlock refused');
    } catch {
      // A session lock left on a pooled connection would block every
      // other replica until it dies — terminate the session instead
      // of returning it to the pool (scheduler-lock pattern).
      await runner
        .query('SELECT pg_terminate_backend(pg_backend_pid())')
        .catch(() => undefined);
    }
    await runner.release().catch(() => undefined);
  };
}
