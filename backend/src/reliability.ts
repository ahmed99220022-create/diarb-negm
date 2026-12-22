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
const opsState = new Map<string, OpsState>();
const OPS_LABEL_CAP = 256;
function opsKey(surface: OpsSurface, label?: string): string {
  if (!label) return surface;
  const clean = String(label)
    .replace(/[^a-zA-Z0-9_.:-]/g, '_')
    .slice(0, 80);
  return clean ? `${surface}:${clean}` : surface;
}
function opsEntry(key: string): OpsState {
  let s = opsState.get(key);
  if (!s) {
    // Reliability8 P2-11: labels are bounded — a label flood can
    // never grow this map without limit; excess labels fold into
    // the surface total only.
    if (opsState.size >= OPS_LABEL_CAP && key.includes(':'))
      return opsEntry(key.split(':')[0]);
    s = {
      successTotal: 0,
      failureTotal: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
    };
    opsState.set(key, s);
  }
  return s;
}
export function recordOpsOutcome(
  surface: OpsSurface,
  ok: boolean,
  nowMs: number = Date.now(),
  label?: string,
): void {
  const keys = label ? [surface, opsKey(surface, label)] : [surface];
  for (const key of keys) {
    const s = opsEntry(key);
    if (ok) {
      s.successTotal += 1;
      s.lastSuccessAt = nowMs;
    } else {
      s.failureTotal += 1;
      s.lastFailureAt = nowMs;
    }
  }
}
function opsSnapshotOf(
  s: OpsState | undefined,
  nowMs: number,
): Record<string, number | null> {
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
export function opsMetricsSnapshot(
  surface: OpsSurface,
  nowMs: number = Date.now(),
  label?: string,
): Record<string, number | null> {
  return opsSnapshotOf(opsState.get(opsKey(surface, label)), nowMs);
}
/** Per-label breakdown (P2-11): which task/surface is failing. */
export function opsLabelMetricsSnapshot(
  surface: OpsSurface,
  nowMs: number = Date.now(),
): Record<string, Record<string, number | null>> {
  const out: Record<string, Record<string, number | null>> = {};
  for (const [key, s] of opsState) {
    if (key.startsWith(`${surface}:`))
      out[key.slice(surface.length + 1)] = opsSnapshotOf(s, nowMs);
  }
  return out;
}
export function resetOpsMetricsForTest(): void {
  opsState.clear();
  schedulerLiveness.state = 'not-started';
  schedulerLiveness.sinceMs = Date.now();
  schedulerLiveness.lastTaskSuccessAt = null;
  schedulerLiveness.lastTaskFailureAt = null;
  schedulerLiveness.lastTaskSkipAt = null;
}

// Reliability8 P2-1: scheduler LIVENESS, not env intent. main.ts
// marks running/failed/disabled at start; every interval/daily
// task outcome stamps last success/failure so /health can report
// a zombie scheduler (timers dead behind enabled=green) and the
// age of the last successful task.
export type SchedulerLivenessState =
  'not-started' | 'running' | 'disabled' | 'failed';
const schedulerLiveness = {
  state: 'not-started' as SchedulerLivenessState,
  sinceMs: Date.now(),
  lastTaskSuccessAt: null as number | null,
  lastTaskFailureAt: null as number | null,
  lastTaskSkipAt: null as number | null,
};
export function setSchedulerLivenessState(
  state: SchedulerLivenessState,
  nowMs: number = Date.now(),
): void {
  schedulerLiveness.state = state;
  schedulerLiveness.sinceMs = nowMs;
}
export function recordSchedulerTaskOutcome(
  taskName: string,
  ok: boolean,
  nowMs: number = Date.now(),
): void {
  if (ok) schedulerLiveness.lastTaskSuccessAt = nowMs;
  else schedulerLiveness.lastTaskFailureAt = nowMs;
  recordOpsOutcome('scheduler', ok, nowMs, taskName);
}
/** A lock-held skip proves the timers are alive and another
 *  replica leads — a non-leader must not report 'stale'. */
export function recordSchedulerTaskSkip(nowMs: number = Date.now()): void {
  schedulerLiveness.lastTaskSkipAt = nowMs;
}
export function schedulerLivenessSnapshot(nowMs: number = Date.now()): {
  state: SchedulerLivenessState;
  stateAgeSeconds: number;
  lastTaskSuccessAgeSeconds: number | null;
  lastTaskFailureAgeSeconds: number | null;
  lastTaskSkipAgeSeconds: number | null;
} {
  const age = (at: number | null): number | null =>
    at === null ? null : Math.max(0, Math.floor((nowMs - at) / 1000));
  return {
    state: schedulerLiveness.state,
    stateAgeSeconds: Math.max(
      0,
      Math.floor((nowMs - schedulerLiveness.sinceMs) / 1000),
    ),
    lastTaskSuccessAgeSeconds: age(schedulerLiveness.lastTaskSuccessAt),
    lastTaskFailureAgeSeconds: age(schedulerLiveness.lastTaskFailureAt),
    lastTaskSkipAgeSeconds: age(schedulerLiveness.lastTaskSkipAt),
  };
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
// Reliability8 P2-2: failed deliveries retry in the background
// (bounded, wakeable on shutdown flush) instead of being deduped
// away for 15m with no queue; success dedupe is 1h, not 24h, so a
// recurring failure re-escalates instead of being silenced a day.
const externalPending = new Set<{ promise: Promise<void>; wake: () => void }>();
let externalGeneration = 0;
export function clearExternalAlertDedupeForTest(): void {
  externalGeneration += 1;
  externalDedupe.clear();
  externalInFlight.clear();
  externalPending.clear();
}
export function pendingExternalAlertCount(): number {
  return externalPending.size;
}
/** Shutdown drain: wake sleeping retries so they attempt NOW,
 *  then wait up to timeoutMs for all pending deliveries. */
export async function flushExternalAlerts(timeoutMs: number): Promise<boolean> {
  const pending = [...externalPending];
  if (!pending.length) return true;
  for (const entry of pending) entry.wake();
  let settled = false;
  await Promise.race([
    Promise.allSettled(pending.map((x) => x.promise)).then(() => {
      settled = true;
    }),
    new Promise((r) => setTimeout(r, Math.max(0, timeoutMs))),
  ]);
  return settled;
}

export async function dispatchExternalAlert(
  event: ExternalAlertEvent,
  opts: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    lookupFn?: DnsLookupFn;
    timeoutMs?: number;
    nowMs?: number;
    retryDelaysMs?: number[];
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
    if (nowMs - v.at >= 3600_000) externalDedupe.delete(k);
  }
  const prior = externalDedupe.get(dedupeId);
  if (prior && nowMs - prior.at < (prior.ok ? 3600_000 : 15 * 60_000))
    return 'deduped';
  if (externalInFlight.has(dedupeId)) return 'deduped';
  externalInFlight.add(dedupeId);
  const payload = JSON.stringify({
    type,
    dedupeKey: String(event.dedupeKey).slice(0, 160),
    reasonCode: event.reasonCode ? String(event.reasonCode).slice(0, 80) : null,
    at: new Date(nowMs).toISOString(),
  });
  const attemptOnce = async (): Promise<boolean> => {
    try {
      if (opts.fetchFn) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 5000);
        try {
          const res = await opts.fetchFn(cfg.url as string, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: payload,
            signal: ctrl.signal,
            redirect: 'error',
          });
          return res.ok;
        } finally {
          clearTimeout(timer);
        }
      }
      let host = '';
      try {
        host = new URL(cfg.url as string).hostname;
      } catch {
        host = '';
      }
      const res = await fetchPinnedPublicUrl(cfg.url as string, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        timeoutMs: opts.timeoutMs ?? 5000,
        maxBytes: 64 * 1024,
        allowLoopback:
          isLocalDevEnv(opts.env ?? process.env) && isLoopbackHostLiteral(host),
        lookupFn: opts.lookupFn,
      });
      return res.ok;
    } catch (e) {
      console.error(
        `[external-alert ${type}] delivery failed:`,
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      return false;
    }
  };
  const ok = await attemptOnce();
  if (ok) {
    externalInFlight.delete(dedupeId);
    externalDedupe.set(dedupeId, { at: nowMs, ok: true });
    return 'sent';
  }
  // First attempt failed: report 'failed' now (callers are
  // fire-and-forget), retry bounded times in the background.
  // The dedupe entry is written only when retries exhaust, and
  // in-flight coalescing covers the whole retry chain.
  const delays = (opts.retryDelaysMs ?? [30_000, 120_000, 600_000])
    .filter((d) => Number.isFinite(d) && d >= 0)
    .slice(0, 5);
  let wakeFn: () => void = () => undefined;
  const entry: { promise: Promise<void>; wake: () => void } = {
    promise: Promise.resolve(),
    wake: () => wakeFn(),
  };
  const generation = externalGeneration;
  entry.promise = (async () => {
    let delivered = false;
    for (const delay of delays) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
        wakeFn = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wakeFn = () => undefined;
      if (generation !== externalGeneration) return;
      if (await attemptOnce()) {
        delivered = true;
        break;
      }
    }
    externalInFlight.delete(dedupeId);
    externalDedupe.set(dedupeId, { at: Date.now(), ok: delivered });
    externalPending.delete(entry);
  })();
  externalPending.add(entry);
  return 'failed';
}

// ---------------------------------------------------------------------------
// Lock heartbeat + fencing context (P1-1). One implementation for the
// dedicated leader lock, the pooled scheduler lock and the boot
// leader: a periodic probe on the LOCK connection; the first probe
// failure marks the holder stale and aborts the context. Commit
// points call assertCurrent() (cheap, local) or verifyCurrent()
// (round-trip: lock connection alive AND fencing token still ours).
// ---------------------------------------------------------------------------
/** Minimal guard threaded into exclusive-task loops (P1-2):
 *  commit points call assertCurrent() so a holder that lost its
 *  lock mid-run stops BEFORE the next claim/notify instead of
 *  duplicating the replica that took over. FencingContext (below)
 *  is the stronger form with round-trip verify; loops that only
 *  assert accept the guard so synthetic/local guards (catalog
 *  sweep) stay valid without weakening scheduler fencing. */
export interface FencingGuard {
  assertCurrent(): void;
  isCurrent(): boolean;
}

export interface FencingContext extends FencingGuard {
  fencingToken: number | null;
  verifyCurrent(): Promise<void>;
  /** Reliability8 P1-1: fence INSIDE the write transaction.
   *  Locks the token row FOR SHARE until commit/rollback, so a
   *  successor's bump (UPDATE) cannot interleave between the
   *  check and the commit — a superseded holder's transaction
   *  either commits before the successor starts, or sees the
   *  newer token and must abort. No-op when no token exists
   *  (pre-migration; heartbeat still guards). `query` must run
   *  on the transaction's own connection. */
  verifyInTransaction(query: LockQueryFn): Promise<void>;
  signal: AbortSignal;
  stop(): void;
}

/** Race a lock query against a hard client-side deadline: a
 *  half-open connection must mark the holder stale, never hang
 *  the heartbeat/verify forever (P1-1). */
export function withLockQueryTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  if (!(timeoutMs > 0)) return work;
  return Promise.race([
    work,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${what} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timer.unref?.();
    }),
  ]);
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
  /** Client deadline per heartbeat/verify probe. Default: the
   *  heartbeat interval itself, capped at 10s. */
  probeTimeoutMs?: number;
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
  const probeTimeoutMs =
    opts.probeTimeoutMs ??
    Math.min(10_000, heartbeatMs > 0 ? heartbeatMs : 10_000);
  // Single-flight: a slow probe never overlaps the next tick, and
  // the probe deadline kills a half-open connection's silence.
  let probeInFlight = false;
  const timer =
    heartbeatMs > 0
      ? setInterval(() => {
          if (probeInFlight || !current) return;
          probeInFlight = true;
          void withLockQueryTimeout(
            opts.query('SELECT 1 AS ok'),
            probeTimeoutMs,
            'heartbeat',
          )
            .then((r) => {
              if (!r.rows?.length) throw new Error('empty heartbeat');
            })
            .catch(() => lose('heartbeat'))
            .finally(() => {
              probeInFlight = false;
            });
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
          const r = await withLockQueryTimeout(
            opts.query(
              'SELECT token FROM scheduler_fencing_tokens WHERE name = $1',
              [opts.name],
            ),
            probeTimeoutMs,
            'verify',
          );
          const tok = Number(r.rows?.[0]?.token);
          if (!Number.isFinite(tok) || tok !== opts.fencingToken) {
            lose('fencing-token-superseded');
            throw new Error(`lock ${opts.name} lost (fencing token)`);
          }
        } else {
          const r = await withLockQueryTimeout(
            opts.query('SELECT 1 AS ok'),
            probeTimeoutMs,
            'verify',
          );
          if (!r.rows?.length) throw new Error('empty verify');
        }
      } catch (e) {
        if (!current) throw e;
        lose('verify');
        throw new Error(`lock ${opts.name} lost (verify failed)`);
      }
    },
    verifyInTransaction: async (query: LockQueryFn) => {
      if (!current) throw new Error(`lock ${opts.name} lost`);
      if (opts.fencingToken === null) return;
      let r: { rows: Array<Record<string, unknown>> };
      try {
        r = await withLockQueryTimeout(
          query(
            'SELECT token FROM scheduler_fencing_tokens WHERE name = $1 FOR SHARE',
            [opts.name],
          ),
          probeTimeoutMs,
          'verify-in-transaction',
        );
      } catch (e) {
        // Missing table (pre-migration) = heartbeat-only fencing;
        // anything else fails the transaction closed.
        if ((e as { code?: string })?.code === '42P01') return;
        lose('verify-in-transaction');
        throw new Error(`lock ${opts.name} lost (verify-in-transaction)`);
      }
      const tok = Number(r.rows?.[0]?.token);
      if (!Number.isFinite(tok) || tok !== opts.fencingToken) {
        lose('fencing-token-superseded');
        throw new Error(`lock ${opts.name} lost (fencing token)`);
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
  timeoutMs = 10_000,
): Promise<number | null> {
  try {
    // Client-side deadline: the bump UPDATE can block behind a
    // predecessor's FOR SHARE verifyInTransaction; pooled
    // lock_timeout normally bounds it, but DB_LOCK_TIMEOUT_MS=0
    // (documented disable) left the successor hanging forever
    // while holding the advisory lock, heartbeat not yet started.
    const fr = await withLockQueryTimeout(
      query(
        `INSERT INTO scheduler_fencing_tokens (name, token, "updatedAt")
       VALUES ($1, 1, now())
       ON CONFLICT (name) DO UPDATE
         SET token = scheduler_fencing_tokens.token + 1, "updatedAt" = now()
       RETURNING token`,
        [name],
      ),
      timeoutMs,
      'fencing-token-bump',
    );
    const tok = Number(fr.rows?.[0]?.token);
    if (Number.isFinite(tok) && tok > 0) return tok;
    throw new Error('fencing token bump returned no token');
  } catch (e) {
    // Reliability8 P1-1: ONLY a missing table (42P01, pre-migration)
    // is the documented silent null. A transient/permission failure
    // with the table present must be loud — log + external alert
    // (OFF by default) — never silently tokenless fencing.
    if ((e as { code?: string })?.code === '42P01') return null;
    console.error(
      `[fencing ${name}] token bump failed — failing closed:`,
      redactLogString(e instanceof Error ? e.message : String(e)),
    );
    void dispatchExternalAlert({
      type: 'fencing_token_bump_failed',
      dedupeKey: `fencing-bump-${name}-${new Date().toISOString().slice(0, 13)}`,
      reasonCode: 'token-bump-failed',
    });
    // Stage6 reliability audit: heartbeat-only was silent
    // unfencing exactly when the token table was unhealthy (and a
    // timed-out bump leaves the query queued on the lock
    // connection, poisoning heartbeat probes). Exclusive callers
    // skip this tick and retry; only 42P01 stays tokenless.
    throw e;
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
    verifyInTransaction: () => Promise.resolve(),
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
  // Reliability8 P2-9: SLIDING 7-day check first — a key inserted
  // at the end of a fixed window no longer re-alerts minutes
  // later in the next window, and legacy rows without
  // dedupeWindow still suppress one duplicate. The unique index
  // below remains the atomic backstop under concurrency.
  const recent = await query(
    `SELECT 1 FROM notifications
      WHERE "userId" = $1 AND type = $2 AND data->>'dedupeKey' = $3
        AND "createdAt" > now() - interval '7 days' LIMIT 1`,
    [n.userId, n.type, n.dedupeKey],
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  if (recent.rows?.length) return false;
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

/** Stage6 reliability audit: Nest runs onModuleDestroy hooks
 *  sequentially, and scheduler/push/mail each took the FULL
 *  drain budget (25s + 25s + 5s) while main's global force-exit
 *  deadline is budget+15s — the process was force-exited
 *  mid-drain despite every comment claiming budgets are shared.
 *  One process-wide shutdown clock: the first component to ask
 *  stamps the start; later components get only what remains. */
let drainStartedAt: number | null = null;
export function remainingDrainBudgetMs(
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
): number {
  if (drainStartedAt === null) drainStartedAt = nowMs;
  return Math.max(0, resolveDrainTimeoutMs(env) - (nowMs - drainStartedAt));
}
export function resetDrainClockForTest(): void {
  drainStartedAt = null;
}
