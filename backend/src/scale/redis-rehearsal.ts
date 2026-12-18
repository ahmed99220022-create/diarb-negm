// Local Redis rehearsal checks (2026-12-15) — OFF by default,
// rehearsal-only, NOT wired into main.ts or any route. Nothing here
// enables Redis: with no SCALE_* env set every check below reports
// the shipped in-process behaviour and passes. The module exists so
// a two-instance rehearsal (docs/redis-rehearsal-runbook.md) can
// fail closed BEFORE boot on the misconfigurations that otherwise
// degrade silently per-replica:
//
//   - orphan sub-flag (SCALE_SSE_REDIS / SCALE_RATE_LIMIT_REDIS /
//     SCALE_CACHE_ENABLED without SCALE_REDIS_ENABLED) — production
//     boot already refuses these (prod-env.ts, Phase7-B); local
//     resolveScaleConfig only warns + falls back, so a rehearsal
//     could "pass" while testing nothing shared. Here: problem.
//   - master flag on with missing/invalid REDIS_URL, or plaintext
//     redis:// to a non-loopback host (prod-env refuses remote
//     plaintext in production; a local rehearsal must never point
//     at a remote Redis by accident either — loopback only unless
//     the operator explicitly opts in via the script flag).
//   - two instances that disagree: different Redis target, same
//     PORT, same INSTANCE_ID prefix, or mismatched sub-flags
//     (A publishes SSE to Redis, B never subscribes = one-way
//     silence that local delivery masks).
//
// No secret is ever returned: REDIS_URL is reduced to
// scheme://host:port/db with credentials stripped, and health
// errors are name-only. tools/redis-rehearsal.mjs mirrors these
// rules for shell use (it cannot import TS); the spec exercises
// both so the mirror cannot drift silently on the covered rules.
//
// permissionsVersion note: there is NO such field/claim in this
// codebase. Revocation rides on users.tokenVersion, re-read from
// the DB on guard/refresh paths (auth.module.ts), and role /
// employee permissions are resolved from DB rows, not cached in
// Redis. A rehearsal must therefore never cache authz decisions,
// permission sets, or tokenVersion in Redis; if a future
// permissionsVersion is introduced it must ride in the cache key
// or be invalidated over the '__invalidate' bus kind (pubsub.ts)
// before any replica may serve a cached permission decision.
import { resolveScaleConfig, ScaleEnv } from './scale-config';
import { RedisRespClient, RespValue } from './redis-resp';

export const REHEARSAL_SUB_FLAGS = [
  'SCALE_CACHE_ENABLED',
  'SCALE_RATE_LIMIT_REDIS',
  'SCALE_SSE_REDIS',
] as const;

const truthy = (v: string | undefined): boolean =>
  ['true', '1', 'yes', 'on'].includes((v ?? '').trim().toLowerCase());

export interface RedisTarget {
  scheme: 'redis' | 'rediss';
  host: string;
  port: number;
  db: string;
  loopback: boolean;
  /** scheme://host:port/db — credentials never included. */
  redacted: string;
}

export function parseRedisTarget(raw: string | undefined): RedisTarget | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') return null;
  if (!u.hostname) return null;
  const host = u.hostname.toLowerCase();
  const port = u.port ? Number(u.port) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const db = u.pathname.replace(/^\//, '') || '0';
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
  const scheme = u.protocol === 'rediss:' ? 'rediss' : 'redis';
  return {
    scheme,
    host,
    port,
    db,
    loopback,
    redacted: `${scheme}://${host}:${port}/${db}`,
  };
}

export interface RehearsalAudit {
  /** true only when problems is empty. Warnings never fail. */
  ok: boolean;
  /** Fail-closed findings: do not boot the rehearsal. */
  problems: string[];
  warnings: string[];
  /** Effective flags after resolveScaleConfig fallback rules. */
  effective: {
    redisEnabled: boolean;
    cacheEnabled: boolean;
    rateLimitRedis: boolean;
    sseRedis: boolean;
    queueEnabled: boolean;
    queueShared: boolean;
  };
  target: RedisTarget | null;
}

export interface RehearsalAuditOptions {
  /** Local rehearsal default: a non-loopback REDIS_URL is a
   *  problem. Set only for an explicitly approved staging target. */
  allowRemote?: boolean;
}

export function auditRedisRehearsalEnv(
  env: ScaleEnv = process.env,
  opts: RehearsalAuditOptions = {},
): RehearsalAudit {
  const problems: string[] = [];
  const cfg = resolveScaleConfig(env);
  const target = parseRedisTarget(env.REDIS_URL);
  const master = truthy(env.SCALE_REDIS_ENABLED);

  for (const sub of REHEARSAL_SUB_FLAGS) {
    if (truthy(env[sub]) && !master) {
      problems.push(
        `${sub}=true without SCALE_REDIS_ENABLED=true (orphan sub-flag: ` +
          'production boot refuses this; locally it would silently fall ' +
          'back to per-replica behaviour and rehearse nothing shared)',
      );
    }
  }
  if (master && !target) {
    problems.push(
      'SCALE_REDIS_ENABLED=true but REDIS_URL is missing/invalid ' +
        '(need redis:// or rediss:// with a host) — refusing to rehearse ' +
        'against the silent in-process fallback',
    );
  }
  if (target && master) {
    if (!target.loopback && !opts.allowRemote) {
      problems.push(
        `REDIS_URL target ${target.redacted} is not loopback — a local ` +
          'rehearsal must not touch a remote Redis (explicit staging ' +
          'opt-in required)',
      );
    }
    if (target.scheme === 'redis' && !target.loopback) {
      problems.push(
        `REDIS_URL target ${target.redacted} is plaintext redis:// to a ` +
          'remote host — production boot refuses this (AUTH + payloads in ' +
          'cleartext); use rediss://',
      );
    }
  }
  if (truthy(env.SCALE_QUEUE_ENABLED) && !cfg.redisEnabled) {
    // Documented mode, not a boot refusal — but a rehearsal that
    // believes it proved the shared queue would be lying.
    problems.push(
      'SCALE_QUEUE_ENABLED=true but Redis is off — that is the bounded ' +
        'in-process queue (per-replica, jobs lost on restart); it does ' +
        'not rehearse the shared queue',
    );
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings: cfg.warnings,
    effective: {
      redisEnabled: cfg.redisEnabled,
      cacheEnabled: cfg.cacheEnabled,
      rateLimitRedis: cfg.rateLimitRedis,
      sseRedis: cfg.sseRedis,
      queueEnabled: cfg.queueEnabled,
      queueShared: cfg.queueEnabled && cfg.redisEnabled,
    },
    target,
  };
}

/** Two-instance agreement: both audits must pass AND the pair must
 *  actually share one Redis with distinct identities/ports and
 *  identical sub-flag posture. */
export function auditTwoInstanceRehearsal(
  envA: ScaleEnv,
  envB: ScaleEnv,
  opts: RehearsalAuditOptions = {},
): { ok: boolean; problems: string[]; a: RehearsalAudit; b: RehearsalAudit } {
  const a = auditRedisRehearsalEnv(envA, opts);
  const b = auditRedisRehearsalEnv(envB, opts);
  const problems: string[] = [
    ...a.problems.map((p) => `instance A: ${p}`),
    ...b.problems.map((p) => `instance B: ${p}`),
  ];
  if (!a.effective.redisEnabled || !b.effective.redisEnabled) {
    problems.push(
      'both instances need SCALE_REDIS_ENABLED=true with a valid ' +
        'REDIS_URL — otherwise there is no shared state to rehearse',
    );
  }
  if (a.target && b.target && a.target.redacted !== b.target.redacted) {
    problems.push(
      `instances point at different Redis targets ` +
        `(${a.target.redacted} vs ${b.target.redacted}) — no shared state`,
    );
  }
  const portA = (envA.PORT ?? '').trim();
  const portB = (envB.PORT ?? '').trim();
  if (!portA || !portB || portA === portB) {
    problems.push(
      'instances need distinct explicit PORT values (own ports, ' +
        'never the shared default)',
    );
  }
  const idA = (envA.INSTANCE_ID ?? '').trim();
  const idB = (envB.INSTANCE_ID ?? '').trim();
  if (!idA || !idB || idA === idB) {
    problems.push(
      'instances need distinct explicit INSTANCE_ID values so SSE ' +
        'origin-echo suppression and logs can tell replicas apart ' +
        '(scale-config still suffixes pid+random)',
    );
  }
  for (const sub of [...REHEARSAL_SUB_FLAGS, 'SCALE_QUEUE_ENABLED'] as const) {
    if (truthy(envA[sub]) !== truthy(envB[sub])) {
      problems.push(
        `${sub} differs between instances — mismatched posture ` +
          'degrades one-way and local delivery masks it',
      );
    }
  }
  return { ok: problems.length === 0, problems, a, b };
}

export interface RehearsalHealthClient {
  command(...args: Array<string | number>): Promise<RespValue>;
  ping(): Promise<boolean>;
  close(): void;
}

export interface RedisHealthResult {
  ok: boolean;
  /** 'off' = Redis not enabled (shipped default, healthy);
   *  'ok' = PING + SET/GET/DEL roundtrip on a rehearsal key;
   *  'down' = enabled but unreachable/wrong — fail closed. */
  status: 'off' | 'ok' | 'down';
  target: string | null;
  detail: string;
}

/** Health probe for the rehearsal script/runbook. /health is
 *  liveness-only and /health/ready pings only the DB (app.module.ts)
 *  — neither reports Redis, by design (minimal public disclosure;
 *  a dead Redis degrades to in-process, never takes the app down).
 *  This probe is the operator-side check that distinguishes
 *  "degraded" from "shared". Never throws, never leaks the URL
 *  credentials or the probe value. */
export async function checkRedisRehearsalHealth(
  env: ScaleEnv = process.env,
  makeClient: (url: string) => RehearsalHealthClient = (url) =>
    new RedisRespClient({
      url,
      commandTimeoutMs: 2000,
      connectTimeoutMs: 3000,
    }),
): Promise<RedisHealthResult> {
  const cfg = resolveScaleConfig(env);
  const target = parseRedisTarget(env.REDIS_URL);
  if (!cfg.redisEnabled) {
    return {
      ok: true,
      status: 'off',
      target: target?.redacted ?? null,
      detail: 'Redis off (default): in-process cache/limiters/SSE/queue',
    };
  }
  if (!target || !cfg.redisUrl) {
    return {
      ok: false,
      status: 'down',
      target: null,
      detail: 'SCALE_REDIS_ENABLED=true but REDIS_URL missing/invalid',
    };
  }
  const client = makeClient(cfg.redisUrl);
  // Rehearsal-namespaced, short-TTL probe key: never a real key,
  // self-cleaning even if DEL is lost.
  const key = `dn:rehearsal:health:${process.pid}`;
  const value = `probe-${Date.now()}`;
  try {
    if (!(await client.ping())) throw new Error('PING did not return PONG');
    await client.command('SET', key, value, 'PX', 10000);
    const got = await client.command('GET', key);
    if (got !== value) throw new Error('SET/GET roundtrip mismatch');
    await client.command('DEL', key);
    return {
      ok: true,
      status: 'ok',
      target: target.redacted,
      detail: 'PING + SET/GET/DEL roundtrip ok',
    };
  } catch (e) {
    return {
      ok: false,
      status: 'down',
      target: target.redacted,
      // Name only: error messages can embed host/URL fragments.
      detail: `Redis unreachable or misbehaving (${(e as Error)?.name ?? 'Error'}) — app would degrade to per-replica in-process behaviour`,
    };
  } finally {
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }
}
