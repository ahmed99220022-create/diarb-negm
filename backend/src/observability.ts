// Ultimate-infra: free observability with zero new dependencies.
//
// Before this, a live 500 left only `[http-500] METHOD url` + stack in
// Railway logs (kept days only on the free plan), with no way to tie a
// user's complaint to a log line, no slow-request trace, and no counters
// an uptime probe could read. This module adds, in-process only:
//   - X-Request-Id on every response (honours a sane inbound id so a
//     client/proxy trace survives; otherwise a fresh UUID). The id is
//     also attached to the request for the exception filter's log line.
//   - One structured JSON log line for slow requests (>= SLOW_MS,
//     default 2000, env SLOW_REQUEST_MS) — method, path (no query: it
//     can carry tokens/codes), status, ms, requestId. Never bodies,
//     headers, IPs, or user ids.
//   - Counters since boot (requests, 5xx, slow, by status class) +
//     uptime/memory snapshot, exposed via /health for free monitors.
// Counters reset on deploy/restart by design — they answer "is this
// instance healthy right now", not billing/history questions.
import { randomUUID } from 'crypto';

/** Bounded parse: Infinity/huge used to disable slow-request
 *  logging silently; NaN/negative fell through inconsistently.
 *  Valid range 100ms..60s, anything else = the 2000ms default.
 *  No external exporter exists (no OTEL/Sentry/metrics flag):
 *  counters are per-instance and reset on restart by design. */
export function parseSlowRequestMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 2000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 100 || n > 60_000) return 2000;
  return Math.floor(n);
}
export const SLOW_REQUEST_MS = parseSlowRequestMs(process.env.SLOW_REQUEST_MS);

const startedAt = Date.now();
const counters = {
  requests: 0,
  errors5xx: 0,
  slow: 0,
  byClass: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 },
};

/** Inbound ids are echoed into logs/headers — accept only a tight,
 *  bounded charset so a caller cannot inject log lines or bloat. */
export function saneRequestId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return /^[A-Za-z0-9._-]{8,64}$/.test(id) ? id : null;
}

export function observabilitySnapshot() {
  const mem = process.memoryUsage();
  return {
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    requests: counters.requests,
    errors5xx: counters.errors5xx,
    slowRequests: counters.slow,
    byClass: { ...counters.byClass },
    memoryRssMb: Math.round(mem.rss / 1024 / 1024),
    memoryHeapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
  };
}

/** Test hook: counters are module state. */
export function resetObservabilityForTest() {
  counters.requests = 0;
  counters.errors5xx = 0;
  counters.slow = 0;
  counters.byClass = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
}

export function observabilityMiddleware() {
  return (req: any, res: any, next: () => void) => {
    const requestId = saneRequestId(req.headers?.['x-request-id']) ?? randomUUID();
    req.requestId = requestId;
    res.setHeader?.('X-Request-Id', requestId);
    const t0 = Date.now();
    let counted = false;
    const finish = () => {
      if (counted) return;
      counted = true;
      const ms = Date.now() - t0;
      const status = Number(res.statusCode ?? 0);
      counters.requests += 1;
      const cls = status >= 200 && status < 300 ? '2xx'
        : status >= 300 && status < 400 ? '3xx'
        : status >= 400 && status < 500 ? '4xx'
        : status >= 500 && status < 600 ? '5xx' : 'other';
      counters.byClass[cls] += 1;
      if (status >= 500) counters.errors5xx += 1;
      if (ms >= SLOW_REQUEST_MS) {
        counters.slow += 1;
        // Path only, never the query string (may carry codes/tokens).
        const path = String(req.path ?? req.url ?? '').split('?')[0];
        console.warn('[slow-request]', JSON.stringify({
          requestId, method: req.method, path, status, ms,
        }));
      }
    };
    res.once?.('finish', finish);
    res.once?.('close', finish);
    next();
  };
}
