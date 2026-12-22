// Reliability gate 9 (2026-12-21) — shared operational seams:
// external alerting that does NOT depend on the (possibly dead)
// database, ops outcome metrics, lock heartbeat/fencing context,
// deduped owner-notification inserts, and bounded env parsing.
//
// Everything here defaults OFF / inert: the external alert channel
// sends nothing until the owner enables OPS_ALERT_WEBHOOK_ENABLED
// with an https OPS_ALERT_WEBHOOK_URL (or the pre-existing
// BACKUP_ALERT_WEBHOOK_* pair, which now also covers scheduler /
// watchdog / unhandled-rejection alerts). No real alert is sent by
// importing or testing this module.
import { parseOpsBool } from './env-bool';
import { isLocalDevEnv } from './prod-env';
import {
  fetchPinnedPublicUrl,
  isLoopbackHostLiteral,
  isPublicHostLiteral,
  type DnsLookupFn,
} from './ssrf-guard';
import { redactLogString } from './observability';

// ---------------------------------------------------------------------------
// Ops outcome metrics (P2-2): last success/failure + counters for the
// surfaces that previously existed only in short-lived logs. Per
// process, reset on restart (process uptime is exported alongside so
// a scrape can tell a fresh process from a quiet one); ages are null
// when the surface has not run yet — unmeasured is never faked as 0.
// ---------------------------------------------------------------------------
export type OpsSurface =
  | 'scheduler'
  | 'mail'
  | 'push'
  | 'whatsapp'
  | 'watchdog'
  | 'unhandled_rejection';

interface OpsState {
  successTotal: number;
  failureTotal: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
}
const opsState = new Map<OpsSurface, OpsState>();
function opsEntry(surface: OpsSurface): OpsState {
  let s = opsState.get(surface);
  if (!s) {
    s = {
      successTotal: 0,
      failureTotal: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
    };
    opsState.set(surface, s);
  }
  return s;
}
export function recordOpsOutcome(
  surface: OpsSurface,
  ok: boolean,
  nowMs: number = Date.now(),
): void {
  const s = opsEntry(surface);
  if (ok) {
    s.successTotal += 1;
    s.lastSuccessAt = nowMs;
  } else {
    s.failureTotal += 1;
    s.lastFailureAt = nowMs;
  }
}
export function opsMetricsSnapshot(
  surface: OpsSurface,
  nowMs: number = Date.now(),
): Record<string, number | null> {
  const s = opsState.get(surface);
  const age = (at: number | null | undefined): number | null =>
    at === null || at === undefined
      ? null
      : Math.max(0, Math.floor((nowMs - at) / 1000));
  return {
    success_total: s?.successTotal ?? 0,
    failure_total: s?.failureTotal ?? 0,
    last_success_age_seconds: age(s?.lastSuccessAt),
    last_failure_age_seconds: age(s?.lastFailureAt),
  };
}
export function resetOpsMetricsForTest(): void {
  opsState.clear();
}

// ---------------------------------------------------------------------------
// Boot-leader visibility (P2-6): /health and /health/ready report
// whether this replica ran the boot heals or is serving while
// another replica does, so the two states are distinguishable by a
// probe instead of identical green.
// ---------------------------------------------------------------------------
export type BootLeaderState = 'unknown' | 'leader' | 'non-leader' | 'gate-off';
let bootLeaderState: BootLeaderState = 'unknown';
export function setBootLeaderState(state: BootLeaderState): void {
  bootLeaderState = state;
}
export function getBootLeaderState(): BootLeaderState {
  return bootLeaderState;
}

// ---------------------------------------------------------------------------
// External alert channel (P1-2): DB-independent webhook, OFF by
// default. Payload is an allowlist (type/dedupe/reasonCode/time) —
// no error text, ids, env values or secrets ever leave. Deduped
// in-process (24h on success, 15m retry on failure, in-flight
// coalesced) mirroring dispatchBackupAlert; per-replica repeats are
// bounded and documented, the in-app bell dedupes in DB.
// ---------------------------------------------------------------------------
export interface ExternalAlertEvent {
  type: string;
  dedupeKey: string;
  reasonCode?: string;
}
export type ExternalAlertResult = 'disabled' | 'sent' | 'failed' | 'deduped';

export function externalAlertConfig(
  env: Record<string, string | undefined> = process.env,
): { enabled: boolean; url: string | null } {
  // P2-8 pair integrity: a pair is used whole or not at all. The
  // old shape mixed OPS URL with BACKUP enable (backup alerts went
  // to the OPS endpoint) and accepted credential/internal URLs
  // that the pinned-SSRF sender then refused silently per alert.
  // OPS pair wins when its ENABLED flag is set at all; otherwise
  // the pre-existing BACKUP pair. OFF stays OFF.
  const opsEnabled = parseOpsBool(env.OPS_ALERT_WEBHOOK_ENABLED);
  const backupEnabled = parseOpsBool(env.BACKUP_ALERT_WEBHOOK_ENABLED);
  const useOps = opsEnabled.state === 'value';
  const enabled = useOps
    ? opsEnabled.value
    : backupEnabled.state === 'value' && backupEnabled.value;
  const url = (
    (useOps ? env.OPS_ALERT_WEBHOOK_URL : env.BACKUP_ALERT_WEBHOOK_URL) ?? ''
  ).trim();
  if (!enabled || !url) return { enabled: false, url: null };
  try {
    const u = new URL(url);
    const loopbackOk = isLocalDevEnv(env) && isLoopbackHostLiteral(u.hostname);
    if (u.protocol !== 'https:' && !loopbackOk)
      return { enabled: false, url: null };
    if (u.username || u.password) return { enabled: false, url: null };
    if (!loopbackOk && !isPublicHostLiteral(u.hostname))
      return { enabled: false, url: null };
  } catch {
    return { enabled: false, url: null };
  }
  return { enabled: true, url };
}

const externalDedupe = new Map<string, { at: number; ok: boolean }>();
const externalInFlight = new Set<string>();
export function clearExternalAlertDedupeForTest(): void {
  externalDedupe.clear();
  externalInFlight.clear();
}

export async function dispatchExternalAlert(
  event: ExternalAlertEvent,
  opts: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    lookupFn?: DnsLookupFn;
    timeoutMs?: number;
    nowMs?: number;
  } = {},
): Promise<ExternalAlertResult> {
  const cfg = externalAlertConfig(opts.env ?? process.env);
  if (!cfg.enabled || !cfg.url) return 'disabled';
  const type = /^[a-z][a-z0-9_.-]{0,63}$/.test(event.type)
    ? event.type
    : 'ops_alert';
  const dedupeId = `${type}:${String(event.dedupeKey).slice(0, 160)}`;
  const nowMs = opts.nowMs ?? Date.now();
  for (const [k, v] of externalDedupe) {
    if (nowMs - v.at >= 24 * 3600_000) externalDedupe.delete(k);
  }
  const prior = externalDedupe.get(dedupeId);
  if (prior && nowMs - prior.at < (prior.ok ? 24 * 3600_000 : 15 * 60_000))
    return 'deduped';
  if (externalInFlight.has(dedupeId)) return 'deduped';
  externalInFlight.add(dedupeId);
  const payload = JSON.stringify({
    type,
    dedupeKey: String(event.dedupeKey).slice(0, 160),
    reasonCode: event.reasonCode ? String(event.reasonCode).slice(0, 80) : null,
    at: new Date(nowMs).toISOString(),
  });
  let ok = false;
  try {
    if (opts.fetchFn) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 5000);
      try {
        const res = await opts.fetchFn(cfg.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          signal: ctrl.signal,
          redirect: 'error',
        });
        ok = res.ok;
      } finally {
        clearTimeout(timer);
      }
    } else {
      let host = '';
      try {
        host = new URL(cfg.url).hostname;
      } catch {
        host = '';
      }
      const res = await fetchPinnedPublicUrl(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        timeoutMs: opts.timeoutMs ?? 5000,
        maxBytes: 64 * 1024,
        allowLoopback:
          isLocalDevEnv(opts.env ?? process.env) && isLoopbackHostLiteral(host),
        lookupFn: opts.lookupFn,
      });
      ok = res.ok;
    }
  } catch (e) {
    console.error(
      `[external-alert ${type}] delivery failed:`,
      redactLogString(e instanceof Error ? e.message : String(e)),
    );
    ok = false;
  } finally {
    externalInFlight.delete(dedupeId);
    externalDedupe.set(dedupeId, { at: nowMs, ok });
  }
  return ok ? 'sent' : 'failed';
}

// ---------------------------------------------------------------------------
// Lock heartbeat + fencing context (P1-1). One implementation for the
// dedicated leader lock, the pooled scheduler lock and the boot
// leader: a periodic probe on the LOCK connection; the first probe
// failure marks the holder stale and aborts the context. Commit
// points call assertCurrent() (cheap, local) or verifyCurrent()
// (round-trip: lock connection alive AND fencing token still ours).
// ---------------------------------------------------------------------------
export interface FencingContext {
  fencingToken: number | null;
  isCurrent(): boolean;
  assertCurrent(): void;
  verifyCurrent(): Promise<void>;
  signal: AbortSignal;
  stop(): void;
}
/** Minimal guard threaded into exclusive-task loops (P1-2):
 *  commit points call assertCurrent() so a holder that lost its
 *  lock mid-run stops BEFORE the next claim/notify instead of
 *  duplicating the replica that took over. */
export interface FencingGuard {
  assertCurrent(): void;
  isCurrent(): boolean;
}
export type LockQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

export function resolveHeartbeatMs(
  raw: string | undefined,
  fallback = 15_000,
): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(120_000, Math.max(1000, Math.floor(n)));
}

export function createFencingContext(opts: {
  name: string;
  fencingToken: number | null;
  query: LockQueryFn;
  heartbeatMs?: number;
  onLost?: () => void;
}): FencingContext {
  const ac = new AbortController();
  let current = true;
  let stopped = false;
  const lose = (why: string) => {
    if (!current) return;
    current = false;
    ac.abort(new Error(`lock ${opts.name} lost (${why})`));
    console.error(
      `[lock ${opts.name}] heartbeat lost (${why}) — holder is stale, aborting context`,
    );
    try {
      opts.onLost?.();
    } catch {
      /* alerting must never throw into the holder */
    }
  };
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const timer =
    heartbeatMs > 0
      ? setInterval(() => {
          void opts
            .query('SELECT 1 AS ok')
            .then((r) => {
              if (!r.rows?.length) throw new Error('empty heartbeat');
            })
            .catch(() => lose('heartbeat'));
        }, heartbeatMs)
      : null;
  timer?.unref?.();
  return {
    fencingToken: opts.fencingToken,
    isCurrent: () => current,
    assertCurrent: () => {
      if (!current) throw new Error(`lock ${opts.name} lost`);
    },
    verifyCurrent: async () => {
      if (!current) throw new Error(`lock ${opts.name} lost`);
      try {
        if (opts.fencingToken !== null) {
          const r = await opts.query(
            'SELECT token FROM scheduler_fencing_tokens WHERE name = $1',
            [opts.name],
          );
          const tok = Number(r.rows?.[0]?.token);
          if (!Number.isFinite(tok) || tok !== opts.fencingToken) {
            lose('fencing-token-superseded');
            throw new Error(`lock ${opts.name} lost (fencing token)`);
          }
        } else {
          const r = await opts.query('SELECT 1 AS ok');
          if (!r.rows?.length) throw new Error('empty verify');
        }
      } catch (e) {
        if (!current) throw e;
        lose('verify');
        throw new Error(`lock ${opts.name} lost (verify failed)`);
      }
    },
    signal: ac.signal,
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}

/** Bump + read the fencing token for a lock acquisition. Null when
 *  the table is not migrated yet (heartbeat still guards). */
export async function bumpFencingToken(
  query: LockQueryFn,
  name: string,
): Promise<number | null> {
  try {
    const fr = await query(
      `INSERT INTO scheduler_fencing_tokens (name, token, "updatedAt")
       VALUES ($1, 1, now())
       ON CONFLICT (name) DO UPDATE
         SET token = scheduler_fencing_tokens.token + 1, "updatedAt" = now()
       RETURNING token`,
      [name],
    );
    const tok = Number(fr.rows?.[0]?.token);
    return Number.isFinite(tok) && tok > 0 ? tok : null;
  } catch {
    return null;
  }
}

/** Inert context for unlocked (local dev / concurrent-safe) runs. */
export function unlockedFencingContext(): FencingContext {
  const ac = new AbortController();
  return {
    fencingToken: null,
    isCurrent: () => true,
    assertCurrent: () => undefined,
    verifyCurrent: () => Promise.resolve(),
    signal: ac.signal,
    stop: () => undefined,
  };
}

// ---------------------------------------------------------------------------
// Deduped owner notification insert (P2-10): one atomic
// INSERT ... ON CONFLICT DO NOTHING against the partial unique
// index (userId, type, dedupeKey, dedupeWindow) from
// migrations/reliability7-20261221.sql. The weekly dedupe window
// bounds dedupe lifetime — a key reused after the window alerts
// again instead of being swallowed forever. Pre-migration (index
// absent, 42P10) falls back to the old check-then-insert so code
// deployed ahead of the migration still notifies.
// Returns true when a row was inserted (caller may push).
// ---------------------------------------------------------------------------
export const DEDUPE_WINDOW_MS = 7 * 24 * 3600_000;
export function dedupeWindowFor(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / DEDUPE_WINDOW_MS);
}
export async function insertDedupedNotification(
  query: LockQueryFn,
  n: {
    userId: string;
    type: string;
    titleAr: string;
    bodyAr: string;
    dedupeKey: string;
    nowMs?: number;
  },
): Promise<boolean> {
  const data = JSON.stringify({
    dedupeKey: n.dedupeKey,
    dedupeWindow: dedupeWindowFor(n.nowMs),
  });
  try {
    const r = await query(
      `INSERT INTO notifications ("userId", type, "titleAr", "bodyAr", data)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT ("userId", type, (data->>'dedupeKey'), (data->>'dedupeWindow'))
         WHERE data->>'dedupeKey' IS NOT NULL AND data->>'dedupeWindow' IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [n.userId, n.type, n.titleAr, n.bodyAr, data],
    );
    return (r.rows?.length ?? 0) > 0;
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code !== '42P10') throw e;
    const dup = await query(
      `SELECT 1 FROM notifications
        WHERE "userId" = $1 AND type = $2 AND data->>'dedupeKey' = $3
          AND "createdAt" > now() - interval '7 days' LIMIT 1`,
      [n.userId, n.type, n.dedupeKey],
    );
    if (dup.rows?.length) return false;
    await query(
      `INSERT INTO notifications ("userId", type, "titleAr", "bodyAr", data)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [n.userId, n.type, n.titleAr, n.bodyAr, data],
    );
    return true;
  }
}

// ---------------------------------------------------------------------------
// Bounded env numbers (P2-4 mail caps, P1-6 drain budget): invalid /
// non-positive falls back to the default (never to "unlimited" or
// "refuse everything"), above-ceiling clamps to the ceiling.
// ---------------------------------------------------------------------------
export function sanitizeBoundedInt(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}
/** Graceful-shutdown drain budget: long enough for a sweep/backup
 *  checkpoint to settle, below typical platform SIGKILL grace.
 *  SHUTDOWN_DRAIN_TIMEOUT_MS, default 25s, clamp 1s..110s. */
export function resolveDrainTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const n = sanitizeBoundedInt(env.SHUTDOWN_DRAIN_TIMEOUT_MS, 25_000, 110_000);
  return Math.max(1000, n);
}
