// R35 (P1-4/P1-5/S-D7/D-19) — the daily subscription job. There was
// NO scheduler at all before this round (no @Cron, no ScheduleModule,
// no setInterval anywhere in backend/src): a vendor with standing
// 'owed' kept status='approved' forever and kept taking orders, and
// no 1-week reminder was ever sent. This service is the one job that
// hosts all of it, on a plain setInterval — deliberately NO new
// @nestjs/schedule dependency (one less install through the proxy,
// and the job must also be triggerable on demand for tests and for
// the owner panel button).
//
// What one run does, in order:
//   1. Expires graces whose graceUntil passed (S-D7) — back to
//      'active', so the standing reads 'owed' again.
//   2. Suspends past-due vendors whose grace expired (P1-4, spec:
//      due on the 1st, 1-week reminders, then temporary suspension —
//      see shouldSuspendVendorDaily in subscription-math.ts). R43:
//      the BOOT run never suspends (suspend: false in start()), and
//      a whole month unpaid suspends only once the reminder week
//      after that oldest month has elapsed — so arrears that predate
//      the job can never be suspended before any reminder went out.
//   3. Sends real due reminders (P1-5) — one Notification row per
//      vendor per day, via PeopleService.sendDueReminder.
//   4. Runs every registered daily task (D-19 hook): other modules
//      register their own daily work here — F-Booking registers the
//      24h unpaid-booking expiry — so there is exactly ONE daily
//      timer in the app instead of one per module.
//
// The job is idempotent (suspend + reminder both dedupe) and never
// throws to its caller: a failed step is collected in the report.
// It does NOT run automatically at import time — main.ts starts it
// after listen (boot run + Cairo-midnight ticks, R4-D422), and the
// owner can trigger it
// from POST /subscriptions/admin/run-daily-job.
import {
  Injectable,
  Inject,
  Optional,
  forwardRef,
  OnModuleDestroy,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import { DataSource } from 'typeorm';
import { arabicDiagnosticError } from '../http-exception-filter';
import { PeopleService } from './people.module';
import {
  shouldSuspendVendorDaily,
  shouldSuspendVendorRolling,
  oldestUnpaidMonth,
  DEFAULT_SUBSCRIPTION_GRACE_DAYS,
} from './subscription-math';
import { dayStr } from '../common';
import { addCalendarDays, msUntilNextCairoMidnight } from '../calendar';
import { leaderLockConfigured, withLeaderLock } from '../scale/leader-lock';
import { resolveSchedulerLockSlots } from '../scale/scale-config';
import { restoreWriteGateActive } from '../backup/restore-write-gate';
import { isLocalDevEnv } from '../prod-env';
import { parseOpsBool } from '../env-bool';
import { AsyncLocalStorage } from 'async_hooks';
import {
  bumpFencingToken,
  createFencingContext,
  dispatchExternalAlert,
  flushExternalAlerts,
  insertDedupedNotification,
  recordOpsOutcome,
  recordSchedulerTaskOutcome,
  recordSchedulerTaskSkip,
  remainingDrainBudgetMs,
  resolveDrainTimeoutMs,
  resolveHeartbeatMs,
  unlockedFencingContext,
  type FencingContext,
} from '../reliability';

/** Reliability8 P2-11: a task that swallowed per-item errors
 *  into its report is NOT a scheduler success. */
export function schedulerTaskResultFailed(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.errors) && r.errors.length > 0) return true;
  if (Array.isArray(r.failed) && r.failed.length > 0) return true;
  if (typeof r === 'object' && r.ok === false) return true;
  return false;
}

/** Reliability7 P1-1: tasks receive the fencing context and must
 *  assert/verify it at commit points; () => ... tasks remain valid. */
export type DailyTask = (ctx: FencingContext) => Promise<unknown>;
export type SchedulerTaskContext = FencingContext;
/** Final-security task classification. `exclusive` tasks contain
 *  check-then-act / notify-then-claim steps that are NOT safe under
 *  concurrent execution, so they must fail CLOSED when the
 *  distributed lock cannot be acquired or lock infra errors.
 *  `concurrent-safe` tasks claim each unit of work with one atomic
 *  conditional UPDATE/DELETE (documented at registration in
 *  main.ts), so on lock-infra failure they may run unlocked rather
 *  than stall. Default for any new task: exclusive (fail closed). */
export type SchedulerTaskOptions = {
  exclusive?: boolean;
  /** Gap-ops H — per-task timeout override (ms). Legitimately long
   *  tasks (nightly backup) register a larger limit here instead of
   *  raising the global default for every sweep. Invalid values
   *  fall back to the env/default limit, never to "no timeout". */
  timeoutMs?: number;
};
/** Gap-ops H — a hung task used to freeze the scheduler forever:
 *  the interval in-flight guard skipped every later tick, a hung
 *  daily task blocked the rest of the run (and `currentRun`, so
 *  every later caller shared the frozen run), the advisory lock
 *  stayed held, and nobody was told. Every scheduled task now runs
 *  under a timeout: on overrun the scheduler stops WAITING (JS
 *  cannot cancel the promise — the zombie may still settle later,
 *  which is logged and swallowed, never an unhandled rejection),
 *  logs + owner-notifies, releases the guard/lock, and the next
 *  tick / next task proceeds. Tasks are idempotent or atomic-claim
 *  by construction, so a zombie settling late cannot double-apply;
 *  the generous default keeps that window theoretical. Bounded
 *  parse mirrors parseSlowRequestMs (observability.ts): anything
 *  outside 100ms..12h (incl. 0 = "disable") is a typo and falls
 *  back to the 30-minute default. */
export const SCHEDULER_TASK_TIMEOUT_DEFAULT_MS = 30 * 60 * 1000;
export function parseSchedulerTaskTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '')
    return SCHEDULER_TASK_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 100 || n > 12 * 60 * 60 * 1000)
    return SCHEDULER_TASK_TIMEOUT_DEFAULT_MS;
  return Math.floor(n);
}
/** Per-task override wins over SCHEDULER_TASK_TIMEOUT_MS, which
 *  wins over the default. Read at run time so tests/ops tooling
 *  can set the env without re-importing the module. */
export function resolveSchedulerTaskTimeoutMs(perTaskMs?: number): number {
  if (perTaskMs !== undefined && Number.isFinite(perTaskMs) && perTaskMs > 0) {
    // Cap below setTimeout's 2^31-1 overflow (which wraps to ~1ms).
    return Math.min(Math.floor(perTaskMs), 24 * 60 * 60 * 1000);
  }
  return parseSchedulerTaskTimeoutMs(process.env.SCHEDULER_TASK_TIMEOUT_MS);
}
export class SchedulerTaskTimeoutError extends Error {
  constructor(
    public readonly taskName: string,
    public readonly timeoutMs: number,
  ) {
    super(`scheduler task "${taskName}" timed out after ${timeoutMs}ms`);
    this.name = 'SchedulerTaskTimeoutError';
  }
}
/** Race `fn` against its timeout. On overrun: log loudly, throw
 *  SchedulerTaskTimeoutError to the caller (which records/notifies
 *  through the existing failure paths), and keep a settle handler
 *  on the zombie so a late rejection is logged, never unhandled.
 *
 *  Adv3 P2-6: for EXCLUSIVE tasks the caller passes
 *  holdUntilSettled — the timeout is reported immediately via
 *  onTimeout, but this promise (and therefore the advisory lock
 *  and in-flight guard wrapped around it) is held until the
 *  zombie actually settles, so the next tick/replica can never
 *  run the same check-then-act task concurrently with its zombie.
 *  Concurrent-safe tasks keep the old release-on-timeout path. */
export async function runWithSchedulerTaskTimeout<T>(
  name: string,
  fn: () => Promise<T>,
  perTaskMs?: number,
  opts: {
    holdUntilSettled?: boolean;
    onTimeout?: (work: Promise<unknown>) => void;
  } = {},
): Promise<T> {
  const timeoutMs = resolveSchedulerTaskTimeoutMs(perTaskMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(fn);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SchedulerTaskTimeoutError(name, timeoutMs)),
          timeoutMs,
        );
        if (typeof timer?.unref === 'function') timer.unref();
      }),
    ]);
  } catch (e) {
    if (e instanceof SchedulerTaskTimeoutError) {
      console.error(
        `[scheduler-task ${name}] timeout after ${timeoutMs}ms — ${
          opts.holdUntilSettled
            ? 'exclusive task: lock/guard held until the zombie settles, next ticks skip'
            : 'scheduler stops waiting, next tick/task proceeds (zombie may still settle late)'
        }`,
      );
      opts.onTimeout?.(work);
      work.then(
        () =>
          console.error(
            `[scheduler-task ${name}] zombie settled OK after its timeout`,
          ),
        (late: unknown) =>
          console.error(
            `[scheduler-task ${name}] zombie failed after its timeout:`,
            redactLogString(
              late instanceof Error ? late.message : String(late),
            ),
          ),
      );
      if (opts.holdUntilSettled) {
        // Hold lock/guard until settle; the timeout error is then
        // thrown so the caller records it (onTimeout already
        // notified immediately, above).
        await work.catch(() => undefined);
      }
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export type DistributedLockResult<T> = {
  acquired: boolean;
  result?: T;
  reason?:
    | 'lock-held'
    | 'lock-error'
    | 'lock-unavailable'
    | 'unlocked-concurrent-safe'
    | 'unlocked-non-production';
};
/** SCHEDULER_ENABLED parsing, fail closed: only an explicit true-ish
 *  value (or unset, the documented single-instance default) starts
 *  timers. false/0/no/off (any case) = API-only replica. Any other
 *  non-empty value is a typo — do NOT start the scheduler on a
 *  replica the operator may have meant to be API-only. */
export function schedulerEnabledFromEnv(raw: string | undefined): boolean {
  const parsed = parseOpsBool(raw);
  if (parsed.state === 'unset') return true;
  // Invalid (typo) fails closed here; the production boot gate
  // refuses it outright (prod-env.ts) so it can never silently
  // kill the nightly backup behind a green /health (adv3 P1-1).
  return parsed.state === 'value' && parsed.value;
}
/** R4-D422 — حد التأخر الموثق للانتقالات اليومية: التشغيل
 *  المجدول عند منتصف ليل القاهرة التالي (+5 ثوانٍ حاجز عشان
 *  اليوم يكون قلب فعلًا)، ولو الإقلاع حصل بعد حد انتقال
 *  (تشغيلة الإقلاع suspend:false حفاظًا على R43) فتشغيلة
 *  تعويض واحدة بعد ساعة واحدة على الأكثر بالإيقاف مفعّلًا —
 *  لا إيقاف فوري عند الإقلاع، ولا انتظار ~24 ساعة. */
export const DAILY_MIDNIGHT_BUFFER_MS = 5000;
export const DAILY_BOOT_CATCHUP_MS = 60 * 60 * 1000;
/** تأخير التشغيل المجدول التالي من لحظة ما: منتصف ليل القاهرة
 *  التالي، أو حد التعويض بعد الإقلاع أيهما أقرب. */
export function nextDailyRunDelayMs(now: Date, bootCatchUp: boolean): number {
  const toMidnight = msUntilNextCairoMidnight(now) + DAILY_MIDNIGHT_BUFFER_MS;
  return bootCatchUp ? Math.min(toMidnight, DAILY_BOOT_CATCHUP_MS) : toMidnight;
}
export type DailyJobReport = {
  date: string;
  startedAt: string;
  finishedAt: string;
  /** R43 — false on the boot run: a deploy/restart must never
   *  mass-suspend the storefront. Suspension happens only on the
   *  scheduled midnight run and the manual owner trigger. */
  suspendEnabled: boolean;
  graceExpired: { vendorId: string; businessName: string }[];
  suspended: { vendorId: string; businessName: string; reason: string }[];
  /** R43 — vendors the run WOULD have suspended if suspension had
   *  been enabled (boot run): visible in the report, never acted on. */
  suspensionSkipped: {
    vendorId: string;
    businessName: string;
    reason: string;
  }[];
  /** R45 (follow-up 4) — vendors ALREADY payment-suspended when this
   *  run started (suspended by an earlier run, or by the due-sweep
   *  that rides the owner-load reads). `suspended` alone lists only
   *  what THIS run suspended, so a manual run after a sweep read
   *  «suspended: 0» while 2 vendors stood suspended — the response
   *  under-reported the true state. `suspendedTotal` is the true
   *  count of arrears-suspended vendors after the run. Owner-toggled
   *  vendors (manuallySuspended) are never in either list. */
  alreadySuspended: {
    vendorId: string;
    businessName: string;
    reason: string;
  }[];
  suspendedTotal: number;
  remindersSent: number;
  remindersSkipped: number;
  /** كشف العمولة الشهري (أحمد 2026-12-09): نتيجة تسوية أول الشهر
   *  (تُملأ في أول يوم من الشهر فقط) + سويب تذكيرات/تصعيد تأخير
   *  العمولة اليومي (الحالة ج من مصفوفة الدفع). */
  commissionSettlement?: {
    period: string;
    created: number;
    notified: number;
    skippedZero: number;
    skippedExisting: number;
    alreadySettled?: boolean;
    markerInitialized?: boolean;
  } | null;
  commissionReminders?: {
    date: string;
    reminded: number;
    escalated: number;
    skipped: number;
  } | null;
  /** تدفق التفعيل (2026-12-10): انتقالات تجربة/رسوم مستحقة اليوم. */
  activationTransitions?: number;
  /** Scale-storage: true when another instance held the distributed
   *  daily-job lock, so this instance skipped the run entirely. */
  skippedLocked?: boolean;
  /** Final-security: why a run was skipped without executing
   *  ('lock-held' | 'lock-error' | 'lock-unavailable'). */
  skippedReason?: string;
  tasks: Record<
    string,
    { ok: boolean; result?: unknown; error?: string; timedOut?: boolean }
  >;
  errors: string[];
};

@Injectable()
export class SubscriptionSchedulerService implements OnModuleDestroy {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private currentRun: Promise<DailyJobReport> | null = null;
  private tasks = new Map<
    string,
    { fn: DailyTask; timeoutMs?: number; exclusive: boolean }
  >();
  /** Adv3 P2-6: daily tasks that timed out but have not settled.
   *  The next daily run skips a task still in here instead of
   *  running its check-then-act concurrently with the zombie. */
  private zombieDailyTasks = new Map<string, Promise<unknown>>();
  /** G2 (fix-s4-n1) — short-cadence tasks: the 1-hour receipt
   *  escalation cannot ride the 24h daily timer (its owner
   *  notification would land up to ~24h late). Interval tasks run
   *  on their own timers, immediately at start() and then every
   *  intervalMs; each is idempotent by construction (the escalation
   *  sweep has its escalationNotifiedAt guard). */
  private intervalTasks = new Map<
    string,
    { fn: DailyTask; ms: number; exclusive: boolean; timeoutMs?: number }
  >();
  private intervalTimers = new Map<string, ReturnType<typeof setInterval>>();
  /** Audit-arch: per-task in-flight guard — a sweep slower than its
   *  interval must never overlap itself (duplicate notifications /
   *  double work); the tick is skipped and the next one retries. */
  private intervalRunning = new Set<string>();
  /** Adv4 P2-8: interval exclusive tasks that timed out and
   *  have not settled — escalated to the owner hourly while
   *  they hold their lock/guard, instead of one alert then
   *  silent death. */
  private intervalZombies = new Map<
    string,
    { since: number; lastEscalation: number }
  >();
  private started = false;
  private currentRunSuspend = true;
  /** Capacity P1-1: at boot every interval task + the daily job fired
   *  at once and each held one pooled connection for its advisory
   *  lock (11 holders > default pool max 10), starving user requests
   *  into 5s checkout 503s. Bound concurrent lock holders per process
   *  (FIFO queue; tasks still all run, just not all at once). Env
   *  SCHEDULER_MAX_CONCURRENT_LOCKS resolves via the shared
   *  resolveSchedulerLockSlots (scale-config.ts, which reserves the
   *  same bound in the pool budget): minimum/default 3, ceiling 4.
   *  The minimum is load-bearing, not a preference: the daily chain
   *  nests the outer `daily-job` holder around each exclusive daily
   *  task's own holder (kept until a timed-out zombie settles), so
   *  the old bound of 2 was fully consumed by outer+zombie and every
   *  following exclusive daily task queued for the 5-minute slot
   *  wait, then was skipped that day. 3 leaves the next task a slot
   *  while one zombie is outstanding; values 1/2 are raised to 3. */
  private lockSlotsInUse = 0;
  private lockSlotWaiters: Array<{
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private inFlight = new Set<Promise<unknown>>();
  private async acquireLockSlot(): Promise<() => void> {
    const cap = resolveSchedulerLockSlots(
      process.env.SCHEDULER_MAX_CONCURRENT_LOCKS,
    );
    // FIFO: never jump queued waiters (a raised env cap used to
    // let new callers starve the queue indefinitely).
    if (this.lockSlotsInUse >= cap || this.lockSlotWaiters.length > 0) {
      // C3: bounded wait — a zombie holding slots must not queue
      // every later task forever; timeout skips this tick.
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            this.lockSlotWaiters = this.lockSlotWaiters.filter(
              (w) => w !== waiter,
            );
            reject(new Error('scheduler lock-slot wait timed out'));
          }, 5 * 60_000),
        };
        waiter.timer.unref?.();
        this.lockSlotWaiters.push(waiter);
      });
    } else {
      this.lockSlotsInUse++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.lockSlotsInUse--;
      // Wake as many waiters as the (possibly raised) cap allows.
      const rawCap = Number(process.env.SCHEDULER_MAX_CONCURRENT_LOCKS);
      const capNow =
        Number.isFinite(rawCap) && rawCap >= 1
          ? Math.min(4, Math.floor(rawCap))
          : 2;
      while (this.lockSlotsInUse < capNow && this.lockSlotWaiters.length > 0) {
        const next = this.lockSlotWaiters.shift()!;
        clearTimeout(next.timer);
        this.lockSlotsInUse++;
        next.resolve();
      }
    };
  }
  private lastRun: DailyJobReport | null = null;

  // The scheduler lives in its own file but PeopleService lives in
  // people.module.ts, which imports this file — a plain constructor
  // injection would read an undefined (circular) PeopleService at
  // module-eval time, so the reference is resolved lazily.
  constructor(
    @Inject(forwardRef(() => PeopleService)) private people: PeopleService,
    // Scale-storage: optional so unit tests constructing the service
    // with only a fake PeopleService keep working (no DS = no lock,
    // the historical single-instance behaviour).
    @Optional() @Inject(DataSource) private ds?: DataSource,
  ) {}

  /** Final gate (monitoring): scheduler failures used to exist only
   *  as console.error lines in short-lived Railway logs — the owner
   *  learned nothing until vendors complained. Mirror the backup
   *  service: one deduped in-app notification per owner per dedupe
   *  key. Best-effort: a notify failure is logged, never thrown into
   *  the job. No error text/PII in the notification body. */
  private async notifyOwnersFailure(
    dedupeKey: string,
    bodyAr: string,
  ): Promise<void> {
    recordOpsOutcome('scheduler', false);
    // Reliability7 P1-2: DB-independent external alert FIRST (OFF
    // by default) — when the DB itself is down the bell insert
    // below cannot land, and this channel does not depend on it.
    void dispatchExternalAlert({
      type: 'scheduler_failure',
      dedupeKey,
      reasonCode: 'scheduler-task-failed',
    });
    if (!this.ds) return;
    try {
      const owners = await this.ds.query<Array<{ id: string }>>(
        `SELECT id FROM users WHERE role = 'admin' AND status = 'active'`,
      );
      for (const o of owners) {
        // P2-10: atomic dedupe via unique index (weekly window).
        await insertDedupedNotification(
          (sql, params) =>
            this.ds!.query(sql, params).then((rows) => ({
              rows: rows as Array<Record<string, unknown>>,
            })),
          {
            userId: o.id,
            type: 'scheduler_failure',
            titleAr: 'مهمة مجدولة فشلت — محتاجة متابعة',
            bodyAr,
            dedupeKey,
          },
        );
      }
    } catch (e) {
      console.error(
        '[scheduler] owner failure-notify failed:',
        redactLogString((e as Error).message),
      );
    }
  }

  /** Distributed single-runner lock (session-level pg advisory lock
   *  held on one pooled connection for the run's duration; requires
   *  SESSION-mode pooling — a transaction-mode pooler would hand the
   *  lock to another client between statements).
   *
   *  Final-security — FAIL CLOSED for exclusive tasks (the default):
   *  lock held by another instance, lock query/connect error, a
   *  malformed lock answer, no DataSource outside local dev/test, or
   *  SCHEDULER_LOCK=off there all mean the task does NOT run
   *  this tick; the next tick retries. The previous fail-open
   *  behaviour let N replicas suspend/remind/notify concurrently
   *  exactly when lock infra was unhealthy. Concurrent-safe tasks
   *  (atomic per-row claims, see main.ts registrations) may run
   *  unlocked on lock-infra failure — never on a held lock, so load
   *  still collapses to one runner in the normal case.
   *  SCHEDULER_LOCK=off / missing DataSource are honoured only in
   *  explicit local dev/test (prod-env.ts isLocalDevEnv: NODE_ENV
   *  development/test or LOCAL_DEV=true, never production-like).
   *  D2: this used to key off raw NODE_ENV === 'production', so a
   *  Railway deploy that forgot NODE_ENV — or a bare NODE_ENV-unset
   *  boot — ran exclusive tasks UNLOCKED on every replica and
   *  honoured SCHEDULER_LOCK=off there. Production-like (Railway
   *  markers included) and bare boots now fail closed, matching
   *  every other gate in prod-env.ts. */
  /** Nesting depth of withDistributedLock in the current async
   *  context. A lock taken INSIDE another locked run (daily tasks
   *  run inside the daily-job lock) must not consume a second
   *  concurrency slot: with the default cap of 2, one hung
   *  exclusive daily task (zombie holding its slot until it
   *  settles, i.e. possibly forever) plus the daily-job slot
   *  deadlocked every following daily task on acquireLockSlot.
   *  Nested runs are sequential inside their parent, so the slot
   *  bound on independent lock holders is unchanged; the zombie
   *  still holds its advisory lock, which is the exclusivity
   *  mechanism. */
  private lockNesting = new AsyncLocalStorage<number>();
  async withDistributedLock<T>(
    name: string,
    fn: (ctx: FencingContext) => Promise<T>,
    opts: SchedulerTaskOptions = {},
  ): Promise<DistributedLockResult<T>> {
    const depth = this.lockNesting.getStore() ?? 0;
    if (depth > 0) {
      return this.lockNesting.run(depth + 1, () =>
        this.withDistributedLockInner(name, fn, opts),
      );
    }
    const releaseSlot = await this.acquireLockSlot();
    try {
      return await this.lockNesting.run(1, () =>
        this.withDistributedLockInner(name, fn, opts),
      );
    } finally {
      releaseSlot();
    }
  }

  private async withDistributedLockInner<T>(
    name: string,
    fn: (ctx: FencingContext) => Promise<T>,
    opts: SchedulerTaskOptions = {},
  ): Promise<DistributedLockResult<T>> {
    const exclusive = opts.exclusive !== false;
    // D2: fail closed unless explicit local dev/test (see above) —
    // never raw NODE_ENV, which misses Railway-marker and bare boots.
    const lockRequired = !isLocalDevEnv();
    const lockOff =
      (process.env.SCHEDULER_LOCK ?? '').trim().toLowerCase() === 'off';
    if (lockOff && lockRequired) {
      console.error(
        `[scheduler-lock ${name}] SCHEDULER_LOCK=off ignored outside local dev/test`,
      );
    }
    // Global-scale: PgBouncer transaction pooling makes the pooled
    // session lock below unsafe; when a dedicated direct lock
    // connection is configured, leader election rides it instead
    // (same fail-closed rules). Unset = pooled lock, as before.
    if (leaderLockConfigured() && !(lockOff && !lockRequired)) {
      const r = await withLeaderLock(name, fn);
      if (r.acquired) return { acquired: true, result: r.result };
      if (r.reason === 'lock-held')
        return { acquired: false, reason: 'lock-held' };
      if (exclusive) return { acquired: false, reason: 'lock-error' };
      console.error(
        `[scheduler-lock ${name}] concurrent-safe task running unlocked`,
      );
      return {
        acquired: true,
        reason: 'unlocked-concurrent-safe',
        result: await fn(unlockedFencingContext()),
      };
    }
    if (!this.ds || (lockOff && !lockRequired)) {
      if (exclusive && lockRequired) {
        console.error(
          `[scheduler-lock ${name}] no lock available outside local dev/test — exclusive task skipped (fail closed)`,
        );
        return { acquired: false, reason: 'lock-unavailable' };
      }
      return {
        acquired: true,
        reason: 'unlocked-non-production',
        result: await fn(unlockedFencingContext()),
      };
    }
    const runner = this.ds.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const rows = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [`dn-sched:${name}`],
      )) as Array<{ locked?: unknown }>;
      if (typeof rows?.[0]?.locked !== 'boolean') {
        throw new Error('malformed advisory-lock answer');
      }
      locked = rows[0].locked;
    } catch (e) {
      console.error(
        `[scheduler-lock ${name}] lock check failed:`,
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      await runner.release().catch(() => undefined);
      if (exclusive) return { acquired: false, reason: 'lock-error' };
      console.error(
        `[scheduler-lock ${name}] concurrent-safe task running unlocked`,
      );
      return {
        acquired: true,
        reason: 'unlocked-concurrent-safe',
        result: await fn(unlockedFencingContext()),
      };
    }
    if (!locked) {
      await runner.release().catch(() => undefined);
      return { acquired: false, reason: 'lock-held' };
    }
    // Reliability7 P1-1: DEFAULT pooled path gets heartbeat +
    // fencing token like the dedicated leader lock; holder learns
    // via ctx at commit points instead of silently double-running.
    const query = (sql: string, params?: unknown[]) =>
      runner.query(sql, params).then((rows) => ({
        rows: rows as Array<Record<string, unknown>>,
      }));
    let fencingToken: number | null;
    try {
      fencingToken = await bumpFencingToken(query, name);
    } catch {
      // Fencing infra unhealthy (table present): fail closed for
      // exclusive tasks instead of running unfenced; release the
      // advisory lock + pooled session first (this path previously
      // had no unlock guard around the bump at all).
      await runner
        .query('SELECT pg_advisory_unlock(hashtext($1))', [`dn-sched:${name}`])
        .catch(() => undefined);
      await runner.release().catch(() => undefined);
      if (exclusive) return { acquired: false, reason: 'lock-error' };
      console.error(
        `[scheduler-lock ${name}] concurrent-safe task running unlocked`,
      );
      return {
        acquired: true,
        reason: 'unlocked-concurrent-safe',
        result: await fn(unlockedFencingContext()),
      };
    }
    const ctx = createFencingContext({
      name,
      fencingToken,
      query,
      heartbeatMs: resolveHeartbeatMs(process.env.SCHEDULER_LOCK_HEARTBEAT_MS),
      onLost: () => {
        void dispatchExternalAlert({
          type: 'scheduler_lock_lost',
          dedupeKey: `lock-lost-${name}-${new Date().toISOString().slice(0, 13)}`,
          reasonCode: 'heartbeat-lost',
        });
      },
    });
    try {
      const result = await fn(ctx);
      ctx.assertCurrent();
      return { acquired: true, result };
    } finally {
      ctx.stop();
      let unlocked = false;
      try {
        const rows = (await runner.query(
          'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
          [`dn-sched:${name}`],
        )) as Array<{ unlocked?: unknown }>;
        unlocked = rows?.[0]?.unlocked === true;
      } catch {
        unlocked = false;
      }
      if (!unlocked) {
        // A session lock left on a pooled connection would block
        // every other instance until that connection dies. Destroy
        // the session instead of returning it to the pool.
        console.error(
          `[scheduler-lock ${name}] unlock failed — terminating lock session`,
        );
        await runner
          .query('SELECT pg_terminate_backend(pg_backend_pid())')
          .catch(() => undefined);
      }
      await runner.release().catch(() => undefined);
    }
  }

  // سجّل مهمة يومية أخرى في المؤقّت الوحيد للتطبيق (بدل مؤقّت لكل وحدة).
  /** D-19 hook: another module registers its daily work (e.g. the
   *  24h unpaid-booking expiry) so it rides this job's timer. */
  registerDailyTask(
    name: string,
    fn: DailyTask,
    opts: SchedulerTaskOptions = {},
  ) {
    if (!name?.trim() || typeof fn !== 'function')
      throw new Error('registerDailyTask: name and fn are required');
    if (this.tasks.has(name)) {
      // Coverage1 P2-19: duplicate registration used to silently
      // replace the earlier task. Keep the first, log loudly.
      console.error(
        `[scheduler] duplicate daily task "${name}" ignored — first registration kept`,
      );
      return;
    }
    this.tasks.set(name, {
      fn,
      timeoutMs: opts.timeoutMs,
      exclusive: opts.exclusive !== false,
    });
  }
  // ألغِ تسجيل مهمة يومية.
  unregisterDailyTask(name: string) {
    this.tasks.delete(name);
  }
  /** G2 (fix-s4-n1) — short-cadence hook: a task that must run well
   *  inside the day (the 1-hour receipt escalation runs every 15
   *  minutes). `start()` runs it immediately and then on its own
   *  timer; a failure is logged, never fatal, and never stops the
   *  other timers. */
  registerIntervalTask(
    name: string,
    fn: DailyTask,
    intervalMs: number,
    opts: SchedulerTaskOptions = {},
  ) {
    if (!name?.trim() || typeof fn !== 'function')
      throw new Error('registerIntervalTask: name and fn are required');
    if (
      !Number.isFinite(intervalMs) ||
      intervalMs < 10 ||
      intervalMs > 7 * 24 * 60 * 60 * 1000
    )
      throw new Error(
        `registerIntervalTask "${name}": intervalMs must be 10..604800000, got ${intervalMs}`,
      );
    if (this.intervalTasks.has(name)) {
      console.error(
        `[scheduler] duplicate interval task "${name}" ignored — first registration kept`,
      );
      return;
    }
    const exclusive = opts.exclusive !== false;
    this.intervalTasks.set(name, {
      fn,
      ms: intervalMs,
      exclusive,
      timeoutMs: opts.timeoutMs,
    });
    // Audit-arch: registering after start() used to be a silent
    // no-op (timers were only created inside start()). Start it now.
    if (this.started && !this.intervalTimers.has(name)) {
      this.startIntervalTask(name, fn, intervalMs, exclusive, opts.timeoutMs);
    }
  }
  private startIntervalTask(
    name: string,
    fn: DailyTask,
    ms: number,
    exclusive = true,
    timeoutMs?: number,
  ) {
    const runOnce = () => {
      // C4/R4: scheduler writes freeze during restore/wipe (backup
      // tasks exempt — they are the safety net itself).
      if (restoreWriteGateActive() && !name.includes('backup')) return;
      if (this.intervalRunning.has(name)) {
        console.error(
          `[interval-task ${name}] previous run still in flight — tick skipped`,
        );
        // Adv4 P2-8: a never-settling exclusive zombie holds
        // its lock forever; escalate hourly (deduped per hour
        // bucket) so it is never silently dead after one alert.
        const zombie = this.intervalZombies.get(name);
        if (zombie && Date.now() - zombie.lastEscalation >= 3600_000) {
          zombie.lastEscalation = Date.now();
          const hours = Math.max(
            1,
            Math.round((Date.now() - zombie.since) / 3600_000),
          );
          void this.notifyOwnersFailure(
            `interval-${name}-zombie-${new Date().toISOString().slice(0, 13)}`,
            `مهمة دورية معلّقة من ${hours} ساعة ولسه ما خلصتش — قفلها محجوز ومش هتشتغل تاني لحد ما تخلص أو الخادم يتعاد تشغيله. راجع سجلات الخادم.`,
          );
        }
        return;
      }
      this.intervalRunning.add(name);
      // Gap-ops H: timeout INSIDE the lock callback, so an overrun
      // releases the advisory lock and the in-flight guard instead
      // of freezing every later tick behind a hung task.
      const taskPromise = this.withDistributedLock(
        name,
        (ctx) =>
          runWithSchedulerTaskTimeout(name, () => fn(ctx), timeoutMs, {
            holdUntilSettled: exclusive,
            onTimeout: () => {
              if (exclusive) {
                this.intervalZombies.set(name, {
                  since: Date.now(),
                  lastEscalation: Date.now(),
                });
              }
              void this.notifyOwnersFailure(
                `interval-${name}-${dayStr(new Date())}`,
                'مهمة دورية علّقت وعدّت حد الوقت المسموح — القفل محجوز لحد ما تخلص فعليًا عشان ما تشتغلش مرتين، راجع سجلات الخادم.',
              );
            },
          }),
        { exclusive },
      )
        .then(({ acquired, reason, result }) => {
          if (acquired)
            recordSchedulerTaskOutcome(
              name,
              !schedulerTaskResultFailed(result),
            );
          if (!acquired) {
            recordSchedulerTaskSkip();
            console.error(
              `[interval-task ${name}] tick skipped (${reason ?? 'lock-held'}) — exclusive task fails closed`,
            );
          }
        })
        .catch((e: unknown) => {
          recordSchedulerTaskOutcome(name, false);
          const timedOut = e instanceof SchedulerTaskTimeoutError;
          console.error(
            `[interval-task ${name}] run ${timedOut ? 'timed out' : 'failed'}:`,
            redactLogString(e instanceof Error ? e.message : String(e)),
          );
          void this.notifyOwnersFailure(
            `interval-${name}-${dayStr(new Date())}`,
            timedOut
              ? 'مهمة دورية علّقت وعدّت حد الوقت المسموح — المجدول كمّل التيك اللي بعده، بس راجع سجلات الخادم.'
              : 'مهمة دورية فشلت أثناء التشغيل — راجع سجلات الخادم أو شغّل المهمة اليومية يدويًا من لوحتك.',
          );
        })
        .finally(() => {
          this.intervalRunning.delete(name);
          this.intervalZombies.delete(name);
          this.inFlight.delete(taskPromise);
        });
      this.inFlight.add(taskPromise);
    };
    runOnce();
    const t = setInterval(runOnce, ms);
    t.unref?.();
    this.intervalTimers.set(name, t);
  }
  unregisterIntervalTask(name: string) {
    this.intervalTasks.delete(name);
    const t = this.intervalTimers.get(name);
    if (t) clearInterval(t);
    this.intervalTimers.delete(name);
  }
  // تقرير آخر تشغيل للمهمة اليومية (أو null إن لم تعمل بعد).
  getLastRun(): DailyJobReport | null {
    return this.lastRun;
  }

  /** Start the daily timer + one immediate run. Safe to call twice.
   *  Never throws (a failed boot run is logged, not fatal).
   *  R43 — the boot run NEVER suspends (suspend: false): a deploy or
   *  restart must not mass-suspend the storefront. It still expires
   *  graces, sends due reminders and runs the registered daily tasks,
   *  so the first suspension can only happen on a scheduled run
   *  (Cairo midnight, or the bounded 1h post-boot catch-up tick)
   *  (or the manual owner trigger), after the vendor has been
   *  reminded. */
  // ابدأ المهمة اليومية: تشغيل عند الإقلاع (بلا إيقاف) ثم عند منتصف ليل القاهرة.
  start() {
    if (this.timer) return;
    this.started = true;
    this.runDailyJob(new Date(), { suspend: false }).catch((e: unknown) => {
      console.error(
        '[daily-job] boot run failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
    });
    // R4-D422: لا boot+24h بعد دلوقتي — سلسلة setTimeout يعاد
    // حسابها كل مرة لمنتصف ليل القاهرة التالي (صح عبر DST:
    // يوم 23/25 ساعة)، مع تشغيلة تعويض واحدة بعد الإقلاع بساعة
    // على الأكثر (suspend مفعّل) لو منتصف الليل أبعد من كده.
    this.scheduleNextDaily(true);
    // G2 — interval tasks: one immediate run at boot, then their own
    // cadence. A failed run is logged, never fatal, and never stops
    // the timer (the next tick retries).
    for (const [name, { fn, ms, exclusive, timeoutMs }] of this.intervalTasks) {
      if (this.intervalTimers.has(name)) continue;
      this.startIntervalTask(name, fn, ms, exclusive, timeoutMs);
    }
  }
  private scheduleNextDaily(bootCatchUp: boolean) {
    const delay = nextDailyRunDelayMs(new Date(), bootCatchUp);
    this.timer = setTimeout(() => {
      this.timer = null;
      // أعد الجدولة قبل التشغيل عشان فشل/بطء تشغيلة ما يزحزحش
      // منتصف الليل اللي بعده ولا يوقف السلسلة.
      this.scheduleNextDaily(false);
      this.runDailyJob().catch((e: unknown) => {
        console.error(
          '[daily-job] run failed:',
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      });
    }, delay);
    // Don't keep the process alive for the timer alone in tests.
    this.timer?.unref?.();
  }
  // أوقف المؤقّت اليومي (للاختبارات والإغلاق النظيف).
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.started = false;
    for (const t of this.intervalTimers.values()) clearInterval(t);
    this.intervalTimers.clear();
    // C3: queued lock waiters are rejected, never left hanging.
    for (const w of this.lockSlotWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('scheduler stopping'));
    }
  }
  /** C3 + reliability7 P1-6: bounded drain proportional to the
   *  platform shutdown grace (SHUTDOWN_DRAIN_TIMEOUT_MS, default
   *  25s, not a flat 10s); still-pending work is logged + alerted. */
  async drain(timeoutMs: number = resolveDrainTimeoutMs()): Promise<void> {
    const pending = [
      ...this.inFlight,
      ...(this.currentRun ? [this.currentRun] : []),
    ];
    if (!pending.length) return;
    let settled = false;
    await Promise.race([
      Promise.allSettled(pending).then(() => {
        settled = true;
      }),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
    if (!settled) {
      console.error(
        `[scheduler] drain deadline ${timeoutMs}ms reached with ${pending.length} task(s) still in flight — shutdown proceeds, tasks may be cut`,
      );
      // Chaos proof 2026-12-21: fire-and-forget here loses the
      // alert — shutdown proceeds to process exit before the
      // webhook lands (loopback sink received nothing). Await it
      // with a short bounded timeout; dispatch never throws.
      await dispatchExternalAlert(
        {
          type: 'scheduler_drain_timeout',
          dedupeKey: `drain-timeout-${new Date().toISOString().slice(0, 13)}`,
          reasonCode: 'shutdown-drain-deadline',
        },
        { timeoutMs: 2000 },
      );
    }
  }
  /** Graceful shutdown (enableShutdownHooks in main.ts): timers stop
   *  with the module instead of firing into a closing DataSource. */
  async onModuleDestroy() {
    this.stop();
    // P2-3: scheduler drain + external-alert flush share ONE
    // budget instead of each taking a full one sequentially.
    const budget = remainingDrainBudgetMs();
    const startedAt = Date.now();
    await this.drain(Math.floor(budget * 0.8));
    const remaining = Math.max(0, budget - (Date.now() - startedAt));
    if (remaining > 0) await flushExternalAlerts(remaining);
  }

  /** One full daily run. Concurrent callers share the in-flight run.
   *  `opts.suspend` (default true) gates the suspension step only:
   *  the boot run passes false. The manual owner trigger
   *  (POST /subscriptions/admin/run-daily-job) and the midnight timer use
   *  the default, so a deliberate run still suspends per the rule. */
  async runDailyJob(
    now = new Date(),
    opts: { suspend?: boolean } = {},
  ): Promise<DailyJobReport> {
    const suspendEnabled = opts.suspend !== false;
    if (restoreWriteGateActive() && !this.currentRun) {
      const at = new Date().toISOString();
      return {
        date: dayStr(now) ?? at.slice(0, 10),
        startedAt: at,
        finishedAt: at,
        suspendEnabled,
        graceExpired: [],
        suspended: [],
        suspensionSkipped: [],
        alreadySuspended: [],
        suspendedTotal: 0,
        remindersSent: 0,
        remindersSkipped: 0,
        tasks: {},
        skippedLocked: true,
        skippedReason: 'write-gate-active',
        errors: ['skipped: write gate active (restore/wipe)'],
      };
    }
    if (this.currentRun) {
      // Audit-arch: a suspend-enabled caller (manual owner trigger /
      // midnight) must not silently share the boot run's
      // suspend:false report — it waits, then runs for real.
      if (suspendEnabled && !this.currentRunSuspend) {
        await this.currentRun.catch(() => undefined);
        return this.runDailyJob(now, opts);
      }
      return this.currentRun;
    }
    const startedAt = new Date().toISOString();
    const today = dayStr(now)!;
    // Coverage1 P2-19: derive from the Cairo day string, not the
    // server-local calendar (they diverge around midnight/DST).
    const dayOfMonth = Number(today.slice(8, 10));
    const dueSoonUntil = addCalendarDays(today, 7); // R4-D426: أيام تقويمية لا 7×86400000 عبر DST
    const report: DailyJobReport = {
      date: today,
      startedAt,
      finishedAt: startedAt,
      suspendEnabled,
      graceExpired: [],
      suspended: [],
      suspensionSkipped: [],
      alreadySuspended: [],
      suspendedTotal: 0,
      remindersSent: 0,
      remindersSkipped: 0,
      tasks: {},
      errors: [],
    };
    const run = (async (): Promise<DailyJobReport> => {
      const { acquired, result, reason } = await this.withDistributedLock(
        'daily-job',
        (ctx) =>
          this.executeDailyJob(
            report,
            today,
            dayOfMonth,
            dueSoonUntil,
            suspendEnabled,
            ctx,
          ),
        { exclusive: true },
      );
      if (!acquired || !result) {
        recordSchedulerTaskSkip();
        report.skippedLocked = true;
        report.skippedReason = reason ?? 'lock-held';
        report.finishedAt = new Date().toISOString();
        console.error(
          `[daily-job] run skipped (${report.skippedReason}) — exclusive job fails closed`,
        );
        return report;
      }
      return result;
    })();
    this.currentRun = run;
    this.currentRunSuspend = suspendEnabled;
    try {
      return await run;
    } finally {
      if (this.currentRun === run) this.currentRun = null;
    }
  }

  private async executeDailyJob(
    report: DailyJobReport,
    today: string,
    dayOfMonth: number,
    dueSoonUntil: string,
    suspendEnabled: boolean,
    ctx: FencingContext = unlockedFencingContext(),
  ): Promise<DailyJobReport> {
    try {
      // Owner-configurable grace period (2026-12-08): read once per
      // run so a mid-run panel edit cannot suspend half the vendors
      // under one rule and the rest under another. A failed read
      // degrades to the 7-day default — the job never dies over a
      // settings read.
      let graceDays = DEFAULT_SUBSCRIPTION_GRACE_DAYS;
      try {
        graceDays = await runWithSchedulerTaskTimeout('daily-grace-days', () =>
          this.people.subscriptionGraceDays(),
        );
      } catch {
        graceDays = DEFAULT_SUBSCRIPTION_GRACE_DAYS;
      }
      const snapshot = await runWithSchedulerTaskTimeout('daily-snapshot', () =>
        this.people.schedulerSnapshot(),
      );
      const suspendedNow = new Set<string>();
      // R45 (follow-up 4) — vendors already payment-suspended when
      // the run started: the snapshot is taken before the loop, so
      // this set is exactly "suspended before this run did anything".
      for (const { vendor, summary } of snapshot) {
        // R65 — a commission-only vendor is never an arrears
        // suspension (no subscription dues exist for him).
        if (
          vendor.status === 'suspended' &&
          !vendor.manuallySuspended &&
          vendor.revenueModel !== 'commission'
        ) {
          report.alreadySuspended.push({
            vendorId: vendor.id,
            businessName: vendor.nameAr,
            reason: `owed ${Number(summary?.owedMonths ?? 0)} month(s), ${Number(summary?.owedAmount ?? 0)} EGP`,
          });
        }
      }
      for (const { vendor, summary, subscription } of snapshot) {
        try {
          if (!subscription) continue;
          if (vendor.status === 'pending' || vendor.status === 'rejected')
            continue;
          // R65 — commission-only vendors are skipped entirely: no
          // subscription dues, reminders or suspension exist for them.
          // (متأخرات تاريخية قبل التبديل لعمولة-فقط تفضل في
          // الملخص للتحصيل، بلا إيقاف اشتراك على نموذج عمولة.)
          if (vendor.revenueModel === 'commission') continue;
          // فترة تجربة سارية: النشاط شغال بصلاحيات كاملة وبلا
          // رسوم على أيامها — لا إيقاف ولا تذكير اشتراك أثناءها
          // (إصلاح فلوس 2026-12-11؛ كان بيتحسب شهرها دينًا
          // ويتوقف النشاط بعد يوم السماح).
          if (
            vendor.activationState === 'trial' &&
            !!vendor.trialEndsAt &&
            String(vendor.trialEndsAt).slice(0, 10) >= today
          )
            continue;
          // إصلاح اشتراكات إضافية P1-5: لسه ما اكتملش تفعيله
          // (موافقة/دفع) أو واقف على شروط — لا استحقاق يتراكم
          // عليه ولا إيقاف قبل ما يبدأ أصلًا.
          if (
            vendor.activationState === 'pending_agreement' ||
            vendor.activationState === 'pending_payment' ||
            vendor.activationState === 'paused_terms'
          )
            continue;
          // A business the owner switched OFF himself is never
          // touched by the payment job (same rule as markCashPaid).
          if (vendor.status === 'suspended' && vendor.manuallySuspended)
            continue;
          const owedMonths = Number(summary?.owedMonths ?? 0);
          // (1) Expire graces whose time is up.
          let graceActive =
            subscription.status === 'grace' &&
            !!subscription.graceUntil &&
            String(subscription.graceUntil) >= today;
          if (subscription.status === 'grace' && !graceActive) {
            // Gap-ops H: per-vendor steps are single DB ops — cap
            // each at min(global limit, 5m) so one hung vendor
            // cannot stall the whole run for the full task limit.
            ctx.assertCurrent(); // fencing commit point (P1-1)
            const expired = await runWithSchedulerTaskTimeout(
              `daily-expire-grace:${vendor.id}`,
              () => this.people.expireGrace(subscription.id, today),
              Math.min(resolveSchedulerTaskTimeoutMs(), 5 * 60 * 1000),
            );
            if (expired) {
              graceActive = false;
              report.graceExpired.push({
                vendorId: vendor.id,
                businessName: vendor.nameAr,
              });
            }
          }
          // (2) Suspend past-due vendors whose grace expired.
          // R43 — the spec-aligned predicate: the bare "a whole
          // month unpaid suspends any day" rule assumes the
          // reminder week already happened, which is false for
          // arrears that predate the job (live 2026-12-03). The
          // oldest unpaid month and the last payment day come from
          // the same summary the snapshot already carries.
          const firstMonth = summary?.startsAt?.slice(0, 7) ?? null;
          const paidMonths = summary?.paidMonths ?? [];
          // أقدم شهر مستحق فعلًا (مبلغه > 0) — شهور التجربة/
          // العمولة-فقط صفرية لا تبدأ ساعة الإيقاف.
          const oldest =
            summary?.oldestOwedMonth ??
            oldestUnpaidMonth(firstMonth, paidMonths, today.slice(0, 7));
          const lastPaidDay = summary?.lastPaidAt
            ? dayStr(new Date(summary.lastPaidAt))
            : null;
          // النموذج المتدحرج (أحمد 2026-12-09): التاجر الذي له شهر
          // مفعّل (paidUntil) يُقاس إيقافه بنهاية ذلك الشهر + فترة
          // السماح — فلا يُوقف أبدًا وشهره المدفوع لسه مخلصش، حتى
          // لو قال التقويم «عليه الشهر الحالي». بلا paidUntil (لم
          // يدفع أي اشتراك بعد) تبقى القاعدة التقويمية كما كانت.
          const paidUntil = summary?.subscriptionPaidUntil ?? null;
          const pastDue = paidUntil
            ? shouldSuspendVendorRolling({
                paidUntil,
                today,
                graceActive,
                lastPaidDay,
                graceDays,
                owedAmount: Number(summary?.owedAmount ?? 0),
              })
            : shouldSuspendVendorDaily({
                owedMonths,
                dayOfMonth,
                graceActive,
                oldestUnpaidMonth: oldest,
                today,
                lastPaidDay,
                graceDays,
                owedAmount: Number(summary?.owedAmount ?? 0),
                startsAt: summary?.startsAt ?? null,
              });
          if (
            vendor.status === 'approved' &&
            !vendor.manuallySuspended &&
            pastDue
          ) {
            const reason = `owed ${owedMonths} month(s), ${Number(summary?.owedAmount ?? 0)} EGP`;
            if (!suspendEnabled) {
              // Boot run: record what would have happened, do not act.
              report.suspensionSkipped.push({
                vendorId: vendor.id,
                businessName: vendor.nameAr,
                reason,
              });
            } else {
              // Gap ops F+H: snapshot decision re-verified against
              // fresh dues inside the sub-pay lock (paid during the
              // run => skipped), wrapped in the per-vendor timeout.
              await ctx.verifyCurrent(); // fencing commit point (P1-1)
              const out = await runWithSchedulerTaskTimeout(
                `daily-suspend:${vendor.id}`,
                () =>
                  this.people.suspendVendorInternal(vendor.id, reason, null, {
                    recheck: { mode: 'daily', today, graceDays },
                  }),
                Math.min(resolveSchedulerTaskTimeoutMs(), 5 * 60 * 1000),
              );
              if (!(out && 'skipped' in out && out.skipped)) {
                suspendedNow.add(vendor.id);
                report.suspended.push({
                  vendorId: vendor.id,
                  businessName: vendor.nameAr,
                  reason,
                });
              }
            }
          }
          // (3) Remind vendors who owe or whose period ends within
          // 7 days — unless they were just suspended above (they
          // already got the suspension notice).
          if (!suspendedNow.has(vendor.id) && vendor.status !== 'suspended') {
            const endsAt = summary?.endsAt ?? null;
            const dueSoon = !!endsAt && endsAt <= dueSoonUntil;
            if (owedMonths > 0 || dueSoon) {
              ctx.assertCurrent(); // fencing commit point (P1-1)
              const r = await runWithSchedulerTaskTimeout(
                `daily-reminder:${vendor.id}`,
                () => this.people.sendDueReminder(vendor.id),
                Math.min(resolveSchedulerTaskTimeoutMs(), 5 * 60 * 1000),
              );
              if (r.sent) report.remindersSent++;
              else report.remindersSkipped++;
            }
          }
        } catch (e: unknown) {
          console.error(
            `[daily-job] vendor ${vendor.id} failed:`,
            redactLogString(e instanceof Error ? e.message : String(e)),
          );
          report.errors.push(arabicDiagnosticError(`نشاط ${vendor.id}`));
        }
      }
    } catch (e: unknown) {
      console.error(
        '[daily-job] snapshot failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      report.errors.push(arabicDiagnosticError('لقطة الاشتراكات'));
    }
    // كشف العمولة الشهري (أحمد 2026-12-09): في أول يوم من الشهر
    // تُسوَّى عمولة الشهر المنتهي (كشف + إشعار لكل تاجر عليه
    // عمولة > 0 — والصفر سكوت). وسويب تذكيرات/تصعيد تأخير العمولة
    // (الحالة ج) يعمل كل يوم. أي فشل هنا يُسجَّل ولا يوقف باقي
    // المهمة أبدًا.
    try {
      // R4-D423: التسوية ما عادتش مشروطة بيوم 1 — أي تشغيل
      // يومي يسوّي الفترة السابقة لو لسه ما اتسوّتش (تعويض
      // فوات يوم 1). البوابة (علامة آخر فترة + فحص
      // (vendorId, period) الفريد) جوه الخدمة، فالتشغيل
      // اليومي المتكرر بعد التسوية لا يكرر كشفًا ولا إشعارًا.
      ctx.assertCurrent(); // fencing commit point (P1-1)
      const s = await runWithSchedulerTaskTimeout(
        'daily-commission-settlement',
        () => this.people.runMonthlyCommissionSettlement(),
      );
      report.commissionSettlement = {
        period: s.period,
        created: s.created,
        notified: s.notified,
        skippedZero: s.skippedZero,
        skippedExisting: s.skippedExisting,
        alreadySettled: s.alreadySettled ?? false,
        markerInitialized:
          'markerInitialized' in s ? (s.markerInitialized ?? false) : false,
      };
    } catch (e: unknown) {
      console.error(
        '[daily-job] commission-settlement failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      report.errors.push(arabicDiagnosticError('تسوية العمولة الشهرية'));
    }
    try {
      ctx.assertCurrent(); // fencing commit point (P1-1)
      const r = await runWithSchedulerTaskTimeout(
        'daily-commission-reminders',
        () => this.people.runCommissionReminderSweep(today),
      );
      report.commissionReminders = {
        date: r.date,
        reminded: r.reminded,
        escalated: r.escalated,
        skipped: r.skipped,
      };
    } catch (e: unknown) {
      console.error(
        '[daily-job] commission-reminders failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      report.errors.push(arabicDiagnosticError('تذكيرات العمولة'));
    }
    try {
      ctx.assertCurrent(); // fencing commit point (P1-1)
      const a = await runWithSchedulerTaskTimeout(
        'daily-activation-sweep',
        () => this.people.runActivationSweep(today),
      );
      report.activationTransitions = a.transitioned;
    } catch (e: unknown) {
      console.error(
        '[daily-job] activation-sweep failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      report.errors.push(arabicDiagnosticError('فحص تفعيل الأنشطة'));
    }
    // (4) Registered daily tasks (D-19 hook — e.g. booking expiry).
    // Gap-ops H: each under its timeout — a hung task is recorded
    // (timedOut + errors[] → owner notification below) and the
    // following tasks still run.
    for (const [name, { fn, timeoutMs, exclusive }] of this.tasks) {
      if (exclusive && this.zombieDailyTasks.has(name)) {
        recordSchedulerTaskOutcome(`daily:${name}`, false);
        report.tasks[name] = {
          ok: false,
          error: arabicDiagnosticError(
            `مهمة ${name} لسه شغالة من تشغيلة سابقة عدّت مهلتها — اتخطت عشان ما تشتغلش مرتين`,
          ),
          timedOut: true,
        };
        report.errors.push(arabicDiagnosticError(`مهمة ${name}`));
        continue;
      }
      try {
        // Adv4 P2-8: an exclusive daily task runs under its OWN
        // distributed lock, held until the task actually
        // settles — not just the daily-job lock, which releases
        // at timeout. A zombie therefore blocks the same task
        // on EVERY replica (lock-held skip), not only in this
        // process. The report still records the timeout
        // promptly; the locked work continues in background.
        ctx.assertCurrent(); // fencing commit point (P1-1)
        const lockedWork: Promise<unknown> = exclusive
          ? this.withDistributedLock(`daily-task:${name}`, fn, {
              exclusive: true,
            }).then(({ acquired, result, reason }) => {
              if (!acquired) {
                const err = new Error(
                  `daily task ${name} skipped: ${reason ?? 'lock-held'} (zombie or another replica holds it)`,
                );
                (err as { code?: string }).code = 'daily-task-lock-held';
                throw err;
              }
              return result;
            })
          : fn(ctx);
        const result = await runWithSchedulerTaskTimeout(
          name,
          () => lockedWork,
          timeoutMs,
          {
            onTimeout: (work) => {
              if (!exclusive) return;
              this.zombieDailyTasks.set(name, work);
              void work
                .catch(() => undefined)
                .finally(() => {
                  if (this.zombieDailyTasks.get(name) === work)
                    this.zombieDailyTasks.delete(name);
                });
            },
          },
        );
        report.tasks[name] = { ok: true, result: result ?? null };
        recordSchedulerTaskOutcome(
          `daily:${name}`,
          !schedulerTaskResultFailed(result),
        );
      } catch (e: unknown) {
        console.error(
          `[daily-job] task ${name} failed:`,
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
        report.tasks[name] = {
          ok: false,
          error: arabicDiagnosticError(`مهمة ${name}`),
          ...(e instanceof SchedulerTaskTimeoutError ? { timedOut: true } : {}),
        };
        report.errors.push(arabicDiagnosticError(`مهمة ${name}`));
      }
    }
    report.finishedAt = new Date().toISOString();
    // R45 (follow-up 4) — the TRUE count of arrears-suspended
    // vendors after the run: suspended by this run + already
    // suspended when it started.
    report.suspendedTotal =
      report.suspended.length + report.alreadySuspended.length;
    this.lastRun = report;
    recordSchedulerTaskOutcome('daily-job', !report.errors.length);
    if (report.errors.length) {
      void this.notifyOwnersFailure(
        `daily-job-${report.date}`,
        'المهمة اليومية خلصت بأخطاء — افتح تقرير المهمة اليومية في لوحتك وشوف التفاصيل.',
      );
    }
    if (
      report.suspended.length ||
      report.suspensionSkipped.length ||
      report.graceExpired.length ||
      report.remindersSent
    ) {
      console.log(
        '[daily-job]',
        redactLogString(
          JSON.stringify({
            date: report.date,
            suspended: report.suspended.length,
            alreadySuspended: report.alreadySuspended.length,
            suspendedTotal: report.suspendedTotal,
            suspensionSkipped: report.suspensionSkipped.length,
            graceExpired: report.graceExpired.length,
            remindersSent: report.remindersSent,
            errors: report.errors.length,
          }),
          2000,
        ),
      );
    }
    return report;
  }
}
