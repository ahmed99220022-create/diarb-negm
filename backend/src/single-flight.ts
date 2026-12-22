import { trySessionAdvisoryLock } from './session-advisory-lock';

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

export async function tryPlatformDestructiveLock(
  ds: unknown,
): Promise<(() => Promise<void>) | null | undefined> {
  // PgBouncer transaction mode: the helper rides the dedicated
  // direct lock connection (or fails closed without one) — a
  // pooled session lock leaks onto the pooler server session.
  const handle = await trySessionAdvisoryLock(ds, PLATFORM_DESTRUCTIVE_LOCK);
  if (!handle) return undefined;
  if (!handle.locked) {
    await handle.release();
    return null;
  }
  return () => handle.release();
}
