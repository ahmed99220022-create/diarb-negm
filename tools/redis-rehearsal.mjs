#!/usr/bin/env node
// Local Redis rehearsal helper — OFF by default, no dependencies,
// never enables anything in the app. Mirrors the fail-closed rules
// in backend/src/scale/redis-rehearsal.ts (the spec exercises both).
//
//   node tools/redis-rehearsal.mjs                 # status: OFF, exit 0
//   node tools/redis-rehearsal.mjs --check-env [envFile]
//   node tools/redis-rehearsal.mjs --check-pair envFileA envFileB
//   node tools/redis-rehearsal.mjs --ping [envFile]  # loopback only
//   node tools/redis-rehearsal.mjs --print-example
//
// Exit 1 on any problem (fail closed), 2 on usage error. REDIS_URL
// credentials are never printed (scheme://host:port/db only).
// --ping refuses a non-loopback target: a local rehearsal must not
// touch a remote Redis. There is deliberately no --allow-remote
// for --ping; staging rehearsal goes through the runbook.
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { randomBytes } from 'node:crypto';

const SUB_FLAGS = [
  'SCALE_CACHE_ENABLED',
  'SCALE_RATE_LIMIT_REDIS',
  'SCALE_SSE_REDIS',
];
const truthy = (v) =>
  ['true', '1', 'yes', 'on'].includes(
    String(v ?? '')
      .trim()
      .toLowerCase(),
  );

function parseEnvFile(path) {
  const env = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 1) continue;
    env[t.slice(0, eq).trim()] = t
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
  }
  return env;
}

function parseTarget(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  let u;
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

function audit(env) {
  const problems = [];
  const master = truthy(env.SCALE_REDIS_ENABLED);
  const target = parseTarget(env.REDIS_URL);
  for (const sub of SUB_FLAGS) {
    if (truthy(env[sub]) && !master) {
      problems.push(
        `${sub}=true without SCALE_REDIS_ENABLED=true (orphan sub-flag: production boot refuses this; locally it silently falls back per-replica)`,
      );
    }
  }
  if (master && !target) {
    problems.push(
      'SCALE_REDIS_ENABLED=true but REDIS_URL is missing/invalid (need redis:// or rediss:// with a host)',
    );
  }
  if (target && master) {
    if (!target.loopback) {
      problems.push(
        `REDIS_URL target ${target.redacted} is not loopback — a local rehearsal must not touch a remote Redis`,
      );
    }
    if (target.scheme === 'redis' && !target.loopback) {
      problems.push(
        `REDIS_URL target ${target.redacted} is plaintext redis:// to a remote host — production boot refuses this; use rediss://`,
      );
    }
  }
  const redisEnabled = master && !!target;
  if (truthy(env.SCALE_QUEUE_ENABLED) && !redisEnabled) {
    problems.push(
      'SCALE_QUEUE_ENABLED=true but Redis is off — in-process queue only (per-replica, jobs lost on restart); does not rehearse the shared queue',
    );
  }
  const effective = {
    redisEnabled,
    cacheEnabled: truthy(env.SCALE_CACHE_ENABLED) && redisEnabled,
    rateLimitRedis: truthy(env.SCALE_RATE_LIMIT_REDIS) && redisEnabled,
    sseRedis: truthy(env.SCALE_SSE_REDIS) && redisEnabled,
    queueEnabled: truthy(env.SCALE_QUEUE_ENABLED),
    queueShared: truthy(env.SCALE_QUEUE_ENABLED) && redisEnabled,
  };
  if (effective.cacheEnabled) {
    console.log(
      'note: SCALE_CACHE_ENABLED seam has no production caller yet — no behaviour change (docs/global-scale-ready.md)',
    );
  }
  return { problems, effective, target };
}

function report(label, { problems, effective, target }) {
  console.log(
    `${label}: target=${target ? target.redacted : '(none)'} effective=${JSON.stringify(effective)}`,
  );
  for (const p of problems) console.log(`  PROBLEM: ${p}`);
  console.log(
    problems.length
      ? `${label}: FAIL (${problems.length} problem(s))`
      : `${label}: OK`,
  );
  return problems.length === 0;
}

// Minimal RESP roundtrip (PING, SET PX, GET, DEL) on loopback.
// Mirrors RedisRespClient's contract: bounded, timeout, name-only
// errors. No AUTH: a local rehearsal Redis needs none; if yours
// does, that is a staging target — use the runbook, not this flag.
function pingLoopback(target) {
  return new Promise((resolve) => {
    // Coverage-infra P2-15: honour the DB index in the URL (SELECT
    // first — previously wrote/deleted in db0 regardless) and use
    // an unpredictable key, not the guessable PID.
    if (!/^\d+$/.test(String(target.db)) || +target.db > 15) {
      resolve({ ok: false, detail: 'invalid redis db index' });
      return;
    }
    const key = `dn:rehearsal:health:${randomBytes(8).toString('hex')}`;
    const value = `probe-${Date.now()}`;
    const cmds = [
      ['PING'],
      ...(String(target.db) !== '0' ? [['SELECT', String(target.db)]] : []),
      ['SET', key, value, 'PX', '10000'],
      ['GET', key],
      ['DEL', key],
    ];
    const getStep = cmds.findIndex((c) => c[0] === 'GET');
    const encode = (args) =>
      `*${args.length}\r\n` +
      args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('');
    const sock = net.connect({ host: target.host, port: target.port });
    let buf = '';
    let step = 0;
    const done = (ok, detail) => {
      sock.destroy();
      resolve({ ok, detail });
    };
    sock.setTimeout(3000, () => done(false, 'timeout'));
    sock.on('error', (e) => done(false, e.code || e.name || 'Error'));
    sock.on('connect', () => sock.write(encode(cmds[0])));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      // One reply per command, in order; replies here are tiny.
      for (;;) {
        const end = buf.indexOf('\r\n');
        if (end === -1) return;
        const line = buf.slice(0, end);
        if (line.startsWith('$')) {
          const len = Number(line.slice(1));
          if (buf.length < end + 2 + len + 2) return;
          const val = buf.slice(end + 2, end + 2 + len);
          buf = buf.slice(end + 2 + len + 2);
          if (step === getStep && val !== value)
            return done(false, 'SET/GET roundtrip mismatch');
        } else {
          buf = buf.slice(end + 2);
          if (line.startsWith('-')) return done(false, 'redis error reply');
          if (step === 0 && line !== '+PONG')
            return done(false, 'PING did not return PONG');
        }
        step += 1;
        if (step >= cmds.length)
          return done(true, 'PING + SET/GET/DEL roundtrip ok');
        sock.write(encode(cmds[step]));
      }
    });
  });
}

const EXAMPLE = `# Redis rehearsal example — OFF by default. Copy per instance,
# fill own PORT / INSTANCE_ID, flip flags only for the rehearsal,
# flip back (or delete the file) after. See
# docs/redis-rehearsal-runbook.md. Never commit a filled copy.
PORT=3101
INSTANCE_ID=rehearsal-a
SCALE_REDIS_ENABLED=false
SCALE_CACHE_ENABLED=false
SCALE_RATE_LIMIT_REDIS=false
SCALE_SSE_REDIS=false
SCALE_QUEUE_ENABLED=false
# Loopback only for local rehearsal (own port, e.g. 16379):
# REDIS_URL=redis://127.0.0.1:16379/0
`;

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (!cmd) {
    console.log(
      'Redis rehearsal: OFF by default (no SCALE_* flags set by this tool).',
    );
    console.log(
      'Usage: --check-env [envFile] | --check-pair envA envB | --ping [envFile] | --print-example',
    );
    console.log('Runbook: docs/redis-rehearsal-runbook.md');
    return 0;
  }
  if (cmd === '--print-example') {
    process.stdout.write(EXAMPLE);
    return 0;
  }
  if (cmd === '--check-env') {
    const env = a ? parseEnvFile(a) : process.env;
    return report('check-env', audit(env)) ? 0 : 1;
  }
  if (cmd === '--check-pair') {
    if (!a || !b) {
      console.error('usage: --check-pair envFileA envFileB');
      return 2;
    }
    const envA = parseEnvFile(a);
    const envB = parseEnvFile(b);
    const ra = audit(envA);
    const rb = audit(envB);
    const problems = [
      ...ra.problems.map((p) => `instance A: ${p}`),
      ...rb.problems.map((p) => `instance B: ${p}`),
    ];
    if (!ra.effective.redisEnabled || !rb.effective.redisEnabled) {
      problems.push(
        'both instances need SCALE_REDIS_ENABLED=true with a valid REDIS_URL',
      );
    }
    if (ra.target && rb.target && ra.target.redacted !== rb.target.redacted) {
      problems.push(
        `instances point at different Redis targets (${ra.target.redacted} vs ${rb.target.redacted})`,
      );
    }
    if (!envA.PORT || !envB.PORT || envA.PORT === envB.PORT) {
      problems.push('instances need distinct explicit PORT values (own ports)');
    }
    if (
      !envA.INSTANCE_ID ||
      !envB.INSTANCE_ID ||
      envA.INSTANCE_ID === envB.INSTANCE_ID
    ) {
      problems.push('instances need distinct explicit INSTANCE_ID values');
    }
    for (const sub of [...SUB_FLAGS, 'SCALE_QUEUE_ENABLED']) {
      if (truthy(envA[sub]) !== truthy(envB[sub])) {
        problems.push(
          `${sub} differs between instances — mismatched posture degrades one-way`,
        );
      }
    }
    report('instance A', ra);
    report('instance B', rb);
    for (const p of problems) console.log(`  PROBLEM: ${p}`);
    console.log(
      problems.length
        ? `check-pair: FAIL (${problems.length} problem(s))`
        : 'check-pair: OK',
    );
    return problems.length ? 1 : 0;
  }
  if (cmd === '--ping') {
    const env = a ? parseEnvFile(a) : process.env;
    const r = audit(env);
    if (!report('ping-env', r)) return 1;
    if (!r.effective.redisEnabled) {
      console.log(
        'ping: Redis off (default) — nothing to ping; flip flags per runbook first',
      );
      return 1;
    }
    if (!r.target.loopback) {
      console.log('ping: refusing non-loopback target for a local rehearsal');
      return 1;
    }
    const res = await pingLoopback(r.target);
    console.log(
      `ping ${r.target.redacted}: ${res.ok ? 'OK' : 'FAIL'} (${res.detail})`,
    );
    return res.ok ? 0 : 1;
  }
  console.error(`unknown command ${cmd}`);
  return 2;
}

main().then((code) => {
  process.exitCode = code;
});
