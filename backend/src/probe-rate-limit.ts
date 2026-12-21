// Coverage-card P2-13 (2026-12-21): outbound probe endpoints
// (expansion test, card test-connection, hosting switch health
// check) each hold a server-side connection for up to ~10s to a
// caller-chosen host. The global rate limit alone let a stolen
// owner session scan/flood public hosts through the server.
// Per-actor in-process bucket: 15 probes/minute per probe kind.
// In-process is honest scope: multi-instance multiplies the cap
// by instance count, still orders below the global ceiling.
import { HttpException, HttpStatus } from '@nestjs/common';

const buckets = new Map<string, number[]>();
export const PROBE_RATE_LIMIT = 15;
export const PROBE_RATE_WINDOW_MS = 60_000;

export function assertProbeRateLimit(
  kind: string,
  actorId: string,
  now: number = Date.now(),
): void {
  const key = `${kind}:${actorId || 'unknown'}`;
  const hits = (buckets.get(key) ?? []).filter(
    (t) => now - t < PROBE_RATE_WINDOW_MS,
  );
  if (hits.length >= PROBE_RATE_LIMIT) {
    buckets.set(key, hits);
    throw new HttpException(
      'اختبارات اتصال كتير في وقت قصير — استنى دقيقة وحاول تاني',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 1000) {
    for (const [k, v] of buckets) {
      if (!v.some((t) => now - t < PROBE_RATE_WINDOW_MS)) buckets.delete(k);
    }
  }
}
