// D-2 (Phase 4): global per-process SSE admission ceiling.
//
// Before this, the only bound was 5 streams/user — N users x 5
// tabs could hold unbounded sockets, heartbeat timers and stream
// entries in the single API process, so a reconnect storm or a
// popular hour degraded the whole API instead of shedding the
// excess realtime connects (slow polling already covers the gap).
//
// REALTIME_SSE_MAX_CONNECTIONS tunes the ceiling per process
// (read once at RealtimeService construction = boot; restart to
// change). Unset/invalid/non-positive falls back to the safe
// default — never to "unlimited" — and anything above the hard
// ceiling clamps to it, mirroring GLOBAL_RATE_LIMIT_* in
// rate-limit-window.ts. assertProductionConfig (prod-env.ts)
// additionally refuses to boot production-like with an invalid or
// above-ceiling value, so a harness value cannot ride into prod.
//
// Default 1,000 (capacity P2-8, was 5,000 x 256KiB buffered =
// ~1.25GiB worst case, above a free-plan process): one API process
// also serves REST + the DB pool; each SSE stream costs a socket, a
// Subject and a 25s heartbeat timer. 1k held streams x 64KiB
// buffered bounds worst-case socket buffering at 62.5MiB, far above
// today's traffic; raise via env when replicas/memory allow. Ceiling 50,000 matches
// the design doc's per-node gateway target
// (docs/realtime-gateway-scale-design.md §3 stage C) — beyond
// that the answer is more replicas/gateway nodes, each with its
// own per-process ceiling, not a bigger number here. This is a
// per-process bound only: N replicas admit N x ceiling in total.
export const REALTIME_SSE_MAX_CONNECTIONS_DEFAULT = 1_000;
export const REALTIME_SSE_MAX_CONNECTIONS_CEILING = 50_000;
/** Per-user stream cap (tabs/devices); the 6th evicts the oldest.
 *  Unchanged by D-2 — named here so admission and eviction share
 *  one number. */
export const REALTIME_SSE_PER_USER_MAX = 5;

/** Shed response backoff: Retry-After is jittered server-side in
 *  [15s, 30s] so a shed crowd does not reconnect in lockstep.
 *  The client honours it (dnRtConnect) and slow polling covers
 *  the gap; the floor is above the client's 5s connect-check
 *  interval so shed tabs stay parked instead of hammering. */
export const REALTIME_SSE_RETRY_AFTER_MIN_SECONDS = 15;
export const REALTIME_SSE_RETRY_AFTER_MAX_SECONDS = 30;

export function realtimeSseRetryAfterSeconds(
  random: () => number = Math.random,
): number {
  const span =
    REALTIME_SSE_RETRY_AFTER_MAX_SECONDS -
    REALTIME_SSE_RETRY_AFTER_MIN_SECONDS +
    1;
  const r = Math.min(0.999999, Math.max(0, random()));
  return REALTIME_SSE_RETRY_AFTER_MIN_SECONDS + Math.floor(r * span);
}

/** Resolve REALTIME_SSE_MAX_CONNECTIONS from env into an effective
 *  ceiling, always within [1, hard ceiling]. */
export function resolveRealtimeSseMaxConnections(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.REALTIME_SSE_MAX_CONNECTIONS;
  if (raw === undefined || raw.trim() === '') {
    return REALTIME_SSE_MAX_CONNECTIONS_DEFAULT;
  }
  const n = Number(raw);
  if (Number.isNaN(n) || n <= 0) {
    return REALTIME_SSE_MAX_CONNECTIONS_DEFAULT;
  }
  // Infinity (incl. 1e999) clamps to the ceiling, never disables.
  return Math.min(
    REALTIME_SSE_MAX_CONNECTIONS_CEILING,
    Math.max(1, Math.floor(n)),
  );
}

// Fix E (slow-consumer backpressure): admission caps bound the
// connection COUNT, not the bytes buffered for a client that stops
// reading. Before this, emit() was a synchronous subj.next() into
// Nest's SSE writer with no writableLength check, so a stalled tab
// under an event flood grew Node's socket buffer unboundedly.
// Now each connection has a bounded coalescing queue in front of
// the socket: signals are invalidation hints ({kind,tag,at}), so
// duplicates coalesce by kind+tag and overflow drops are safe
// (slow polling + refetch-on-signal cover the gap). Writing pauses
// above the high-water mark; a consumer still buffered past the
// hard cap (or queued past the grace window) is closed as a slow
// consumer ('evicted' terminal event — the tab parks 5 min and
// polling covers it) instead of buffering forever. Healthy
// consumers never queue: delivery stays synchronous.
export const REALTIME_SSE_QUEUE_MAX_EVENTS = 128;
export const REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT = 65_536; // 64 KiB
export const REALTIME_SSE_MAX_BUFFERED_BYTES_MIN = 16_384;
export const REALTIME_SSE_MAX_BUFFERED_BYTES_MAX = 4_194_304; // 4 MiB
/** Queued-but-undeliverable for this long = slow consumer, close. */
export const REALTIME_SSE_SLOW_CONSUMER_GRACE_MS = 10_000;

/** Resolve REALTIME_SSE_MAX_BUFFERED_BYTES (per-connection socket
 *  buffer hard cap), always within [MIN, MAX]; invalid = default,
 *  never unlimited. */
export function resolveRealtimeSseMaxBufferedBytes(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.REALTIME_SSE_MAX_BUFFERED_BYTES;
  if (raw === undefined || raw.trim() === '') {
    return REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT;
  }
  const n = Number(raw);
  if (Number.isNaN(n) || n <= 0) {
    return REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT;
  }
  return Math.min(
    REALTIME_SSE_MAX_BUFFERED_BYTES_MAX,
    Math.max(REALTIME_SSE_MAX_BUFFERED_BYTES_MIN, Math.floor(n)),
  );
}

/** Thrown by RealtimeService.stream() when the global ceiling is
 *  full and admitting would grow the total. The controller maps
 *  it to 503 + Retry-After; no stream is registered for the shed
 *  connect and existing streams are untouched. Carries no user
 *  identity — safe to log/return as-is. */
export class RealtimeCapacityError extends Error {
  readonly code = 'sse-capacity';
  constructor(readonly retryAfterSeconds: number) {
    super('realtime SSE capacity reached');
    this.name = 'RealtimeCapacityError';
  }
}
