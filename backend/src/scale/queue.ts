// Job queue abstraction for push/email fan-out. Default OFF
// (SCALE_QUEUE_ENABLED unset): callers keep today's direct,
// awaited sends. ON with no Redis: bounded in-process queue
// (concurrency cap + retry/backoff + capped dead-letter list +
// idempotency-key dedupe). ON with Redis: jobs go to a Redis
// list and a worker loop in this process consumes them — the
// same code path a separate worker deployment will run later;
// enqueue returns as soon as the job is durably listed.
//
// NEVER queue activation codes / OTP: the payload would sit in
// Redis and the user is waiting on it. Email jobs are for
// non-urgent mail only (see docs/global-scale-ready.md).
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';
import { arabicDiagnosticError } from '../http-exception-filter';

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
  enqueue<T>(type: string, payload: T, opts?: { idempotencyKey?: string }): Promise<{ id: string; deduped: boolean }>;
  register<T>(type: string, handler: JobHandler<T>): void;
  /** In-process: resolves when the queue drains (tests/shutdown). */
  drain(): Promise<void>;
  deadLetters(): Array<{ job: Job; error: string }>;
  close(): void;
}

const MAX_ATTEMPTS = 3;

export class InProcessQueue implements JobQueue {
  private handlers = new Map<string, JobHandler>();
  private pending: Job[] = [];
  private running = 0;
  private seenKeys = new Map<string, number>();
  private dead: Array<{ job: Job; error: string }> = [];
  private waiters: Array<() => void> = [];
  private seq = 0;
  constructor(
    private concurrency = 8,
    private maxPending = 10000,
    private dedupeWindowMs = 10 * 60_000,
    private retryDelayMs = 1000,
  ) {}
  register<T>(type: string, handler: JobHandler<T>): void {
    this.handlers.set(type, handler as JobHandler);
  }
  private pushDead(job: Job, error: string): void {
    this.dead.push({ job, error });
    if (this.dead.length > 1000) this.dead.splice(0, this.dead.length - 1000);
  }
  async enqueue<T>(type: string, payload: T, opts?: { idempotencyKey?: string }) {
    const key = opts?.idempotencyKey;
    // Shed-load check BEFORE consuming the dedupe key: a rejected
    // enqueue must stay retryable, not deduped into oblivion.
    if (this.pending.length >= this.maxPending) {
      throw new Error(`queue full (${this.maxPending} pending) — shed load, do not buffer unboundedly`);
    }
    if (key) {
      const seenAt = this.seenKeys.get(key);
      if (seenAt && Date.now() - seenAt < this.dedupeWindowMs) {
        return { id: `dedupe:${key}`, deduped: true };
      }
      this.seenKeys.set(key, Date.now());
      if (this.seenKeys.size > 50000) {
        const cutoff = Date.now() - this.dedupeWindowMs;
        for (const [k, t] of this.seenKeys) if (t < cutoff) this.seenKeys.delete(k);
      }
    }
    const job: Job = {
      id: `job-${Date.now().toString(36)}-${++this.seq}`,
      type, payload, idempotencyKey: key, attempts: 0, enqueuedAt: Date.now(),
    };
    this.pending.push(job);
    this.pump();
    return { id: job.id, deduped: false };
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
        setTimeout(() => { this.pending.push(job); this.pump(); }, delay).unref?.();
        // Keep drain() honest while a retry is scheduled.
        this.running++;
        setTimeout(() => {
          this.running--;
          if (!this.pending.length && this.running === 0) {
            for (const w of this.waiters.splice(0)) w();
          }
        }, delay + 1).unref?.();
      } else {
        console.error(`[queue] job ${job.type} dead-lettered:`, e instanceof Error ? e.message : String(e));
        this.pushDead(job, arabicDiagnosticError(`مهمة ${job.type}`));
      }
    }
  }
  async drain(): Promise<void> {
    if (!this.pending.length && this.running === 0) return;
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  deadLetters() { return [...this.dead]; }
  close(): void { /* timers are unref'd; nothing to release */ }
}

/** Redis-list queue. One BRPOP worker loop per process; retries
 *  requeue with attempt count, then LPUSH to the DLQ list.
 *  Delivery is at-least-once — handlers MUST be idempotent
 *  (push send is: same tag replaces on device). */
export class RedisQueue implements JobQueue {
  private handlers = new Map<string, JobHandler>();
  private dead: Array<{ job: Job; error: string }> = [];
  private worker: RedisRespClient;
  private producer: RedisRespClient;
  private stopped = false;
  private seq = 0;
  private inflight = 0;
  constructor(
    redisUrl: string,
    private listKey = 'dn:queue:jobs',
    private concurrency = 8,
  ) {
    this.producer = new RedisRespClient({ url: redisUrl });
    // BRPOP blocks server-side; client timeout must exceed it.
    this.worker = new RedisRespClient({ url: redisUrl, commandTimeoutMs: 15000 });
  }
  register<T>(type: string, handler: JobHandler<T>): void {
    this.handlers.set(type, handler as JobHandler);
    void this.loop();
  }
  async enqueue<T>(type: string, payload: T, opts?: { idempotencyKey?: string }) {
    const job: Job = {
      id: `job-${Date.now().toString(36)}-${++this.seq}-${Math.random().toString(36).slice(2, 6)}`,
      type, payload, idempotencyKey: opts?.idempotencyKey,
      attempts: 0, enqueuedAt: Date.now(),
    };
    if (opts?.idempotencyKey) {
      const fresh = await this.producer.command(
        'SET', `dn:queue:dedupe:${opts.idempotencyKey}`, job.id, 'PX', 600000, 'NX');
      if (fresh === null) return { id: `dedupe:${opts.idempotencyKey}`, deduped: true };
    }
    try {
      await this.producer.command('LPUSH', this.listKey, JSON.stringify(job));
    } catch (e) {
      // Release the dedupe claim or the caller's retry is deduped
      // away and the job is silently lost for the whole window.
      if (opts?.idempotencyKey) {
        await this.producer.command('DEL', `dn:queue:dedupe:${opts.idempotencyKey}`)
          .catch(() => undefined);
      }
      throw e;
    }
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
        raw = await this.worker.command('BRPOP', this.listKey, 5);
      } catch {
        await new Promise((r) => setTimeout(r, 1000)); // Redis down: back off, jobs wait in the list
        continue;
      }
      if (!Array.isArray(raw) || typeof raw[1] !== 'string') continue;
      let job: Job;
      try { job = JSON.parse(raw[1]) as Job; } catch {
        // Poison frame: dead-letter it (named), never drop silently
        // and never let it spin the loop.
        console.error('[queue] malformed job frame dead-lettered');
        this.pushDead(
          { id: 'malformed', type: 'unknown', payload: null, attempts: MAX_ATTEMPTS, enqueuedAt: Date.now() },
          arabicDiagnosticError('مهمة غير مقروءة'));
        await this.producer.command('LPUSH', `${this.listKey}:dlq`, raw[1]).catch(() => undefined);
        continue;
      }
      this.inflight++;
      void this.run(job).finally(() => { this.inflight--; });
    }
  }
  private pushDead(job: Job, error: string): void {
    this.dead.push({ job, error });
    if (this.dead.length > 1000) this.dead.splice(0, this.dead.length - 1000);
  }
  private async run(job: Job): Promise<void> {
    const handler = this.handlers.get(job.type);
    try {
      // Count the attempt BEFORE the handler check: a job whose type
      // has no handler on this replica must DLQ after MAX_ATTEMPTS,
      // not requeue forever (attempts never grew on that path).
      job.attempts++;
      if (!handler) throw new Error(`no handler for ${job.type}`);
      await handler(job);
    } catch (e) {
      if (job.attempts < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** (job.attempts - 1)));
        try {
          await this.producer.command('LPUSH', this.listKey, JSON.stringify(job));
        } catch (requeueErr) {
          // Redis died mid-retry: keep a named in-memory dead letter
          // instead of silently losing the job.
          console.error(`[queue] job ${job.type} requeue failed, dead-lettered in memory:`,
            requeueErr instanceof Error ? requeueErr.message : String(requeueErr));
          this.pushDead(job, arabicDiagnosticError(`مهمة ${job.type}`));
        }
      } else {
        console.error(`[queue] job ${job.type} dead-lettered:`, e instanceof Error ? e.message : String(e));
        this.pushDead(job, arabicDiagnosticError(`مهمة ${job.type}`));
        try { await this.producer.command('LPUSH', `${this.listKey}:dlq`, JSON.stringify(job)); } catch { /* in-memory copy kept */ }
      }
    }
  }
  async drain(): Promise<void> {
    // Redis mode: drain = list empty (best-effort, for tests/ops).
    for (let i = 0; i < 100; i++) {
      const len = await this.producer.command('LLEN', this.listKey).catch(() => 0);
      if (len === 0 && this.inflight === 0) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  deadLetters() { return [...this.dead]; }
  close(): void {
    this.stopped = true;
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
  shared = cfg.redisEnabled && cfg.redisUrl
    ? new RedisQueue(cfg.redisUrl, 'dn:queue:jobs', cfg.queueConcurrency)
    : new InProcessQueue(cfg.queueConcurrency);
  return shared;
}
