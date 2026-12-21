// SSE fan-out bus. Default OFF: RealtimeService delivers only to
// streams held by this process (correct for one instance). With
// SCALE_SSE_REDIS=true every emit is also published to Redis and
// every replica delivers events published by the others, so a
// notification created on replica A reaches a tab connected to
// replica B. Origin instance id rides along; a replica ignores
// its own echo (it already delivered locally) — no double events.
//
// Payload discipline is unchanged: {kind, tag, at} only, never
// titles/bodies/phone numbers (see push.module.ts header).
import { createHmac, timingSafeEqual } from 'crypto';
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';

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

export interface BusEvent {
  userId: string;
  kind: string;
  tag?: string | null;
  at: number;
  origin: string;
  /** HMAC-SHA256 hex over the canonical fields (notify-extra
   *  P2-9). Required for control kinds (kind starting '__'). */
  sig?: string;
  /** Coverage P2-15: per-event nonce — signed, deduped on
   *  receipt, so a captured control event cannot replay. */
  nonce?: string;
}

/** Bus signing secret: dedicated env, else the JWT secret (always
 *  set in production, domain-separated by the prefix below). Null
 *  when neither is configured — control kinds then fail closed. */
export function busSigningSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dedicated = (env.SCALE_BUS_HMAC_SECRET ?? '').trim();
  if (dedicated) return dedicated;
  const jwt = (env.JWT_SECRET ?? '').trim();
  return jwt || null;
}

export function signBusEvent(
  event: Omit<BusEvent, 'sig'>,
  secret: string,
): string {
  const canonical = [
    'dn-bus-v1',
    event.userId,
    event.kind,
    event.tag ?? '',
    String(event.at),
    event.origin,
    event.nonce ?? '',
  ].join('\n');
  return createHmac('sha256', secret).update(canonical).digest('hex');
}

export function verifyBusEvent(
  event: BusEvent,
  secret: string | null,
): boolean {
  // Ordinary notification signals are hints (a spoof only causes a
  // spurious refresh) and stay accepted unsigned for compatibility.
  // Control kinds ('__revoke', '__revoke-session', '__invalidate')
  // MUST carry a valid signature — anyone able to PUBLISH to a
  // shared Redis must not cut another user's SSE stream.
  // Freshness for every kind: a captured frame (control or
  // ordinary) older than 5 minutes, or from the future beyond
  // clock skew, is a replay — drop it.
  if (
    typeof event.at !== 'number' ||
    Date.now() - event.at > 5 * 60_000 ||
    event.at - Date.now() > 60_000
  )
    return false;
  if (!event.kind.startsWith('__')) {
    // Ordinary hints: unsigned accepted only for rolling-deploy
    // compatibility; a present signature must verify.
    if (!event.sig) return true;
    if (!secret) return false;
  }
  if (!secret || typeof event.sig !== 'string' || !event.sig) return false;
  const expected = signBusEvent(event, secret);
  const a = Buffer.from(expected);
  const b = Buffer.from(event.sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface EventBus {
  publish(event: Omit<BusEvent, 'origin'>): Promise<void>;
  /** Start receiving events from OTHER instances. */
  subscribe(handler: (event: BusEvent) => void): Promise<void>;
  close(): void;
}

export class InProcessEventBus implements EventBus {
  private handlers: Array<(e: BusEvent) => void> = [];
  constructor(private instanceId = 'local') {}
  publish(event: Omit<BusEvent, 'origin'>): Promise<void> {
    return settled(() => {
      const full = { ...event, origin: this.instanceId };
      for (const h of this.handlers) h(full);
    });
  }
  subscribe(handler: (event: BusEvent) => void): Promise<void> {
    return settled(() => {
      // Gap 2026-12-17: subscribing the same handler twice used to
      // deliver every event twice (duplicate notifications).
      if (!this.handlers.includes(handler)) this.handlers.push(handler);
    });
  }
  close(): void {
    this.handlers = [];
  }
}

export const SSE_CHANNEL = 'dn:sse:events';

export class RedisEventBus implements EventBus {
  private seenNonces = new Map<string, number>();
  private resubscribeAttempt = 0;
  private pub: RedisRespClient;
  private sub: RedisRespClient | null = null;
  private handler: ((event: BusEvent) => void) | null = null;
  private closedBus = false;
  private resubscribeTimer: NodeJS.Timeout | null = null;
  constructor(
    private redisUrl: string,
    private instanceId: string,
    private channel = SSE_CHANNEL,
    private resubscribeDelayMs = 1000,
  ) {
    this.pub = new RedisRespClient({ url: redisUrl });
  }
  async publish(event: Omit<BusEvent, 'origin'>): Promise<void> {
    try {
      const full: BusEvent = {
        ...event,
        origin: this.instanceId,
        nonce:
          event.nonce ??
          `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`,
      };
      const secret = busSigningSecret();
      if (secret) full.sig = signBusEvent(full, secret);
      await this.pub.command('PUBLISH', this.channel, JSON.stringify(full));
    } catch {
      /* local delivery already happened; bus is best-effort */
    }
  }
  async subscribe(handler: (event: BusEvent) => void): Promise<void> {
    this.handler = handler;
    await this.connectSub();
  }
  private async connectSub(): Promise<void> {
    const handler = this.handler;
    if (!handler || this.closedBus) return;
    this.sub?.close();
    this.sub = new RedisRespClient({
      url: this.redisUrl,
      commandTimeoutMs: 0,
      // Redis restart / socket drop: resubscribe with backoff.
      // Without this, cross-replica SSE died silently until the
      // process restarted (local delivery kept working, masking it).
      onUnexpectedClose: () => this.scheduleResubscribe(),
    });
    try {
      await this.sub.subscribe(this.channel, (_ch, message) => {
        this.resubscribeAttempt = 0;
        try {
          const event = JSON.parse(message) as BusEvent;
          if (!event || event.origin === this.instanceId) return;
          // Bounded shape: anyone able to PUBLISH to the channel
          // (shared Redis, other app) must not inject unbounded
          // strings into SSE frames / stream-close reasons.
          if (
            typeof event.userId !== 'string' ||
            !event.userId ||
            event.userId.length > 128
          )
            return;
          if (
            typeof event.kind !== 'string' ||
            !event.kind ||
            event.kind.length > 64
          )
            return;
          if (
            event.tag !== undefined &&
            event.tag !== null &&
            (typeof event.tag !== 'string' || event.tag.length > 256)
          )
            return;
          if (typeof event.at !== 'number' || !Number.isFinite(event.at))
            return;
          if (!verifyBusEvent(event, busSigningSecret())) return;
          if (event.nonce) {
            const nowMs = Date.now();
            if (this.seenNonces.has(event.nonce)) return;
            this.seenNonces.set(event.nonce, nowMs);
            if (this.seenNonces.size > 10000) {
              for (const [k, t] of this.seenNonces)
                if (nowMs - t > 10 * 60_000) this.seenNonces.delete(k);
              if (this.seenNonces.size > 10000) this.seenNonces.clear();
            }
          }
          handler(event);
        } catch {
          /* malformed frame: drop */
        }
      });
    } catch {
      this.scheduleResubscribe();
    }
  }
  private scheduleResubscribe(): void {
    if (this.closedBus || this.resubscribeTimer) return;
    // Coverage P2-15: exponential backoff + jitter — a Redis
    // restart must not get a thundering herd of 1s resubscribes.
    const backoff = Math.min(
      30000,
      this.resubscribeDelayMs * 2 ** this.resubscribeAttempt,
    );
    this.resubscribeAttempt = Math.min(this.resubscribeAttempt + 1, 6);
    const delay = backoff * (0.5 + Math.random());
    this.resubscribeTimer = setTimeout(() => {
      this.resubscribeTimer = null;
      void this.connectSub();
    }, delay);
    this.resubscribeTimer.unref?.();
  }
  close(): void {
    this.closedBus = true;
    if (this.resubscribeTimer) clearTimeout(this.resubscribeTimer);
    this.pub.close();
    this.sub?.close();
  }
}

/** Bus per env flags, or null when SSE-over-Redis is off. */
export function eventBusFromEnv(): EventBus | null {
  const cfg = resolveScaleConfig();
  if (!cfg.sseRedis || !cfg.redisUrl) return null;
  return new RedisEventBus(cfg.redisUrl, cfg.instanceId);
}

/** Phase6 Team C — cross-instance cache invalidation rides the same
 *  bus (kind '__invalidate', userId '__system', tag = which cache).
 *  Before this, a mutation cleared only the local replica's public-
 *  response cache (other replicas served up to 30-300s stale) and an
 *  owner tier-price update left other replicas pricing from a 5-min
 *  in-process cache. RealtimeService ignores this kind (never a
 *  user signal); origin echo suppression means the mutating replica
 *  does not re-clear itself. */
export const INVALIDATE_KIND = '__invalidate';
export const INVALIDATE_PUBLIC_CACHE = 'public-cache';
export const INVALIDATE_TIERS = 'subscription-tiers';

let sharedBus: EventBus | null | undefined;
/** One bus per process for invalidation publishers/subscribers
 *  (RealtimeService keeps its own SSE bus instance). Null when
 *  SCALE_SSE_REDIS is off — invalidation stays local, as before. */
export function sharedEventBus(): EventBus | null {
  if (sharedBus === undefined) sharedBus = eventBusFromEnv();
  return sharedBus;
}

export function publishInvalidation(tag: string): void {
  const bus = sharedEventBus();
  if (!bus) return;
  void bus
    .publish({ userId: '__system', kind: INVALIDATE_KIND, tag, at: Date.now() })
    .catch(() => undefined);
}
