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
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';

export interface BusEvent {
  userId: string;
  kind: string;
  tag?: string | null;
  at: number;
  origin: string;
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
  async publish(event: Omit<BusEvent, 'origin'>): Promise<void> {
    const full = { ...event, origin: this.instanceId };
    for (const h of this.handlers) h(full);
  }
  async subscribe(handler: (event: BusEvent) => void): Promise<void> {
    this.handlers.push(handler);
  }
  close(): void { this.handlers = []; }
}

export const SSE_CHANNEL = 'dn:sse:events';

export class RedisEventBus implements EventBus {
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
      await this.pub.command('PUBLISH', this.channel,
        JSON.stringify({ ...event, origin: this.instanceId }));
    } catch { /* local delivery already happened; bus is best-effort */ }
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
      url: this.redisUrl, commandTimeoutMs: 0,
      // Redis restart / socket drop: resubscribe with backoff.
      // Without this, cross-replica SSE died silently until the
      // process restarted (local delivery kept working, masking it).
      onUnexpectedClose: () => this.scheduleResubscribe(),
    });
    try {
      await this.sub.subscribe(this.channel, (_ch, message) => {
        try {
          const event = JSON.parse(message) as BusEvent;
          if (!event || event.origin === this.instanceId) return;
          // Bounded shape: anyone able to PUBLISH to the channel
          // (shared Redis, other app) must not inject unbounded
          // strings into SSE frames / stream-close reasons.
          if (typeof event.userId !== 'string' || !event.userId || event.userId.length > 128) return;
          if (typeof event.kind !== 'string' || !event.kind || event.kind.length > 64) return;
          if (event.tag !== undefined && event.tag !== null
            && (typeof event.tag !== 'string' || event.tag.length > 256)) return;
          if (typeof event.at !== 'number' || !Number.isFinite(event.at)) return;
          handler(event);
        } catch { /* malformed frame: drop */ }
      });
    } catch {
      this.scheduleResubscribe();
    }
  }
  private scheduleResubscribe(): void {
    if (this.closedBus || this.resubscribeTimer) return;
    this.resubscribeTimer = setTimeout(() => {
      this.resubscribeTimer = null;
      void this.connectSub();
    }, this.resubscribeDelayMs);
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
