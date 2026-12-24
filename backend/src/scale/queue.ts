// Job queue abstraction for push/email fan-out. Default OFF
// (SCALE_QUEUE_ENABLED unset): callers keep today's direct,
// awaited sends. ON with no Redis: bounded in-process queue
// (concurrency cap + retry/backoff + capped dead-letter list +
// idempotency-key dedupe). ON with Redis: jobs go to a Redis
// list and a worker loop in this process consumes them — the
// same code path a separate worker deployment will run later;
// enqueue returns as soon as the job is durably listed.
// Phase3 Team C: the Redis path is a RELIABLE queue (claim via
// BLMOVE into a processing list, ack after the handler settles,
// visibility-timeout sweep requeues claims orphaned by a crashed
// worker) with an atomic shed-load cap — the previous destructive
// BRPOP lost any job whose worker died after the pop, and the
// list itself was unbounded.
//
// NEVER queue activation codes / OTP: the payload would sit in
// Redis and the user is waiting on it. Email jobs are for
// non-urgent mail only (see docs/global-scale-ready.md).
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';
import { arabicDiagnosticError } from '../http-exception-filter';
import { redactLogString } from '../observability';

// Exact desugaring of an async method with no await: the body runs
// synchronously (atomicity preserved), a throw becomes a rejected
// promise instead of a sync throw a caller's .catch would miss.
function settled<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (e) {
    return Promise.reject(e as Error);
  }
}

export interface Job<T = unknown> {
  id: string;
  type: string;
  payload: T;
  idempotencyKey?: string;
  attempts: number;
  enqueuedAt: number;
}
export type JobHandler<T = unknown> = (job: Job<T>) => Promise<void>;

export interface JobQueue {
  enqueue<T>(
    type: string,
    payload: T,
    opts?: { idempotencyKey?: string },
  ): Promise<{ id: string; deduped: boolean }>;
  register<T>(type: string, handler: JobHandler<T>): void;
  /** In-process: resolves when the queue drains (tests/shutdown). */
  drain(): Promise<void>;
  deadLetters(): Array<{ job: Job; error: string }>;
  close(): void | Promise<void>;
  /** Phase6 Team D metrics seam: counts only; null = unmeasured. */
  metricsSnapshot?():
    | Promise<{
        pending: number | null;
        running: number | null;
        dead_letters: number | null;
      }>
    | {
        pending: number | null;
        running: number | null;
        dead_letters: number | null;
      };
}

const MAX_ATTEMPTS = 3;
/** Coverage P2-15: payload size cap (JSON bytes) for both queues. */
export const QUEUE_MAX_PAYLOAD_BYTES = 256 * 1024;
function assertPayloadSize(payload: unknown): void {
  let n = 0;
  try {
    n = JSON.stringify(payload)?.length ?? 0;
  } catch {
    throw new Error('queue payload is not JSON-serialisable');
  }
  if (n > QUEUE_MAX_PAYLOAD_BYTES)
    throw new Error(
      `queue payload too large (${n} > ${QUEUE_MAX_PAYLOAD_BYTES} bytes)`,
    );
}

export class InProcessQueue implements JobQueue {
  private handlers = new Map<string, JobHandler>();
  private pending: Job[] = [];
  private running = 0;
  private seenKeys = new Map<string, number>();
  private dead: Array<{ job: Job; error: string }> = [];
  private waiters: Array<() => void> = [];
  private seq = 0;
  private closed = false;
  private retryTimers = new Set<NodeJS.Timeout>();
  private retrySlots = 0; // running slots held by pending retries
  constructor(
    private concurrency = 8,
    private maxPending = 10000,
    private dedupeWindowMs = 10 * 60_000,
    private retryDelayMs = 1000,
  ) {}
  register<T>(type: string, handler: JobHandler<T>): void {
    this.handlers.set(type, handler);
  }
  /** Phase6 Team D metrics seam: counts only, no payloads/ids. */
  metricsSnapshot(): {
    pending: number;
    running: number;
    dead_letters: number;
  } {
    return {
      pending: this.pending.length,
      running: this.running,
      dead_letters: this.dead.length,
    };
  }
  private pushDead(job: Job, error: string): void {
    this.dead.push({ job, error });
    if (this.dead.length > 1000) this.dead.splice(0, this.dead.length - 1000);
  }
  enqueue<T>(
    type: string,
    payload: T,
    opts?: { idempotencyKey?: string },
  ): Promise<{ id: string; deduped: boolean }> {
    return settled(() => {
      // Gap 2026-12-17: enqueue after close() used to accept and
      // run jobs on a queue its owner believed shut down.
      if (this.closed)
        throw new Error('queue closed — enqueue refused after close()');
      assertPayloadSize(payload);
      // Coverage P2-15: dedupe is scoped by job type.
      const key = opts?.idempotencyKey
        ? `${type}:${opts.idempotencyKey}`
        : undefined;
      // Dedupe hit first: it adds no work, so a full queue must not
      // reject (and thereby retry-amplify) an already-accepted job.
      // A NEW key is only consumed after the shed-load check below,
      // so a rejected enqueue stays retryable, not deduped away.
      if (key) {
        const seenAt = this.seenKeys.get(key);
        if (seenAt && Date.now() - seenAt < this.dedupeWindowMs) {
          return { id: `dedupe:${key}`, deduped: true };
        }
      }
      if (this.pending.length >= this.maxPending) {
        throw new Error(
          `queue full (${this.maxPending} pending) — shed load, do not buffer unboundedly`,
        );
      }
      if (key) {
        this.seenKeys.set(key, Date.now());
        if (this.seenKeys.size > 50000) {
          const cutoff = Date.now() - this.dedupeWindowMs;
          for (const [k, t] of this.seenKeys)
            if (t < cutoff) this.seenKeys.delete(k);
          // Still over cap (all keys inside the window): evict oldest
          // — the map itself must stay bounded under a key flood.
          while (this.seenKeys.size > 50000) {
            this.seenKeys.delete(this.seenKeys.keys().next().value as string);
          }
        }
      }
      const job: Job = {
        id: `job-${Date.now().toString(36)}-${++this.seq}`,
        type,
        payload,
        idempotencyKey: key,
        attempts: 0,
        enqueuedAt: Date.now(),
      };
      this.pending.push(job);
      this.pump();
      return { id: job.id, deduped: false };
    });
  }
  private pump(): void {
    while (this.running < this.concurrency && this.pending.length) {
      const job = this.pending.shift() as Job;
      this.running++;
      void this.run(job).finally(() => {
        this.running--;
        this.pump();
        if (!this.pending.length && this.running === 0) {
          for (const w of this.waiters.splice(0)) w();
        }
      });
    }
  }
  private async run(job: Job): Promise<void> {
    const handler = this.handlers.get(job.type);
    if (!handler) {
      this.pushDead(job, arabicDiagnosticError(`مهمة ${job.type}`));
      return;
    }
    try {
      job.attempts++;
      await handler(job);
    } catch (e) {
      if (job.attempts < MAX_ATTEMPTS) {
        const delay = this.retryDelayMs * 2 ** (job.attempts - 1);
        // Gap 2026-12-17: retry timers are tracked so close()
        // cancels a pending retry instead of firing it later.
        const t1 = setTimeout(() => {
          this.retryTimers.delete(t1);
          if (!this.closed) {
            this.pending.push(job);
            this.pump();
          }
        }, delay);
        t1.unref?.();
        this.retryTimers.add(t1);
        // Keep drain() honest while a retry is scheduled.
        this.running++;
        this.retrySlots++;
        const t2 = setTimeout(() => {
          this.retryTimers.delete(t2);
          this.retrySlots--;
          this.running--;
          // P4 (2026-12-17): the requeue pump above runs while this
          // retry still holds its `running` slot, so at concurrency
          // saturation (incl. concurrency=1) pump() starts nothing
          // and the job stranded in pending forever — never retried,
          // never dead-lettered. Pump again once the slot frees.
          this.pump();
          if (!this.pending.length && this.running === 0) {
            for (const w of this.waiters.splice(0)) w();
          }
        }, delay + 1);
        t2.unref?.();
        this.retryTimers.add(t2);
      } else {
        console.error(
          `[queue] job ${job.type} dead-lettered:`,
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
        this.pushDead(job, arabicDiagnosticError(`مهمة ${job.type}`));
        // Dead-lettered: release the dedupe key so a fixed retry
        // is not deduped away for the rest of the window.
        if (job.idempotencyKey)
          this.seenKeys.delete(`${job.type}:${job.idempotencyKey}`);
      }
    }
  }
  async drain(): Promise<void> {
    if (!this.pending.length && this.running === 0) return;
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  deadLetters() {
    return [...this.dead];
  }
  /** Coverage P2-15: close refuses new work and resolves only
   *  once in-flight handlers settle (pending is dropped, as
   *  before — in-process jobs do not survive shutdown). */
  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    // Cleared retry timers held running slots that will now never
    // decrement — release them or close() waits forever.
    this.running = Math.max(0, this.running - this.retrySlots);
    this.retrySlots = 0;
    this.pending = [];
    if (this.running > 0)
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    for (const w of this.waiters.splice(0)) w();
  }
}

/** Redis-list reliable queue (Phase3 Team C).
 *
 *  Lists (all under listKey):
 *    <listKey>             pending jobs (LPUSH in, claim from RIGHT)
 *    <listKey>:processing  raw job between BLMOVE claim and wrap
 *    <listKey>:claimed     {job, claimedAt, owner} while handler runs
 *    <listKey>:dlq         dead letters (capped in memory too)
 *
 *  Claim = BLMOVE pending->processing (BRPOPLPUSH fallback for
 *  Redis < 6.2), then LPUSH the claimed wrapper, then LREM the raw
 *  processing entry. Crash windows: before wrap = raw entry the
 *  sweeper requeues after it persists across sweeps; after wrap =
 *  claimed entry the sweeper requeues once claimedAt is older than
 *  the visibility timeout (default 5 min, far above the 10s push
 *  send bound + retry backoff). Ack = LREM the wrapper after the
 *  handler settles (success, requeue-for-retry, or DLQ). Delivery
 *  is at-least-once — handlers MUST be idempotent (push send is:
 *  same tag replaces on device). Enqueue is one Lua script:
 *  dedupe-claim + shed-load cap + LPUSH atomically, so N replicas
 *  cannot race past the cap or double-accept an idempotency key. */
export interface RedisQueueOptions {
  maxPending?: number;
  visibilityTimeoutMs?: number;
  sweepIntervalMs?: number;
  instanceId?: string;
}

const ENQUEUE_LUA = `
-- dn-queue-enqueue
if KEYS[2] ~= '' and redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('LLEN', KEYS[1]) >= tonumber(ARGV[1]) then return -1 end
if KEYS[2] ~= '' then redis.call('SET', KEYS[2], ARGV[3], 'PX', 600000) end
redis.call('LPUSH', KEYS[1], ARGV[2])
return 1`;

const REQUEUE_CLAIMED_LUA = `
-- dn-queue-requeue
if redis.call('LREM', KEYS[1], 1, ARGV[1]) == 1 then
  redis.call('LPUSH', KEYS[2], ARGV[2])
  return 1
end
return 0`;

export class RedisQueue implements JobQueue {
  private handlers = new Map<string, JobHandler>();
  private dead: Array<{ job: Job; error: string }> = [];
  private worker: RedisRespClient;
  private producer: RedisRespClient;
  private stopped = false;
  private closedQueue = false;
  private seq = 0;
  private inflight = 0;
  private readonly maxPending: number;
  private readonly visibilityTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private readonly instanceId: string;
  private sweepTimer: NodeJS.Timeout | null = null;
  private useLegacyClaim = false;
  /** Raw processing entries seen by THIS sweeper, first-seen ms. */
  private processingSeen = new Map<string, number>();
  constructor(
    redisUrl: string,
    private listKey = 'dn:queue:jobs',
    private concurrency = 8,
    opts: RedisQueueOptions = {},
  ) {
    this.producer = new RedisRespClient({ url: redisUrl });
    // BLMOVE blocks server-side; client timeout must exceed it.
    this.worker = new RedisRespClient({
      url: redisUrl,
      commandTimeoutMs: 15000,
    });
    this.maxPending = opts.maxPending ?? 10000;
    this.visibilityTimeoutMs = opts.visibilityTimeoutMs ?? 5 * 60_000;
    this.sweepIntervalMs = opts.sweepIntervalMs ?? 60_000;
    this.instanceId =
      opts.instanceId ??
      `q-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  }
  private get processingKey(): string {
    return `${this.listKey}:processing`;
  }
  private get claimedKey(): string {
    return `${this.listKey}:claimed`;
  }
  register<T>(type: string, handler: JobHandler<T>): void {
    this.handlers.set(type, handler);
    void this.loop();
    this.startSweeper();
  }
  async enqueue<T>(
    type: string,
    payload: T,
    opts?: { idempotencyKey?: string },
  ) {
    if (this.closedQueue)
      throw new Error('queue closed — enqueue refused after close()');
    assertPayloadSize(payload);
    const job: Job = {
      id: `job-${Date.now().toString(36)}-${++this.seq}-${Math.random().toString(36).slice(2, 6)}`,
      type,
      payload,
      idempotencyKey: opts?.idempotencyKey,
      attempts: 0,
      enqueuedAt: Date.now(),
    };
    const dedupeKey = opts?.idempotencyKey
      ? `dn:queue:dedupe:${type}:${opts.idempotencyKey}`
      : '';
    const res = await this.producer.command(
      'EVAL',
      ENQUEUE_LUA,
      2,
      this.listKey,
      dedupeKey,
      this.maxPending,
      JSON.stringify(job),
      job.id,
    );
    if (res === 0)
      return { id: `dedupe:${opts?.idempotencyKey}`, deduped: true };
    if (res === -1) {
      throw new Error(
        `queue full (${this.maxPending} pending) — shed load, do not buffer unboundedly`,
      );
    }
    if (res !== 1) throw new Error('queue enqueue: malformed Redis reply');
    return { id: job.id, deduped: false };
  }
  private loopStarted = false;
  private async loop(): Promise<void> {
    if (this.loopStarted) return;
    this.loopStarted = true;
    while (!this.stopped) {
      if (this.inflight >= this.concurrency) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      let raw: unknown;
      try {
        raw = this.useLegacyClaim
          ? await this.worker.command(
              'BRPOPLPUSH',
              this.listKey,
              this.processingKey,
              5,
            )
          : await this.worker.command(
              'BLMOVE',
              this.listKey,
              this.processingKey,
              'RIGHT',
              'LEFT',
              5,
            );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (
          !this.useLegacyClaim &&
          /unknown command|wrong number of arguments/i.test(msg)
        ) {
          this.useLegacyClaim = true; // Redis < 6.2: BRPOPLPUSH equivalent
          continue;
        }
        await new Promise((r) => setTimeout(r, 1000)); // Redis down: back off, jobs wait in the list
        continue;
      }
      if (typeof raw !== 'string') {
        // Timeout tick: nothing claimed. The 10ms floor stops a
        // misbehaving endpoint that answers null instantly from
        // spinning this loop at 100% CPU.
        await new Promise((r) => setTimeout(r, 10));
        continue;
      }
      this.inflight++;
      void this.claimAndRun(raw).finally(() => {
        this.inflight--;
      });
    }
  }
  /** Wrap the claimed raw job, drop the raw processing entry, run
   *  the handler, ack. Every failure path leaves the job in a
   *  list the sweeper can recover — never only in this process. */
  private async claimAndRun(raw: string): Promise<void> {
    const wrapper = JSON.stringify({
      job: raw,
      claimedAt: Date.now(),
      owner: this.instanceId,
    });
    try {
      await this.producer.command('LPUSH', this.claimedKey, wrapper);
      await this.producer.command('LREM', this.processingKey, 1, raw);
    } catch (e) {
      // Redis died mid-claim: the raw entry (and possibly the
      // wrapper) stays listed; the sweeper requeues it. Do NOT run
      // the handler unclaimed — a second delivery is fine, a lost
      // ack trail is not.
      console.error(
        '[queue] claim wrap failed, job left for sweeper:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      return;
    }
    let job: Job;
    try {
      job = JSON.parse(raw) as Job;
    } catch {
      console.error('[queue] malformed job frame dead-lettered');
      this.pushDead(
        {
          id: 'malformed',
          type: 'unknown',
          payload: null,
          attempts: MAX_ATTEMPTS,
          enqueuedAt: Date.now(),
        },
        arabicDiagnosticError('مهمة غير مقروءة'),
      );
      await this.pushDlq(raw).catch(() => undefined);
      await this.ack(wrapper);
      return;
    }
    // Ack only when the outcome is persisted (success / retry
    // requeued / DLQ listed). Otherwise leave the wrapper claimed:
    // the visibility sweeper redelivers instead of the job living
    // only in this process's memory.
    // Coverage P2-15: heartbeat the claim while the handler runs
    // so a long handler is not redelivered mid-flight at the
    // visibility timeout (at-least-once remains for crashes).
    let currentWrapper = wrapper;
    const heartbeatMs = Math.max(
      1000,
      Math.floor(this.visibilityTimeoutMs / 3),
    );
    const timer = setInterval(() => {
      const next = JSON.stringify({
        job: raw,
        claimedAt: Date.now(),
        owner: this.instanceId,
      });
      void this.producer
        .command(
          'EVAL',
          REQUEUE_CLAIMED_LUA,
          2,
          this.claimedKey,
          this.claimedKey,
          currentWrapper,
          next,
        )
        .then((moved) => {
          if (moved === 1) currentWrapper = next;
        })
        .catch(() => undefined);
    }, heartbeatMs);
    timer.unref?.();
    try {
      if (await this.run(job)) await this.ack(currentWrapper);
    } finally {
      clearInterval(timer);
    }
  }
  private async ack(wrapper: string): Promise<void> {
    // Ack failure = visibility sweep redelivers later (at-least-once).
    await this.producer
      .command('LREM', this.claimedKey, 1, wrapper)
      .catch(() => undefined);
  }
  private startSweeper(): void {
    if (this.sweepTimer || this.sweepIntervalMs <= 0) return;
    const tick = () => {
      void this.sweepOnce().catch(() => undefined);
    };
    tick();
    this.sweepTimer = setInterval(tick, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }
  /** Requeue orphaned claims. Public for tests/ops. */
  async sweepOnce(
    now = Date.now(),
  ): Promise<{ claimed: number; processing: number }> {
    // Coverage P2-15: one sweeper at a time across replicas
    // (best-effort Redis lock; the requeue Lua is atomic anyway).
    const lockKey = `${this.listKey}:sweep-lock`;
    const got = await this.producer
      .command(
        'SET',
        lockKey,
        this.instanceId,
        'PX',
        Math.max(1000, this.sweepIntervalMs),
        'NX',
      )
      .catch(() => null);
    if (got !== 'OK') return { claimed: 0, processing: 0 };
    let claimed = 0;
    let processing = 0;
    // Oldest-first (tail): LPUSH puts newest at the head, orphans
    // age at the tail — LRANGE 0 999 never reached them once more
    // than 1000 claims were listed (Phase6 Team C).
    const wrappers = await this.producer.command(
      'LRANGE',
      this.claimedKey,
      -1000,
      -1,
    );
    if (Array.isArray(wrappers)) {
      for (const w of wrappers) {
        if (typeof w !== 'string') continue;
        let parsed: { job?: unknown; claimedAt?: unknown };
        try {
          parsed = JSON.parse(w) as { job?: unknown; claimedAt?: unknown };
        } catch {
          parsed = {};
        }
        if (
          typeof parsed.job !== 'string' ||
          typeof parsed.claimedAt !== 'number'
        ) {
          // Gap 2026-12-17: a malformed claimed wrapper (poison)
          // was skipped by every sweep forever, pinning the list.
          // Dead-letter it exactly like a malformed job frame.
          const removed = await this.producer
            .command('LREM', this.claimedKey, 1, w)
            .catch(() => 0);
          if (removed === 1) await this.pushDlq(w).catch(() => undefined);
          continue;
        }
        if (now - parsed.claimedAt < this.visibilityTimeoutMs) continue;
        const moved = await this.producer.command(
          'EVAL',
          REQUEUE_CLAIMED_LUA,
          2,
          this.claimedKey,
          this.listKey,
          w,
          parsed.job,
        );
        if (moved === 1) claimed++;
      }
    }
    // Raw processing entries are normally wrapped within ms. One
    // that persists across sweeps (first-seen older than half the
    // visibility window) belongs to a worker that died mid-claim.
    const raws = await this.producer.command(
      'LRANGE',
      this.processingKey,
      -1000,
      -1,
    );
    const present = new Set<string>();
    if (Array.isArray(raws)) {
      for (const raw of raws) {
        if (typeof raw !== 'string') continue;
        present.add(raw);
        const firstSeen = this.processingSeen.get(raw);
        if (firstSeen === undefined) {
          this.processingSeen.set(raw, now);
        } else if (now - firstSeen >= this.visibilityTimeoutMs / 2) {
          const moved = await this.producer.command(
            'EVAL',
            REQUEUE_CLAIMED_LUA,
            2,
            this.processingKey,
            this.listKey,
            raw,
            raw,
          );
          if (moved === 1) {
            processing++;
            this.processingSeen.delete(raw);
          }
        }
      }
    }
    for (const raw of [...this.processingSeen.keys()]) {
      if (!present.has(raw)) this.processingSeen.delete(raw);
    }
    if (this.processingSeen.size > 10000) this.processingSeen.clear();
    if (claimed || processing) {
      console.error(
        `[queue] sweeper requeued ${claimed} claimed + ${processing} processing orphan(s)`,
      );
    }
    // Release our sweep lock so the next sweep is not blocked by
    // our own PX window (best-effort; requeue Lua is atomic).
    await this.producer.command('DEL', lockKey).catch(() => undefined);
    return { claimed, processing };
  }
  private pushDead(job: Job, error: string): void {
    this.dead.push({ job, error });
    if (this.dead.length > 1000) this.dead.splice(0, this.dead.length - 1000);
  }
  /** DLQ is capped like the in-memory dead list (newest 1000): a
   *  poison-job flood must not grow Redis memory unboundedly
   *  (Phase6 Team C — the pending list had a shed-load cap, the
   *  DLQ had none). */
  private async pushDlq(raw: string): Promise<void> {
    await this.producer.command('LPUSH', `${this.listKey}:dlq`, raw);
    await this.producer.command('LTRIM', `${this.listKey}:dlq`, 0, 999);
  }
  /** True when the outcome is persisted and the claim may ack. */
  private async run(job: Job): Promise<boolean> {
    const handler = this.handlers.get(job.type);
    try {
      // Count the attempt BEFORE the handler check: a job whose type
      // has no handler on this replica must DLQ after MAX_ATTEMPTS,
      // not requeue forever (attempts never grew on that path).
      job.attempts++;
      if (!handler) throw new Error(`no handler for ${job.type}`);
      await handler(job);
      return true;
    } catch (e) {
      if (job.attempts < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** (job.attempts - 1)));
        try {
          await this.producer.command(
            'LPUSH',
            this.listKey,
            JSON.stringify(job),
          );
          return true;
        } catch (requeueErr) {
          console.error(
            `[queue] job ${job.type} requeue failed, claim left for sweeper:`,
            redactLogString(
              requeueErr instanceof Error
                ? requeueErr.message
                : String(requeueErr),
            ),
          );
          return false;
        }
      } else {
        console.error(
          `[queue] job ${job.type} dead-lettered:`,
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
        this.pushDead(job, arabicDiagnosticError(`مهمة ${job.type}`));
        if (job.idempotencyKey)
          await this.producer
            .command('DEL', `dn:queue:dedupe:${job.type}:${job.idempotencyKey}`)
            .catch(() => undefined);
        try {
          await this.pushDlq(JSON.stringify(job));
          return true;
        } catch {
          return false; /* claim left for sweeper; in-memory copy kept */
        }
      }
    }
  }
  async drain(timeoutMs = 30_000): Promise<void> {
    // Redis mode: drain = pending+processing+claimed empty and no
    // handler in flight. Honest on timeout (throws) instead of the
    // old silent return after ~10s with jobs still listed.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const lens = await Promise.all([
        this.producer.command('LLEN', this.listKey).catch(() => -1),
        this.producer.command('LLEN', this.processingKey).catch(() => -1),
        this.producer.command('LLEN', this.claimedKey).catch(() => -1),
      ]);
      if (lens.every((n) => n === 0) && this.inflight === 0) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `queue drain timed out after ${timeoutMs}ms ` +
            `(pending=${String(lens[0])} processing=${String(lens[1])} claimed=${String(lens[2])} inflight=${this.inflight})`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  deadLetters() {
    return [...this.dead];
  }
  /** Counts only (LLEN pending + :dlq, local inflight). A Redis
   *  error yields null (unmeasured), never a fake zero. */
  async metricsSnapshot() {
    const [pending, dlq] = await Promise.all([
      this.producer.command('LLEN', this.listKey).catch(() => null),
      this.producer.command('LLEN', `${this.listKey}:dlq`).catch(() => null),
    ]);
    const num = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : null);
    return {
      pending: num(pending),
      running: this.inflight,
      dead_letters: num(dlq),
    };
  }
  async close(): Promise<void> {
    this.closedQueue = true;
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    // Coverage P2-15: let in-flight handlers settle (bounded)
    // before closing the clients under them.
    const deadline = Date.now() + 30000;
    while (this.inflight > 0 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 25));
    this.worker.close();
    this.producer.close();
  }
}

let shared: JobQueue | null = null;
/** Queue per env flags, or null when SCALE_QUEUE_ENABLED is off. */
export function sharedQueue(): JobQueue | null {
  if (shared) return shared;
  const cfg = resolveScaleConfig();
  if (!cfg.queueEnabled) return null;
  shared =
    cfg.redisEnabled && cfg.redisUrl
      ? new RedisQueue(cfg.redisUrl, 'dn:queue:jobs', cfg.queueConcurrency, {
          maxPending: cfg.queueMaxPending,
          instanceId: cfg.instanceId,
        })
      : new InProcessQueue(cfg.queueConcurrency, cfg.queueMaxPending);
  return shared;
}
