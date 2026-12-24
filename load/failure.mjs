// Phase5/6 Team E — reproducible LOCAL load smoke + failure injection.
// Zero-dependency (Node >=18). LOOPBACK ONLY: failure injection
// (DB stop, lock, worker kill) must never point at staging/prod,
// so this harness refuses any non-loopback BASE_URL outright —
// stricter than load/smoke.mjs / load/k6/lib.js by design.
//
// No capacity claim: generator+server+DB share one box. Numbers are
// regression / failure-behaviour signals. Stage gates for real
// staging-shaped runs live in load/README.md.
//
// Required env:
//   BASE_URL=http://127.0.0.1:3597
//   PSQL=/path/psql PG_CTL=/path/pg_ctl PG_DUMP=/path/pg_dump
//   PG_RESTORE=/path/pg_restore PGDATA=/var/tmp/... PGPORT=5597
//   PGUSER=diarbnegm PGDATABASE=diarb_p5e PGSOCKET_DIR=/var/tmp/...
//   API_PID_FILE=/var/tmp/.../api.pid
//   API_START_CMD='bash /var/tmp/.../start-api.sh'  (restart phase)
//   LOGIN_PHONES=01000000003,01000000001,...  LOGIN_PASSWORD=<synthetic seed pw>
//   OWNER_PHONE=01000000000 OWNER_PASSWORD=<synthetic>
// API boot for this harness: REALTIME_SSE_MAX_CONNECTIONS=<SSE_CAP>,
//   PLATFORM_BACKUP_ENABLED=true + BACKUP_APP_COMMIT=<candidate sha>
//   (backup fail-closes 500 on unknown commit by design), scheduler
//   off, session cap/idle env UNSET. Local synthetic only.
// Optional: SSE_CAP=10 (must match API boot REALTIME_SSE_MAX_CONNECTIONS),
//   OUT=/var/tmp/.../failure-results.json, BACKUP_FILE=/var/tmp/.../dump
//
// Predefined gates (defaults; env-overridable, printed in output):
//   baseline: 0 errors, p95<2000ms, p99<4000ms (contended local box;
//             staging stage gate remains p95<300/p99<800, README)
//   sse: exactly cap held 200, excess 503+Retry-After 15..30,
//        slot frees after close (new stream 200)
//   queue: shed>0 at maxPending, dedupe hit, drain completes,
//          poison job dead-letters after retries, no unbounded growth
//   db-slow (4s ACCESS EXCLUSIVE lock on users): /health p95<1000,
//          no request hangs >12000ms, recovery baseline 0 errors
//   db-down: /health 200, /health/ready 503, authed req 503 (not
//          500) bounded <12000ms, ready 200 <=30s after PG restart
//          WITHOUT API restart
//   worker-crash: kill -9 API mid-load, in-flight errors bounded
//          (no hang >12000ms), restart ready <=60s, baseline 0 errors
//   backup-under-load: pg_dump exit 0 + pg_restore --list parses,
//          platform backup (if enabled) ready, load errors <1%
import { execFile, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);

const BASE = (process.env.BASE_URL || '').replace(/\/$/, '');
let u;
try {
  u = new URL(BASE);
} catch {
  console.error('BASE_URL required/invalid');
  process.exit(2);
}
if (
  !['127.0.0.1', 'localhost', '::1'].includes(u.hostname) ||
  u.username ||
  u.password
) {
  console.error(
    `REFUSING failure injection against non-loopback host ${u.hostname}`,
  );
  process.exit(2);
}
// Coverage-infra P2-9: env-supplied paths/commands are validated
// before any kill/stop/restart — a polluted environment must not
// turn this harness into an arbitrary-process killer or shell.
{
  const bad = (msg) => {
    console.error(`REFUSING: ${msg}`);
    process.exit(2);
  };
  const absPath = (name, v, underTmp) => {
    if (!v) return; // phases that need it fail loudly later
    if (!/^\/[A-Za-z0-9_./-]+$/.test(v) || v.includes('..'))
      bad(`${name} must be a plain absolute path, got ${v}`);
    if (underTmp && !/^\/(var\/)?tmp\//.test(v))
      bad(
        `${name} must live under /tmp or /var/tmp (throwaway only), got ${v}`,
      );
  };
  absPath('PGDATA', process.env.PGDATA, true);
  absPath('PGSOCKET_DIR', process.env.PGSOCKET_DIR, true);
  absPath('API_PID_FILE', process.env.API_PID_FILE, true);
  absPath('PG_CTL', process.env.PG_CTL, false);
  absPath('PSQL', process.env.PSQL, false);
  absPath('PG_DUMP', process.env.PG_DUMP, false);
  absPath('PG_RESTORE', process.env.PG_RESTORE, false);
  absPath('PG_LIB', process.env.PG_LIB, false);
  if (process.env.PGPORT && !/^\d+$/.test(process.env.PGPORT))
    bad('PGPORT must be numeric');
  if (process.env.PGDATABASE && !/^[A-Za-z0-9_]+$/.test(process.env.PGDATABASE))
    bad('PGDATABASE must be a plain identifier');
  if (process.env.PGUSER && !/^[A-Za-z0-9_-]+$/.test(process.env.PGUSER))
    bad('PGUSER must be a plain identifier');
  if (
    process.env.API_START_CMD &&
    !/^bash \/(var\/)?tmp\/[A-Za-z0-9_./-]+\.sh$/.test(
      process.env.API_START_CMD,
    )
  )
    bad(
      "API_START_CMD must be exactly 'bash /tmp/.../start.sh' or 'bash /var/tmp/.../start.sh'",
    );
}
const GATES = {
  baselineP95Ms: Number(process.env.GATE_BASELINE_P95_MS || 2000),
  baselineP99Ms: Number(process.env.GATE_BASELINE_P99_MS || 4000),
  healthP95DuringDbSlowMs: 1000,
  maxHangMs: 12000,
  dbRecoveryMs: 30000,
  workerRecoveryMs: 60000,
  backupLoadErrorRate: 0.01,
};
const results = {
  base: BASE,
  gates: GATES,
  phases: {},
  startedAt: new Date().toISOString(),
  note: 'local smoke/failure only — NO capacity claim',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, q) =>
  a.length
    ? Math.round(a[Math.min(a.length - 1, Math.floor(q * a.length))])
    : null;

function procSample(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ');
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssKb = Number((status.match(/VmRSS:\s+(\d+)/) || [])[1] || 0);
    return {
      pid,
      cpuTicks: Number(stat[13]) + Number(stat[14]),
      rssMb: Math.round(rssKb / 1024),
    };
  } catch {
    return { pid, cpuTicks: null, rssMb: null };
  }
}
function apiPid() {
  try {
    const pid = Number(readFileSync(process.env.API_PID_FILE, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return null;
    // Verify the pid really is our API (node dist/main) before any
    // phase kills it — a stale/polluted pidfile must not kill an
    // unrelated process. API_EXPECT_CMD overrides the marker.
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(
      /\0/g,
      ' ',
    );
    const marker = process.env.API_EXPECT_CMD || 'dist/main';
    if (!cmd.includes('node') || !cmd.includes(marker)) {
      console.error(
        `REFUSING pid ${pid}: cmdline does not look like the API (${marker})`,
      );
      return null;
    }
    return pid;
  } catch {
    return null;
  }
}
async function dbSample() {
  try {
    const { stdout } = await execFileP(
      process.env.PSQL,
      [
        '-h',
        '127.0.0.1',
        '-p',
        process.env.PGPORT,
        '-U',
        process.env.PGUSER,
        '-d',
        process.env.PGDATABASE,
        '-Atc',
        "SELECT count(*)||'|'||count(*) FILTER (WHERE state='active')||'|'||pg_database_size(current_database()) FROM pg_stat_activity WHERE datname=current_database()",
      ],
      {
        env: { ...process.env, LD_LIBRARY_PATH: process.env.PG_LIB || '' },
        timeout: 5000,
      },
    );
    const [conns, active, bytes] = stdout.trim().split('|').map(Number);
    return { conns, active, dbMb: Math.round((bytes / 1048576) * 10) / 10 };
  } catch (e) {
    return { error: String(e.message || e).slice(0, 120) };
  }
}
async function req(
  path,
  { token, method = 'GET', body, timeoutMs = 15000 } = {},
) {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return {
      status: res.status,
      ms: performance.now() - t0,
      json,
      retryAfter: res.headers.get('retry-after'),
    };
  } catch (e) {
    return {
      status: 0,
      ms: performance.now() - t0,
      error: String(e.message || e),
    };
  }
}
async function loadPhase(
  name,
  { requests = 300, concurrency = 20, token = null } = {},
) {
  const paths = token
    ? [
        '/health',
        '/categories',
        '/vendors?limit=20',
        '/products?limit=20',
        '/auth/me',
      ]
    : ['/health', '/categories', '/vendors?limit=20', '/products?limit=20'];
  const pid = apiPid();
  const before = pid ? procSample(pid) : null;
  const dbBefore = await dbSample();
  let peakRss = before?.rssMb || 0;
  const sampler = setInterval(() => {
    const s = pid ? procSample(pid) : null;
    if (s?.rssMb > peakRss) peakRss = s.rssMb;
  }, 250);
  const lat = [],
    statuses = {};
  let next = 0,
    maxMs = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const i = next++;
        if (i >= requests) return;
        const p = paths[i % paths.length];
        const r = await req(p, { token: p === '/auth/me' ? token : null });
        lat.push(r.ms);
        maxMs = Math.max(maxMs, r.ms);
        statuses[r.status] = (statuses[r.status] || 0) + 1;
      }
    }),
  );
  clearInterval(sampler);
  const wallMs = Date.now() - t0;
  lat.sort((a, b) => a - b);
  const after = pid ? procSample(pid) : null;
  const errors = Object.entries(statuses)
    .filter(([s]) => s !== '200')
    .reduce((a, [, n]) => a + n, 0);
  const out = {
    requests,
    concurrency,
    wallMs,
    rps: Math.round((requests / wallMs) * 1000),
    p50Ms: pct(lat, 0.5),
    p95Ms: pct(lat, 0.95),
    p99Ms: pct(lat, 0.99),
    maxMs: Math.round(maxMs),
    statuses,
    errors,
    errorRate: errors / requests,
    apiRssMbBefore: before?.rssMb ?? null,
    apiRssMbPeak: peakRss || null,
    apiRssMbAfter: after?.rssMb ?? null,
    apiCpuTicksDelta:
      before?.cpuTicks != null && after?.cpuTicks != null
        ? after.cpuTicks - before.cpuTicks
        : null,
    dbBefore,
    dbAfter: await dbSample(),
  };
  results.phases[name] = out;
  console.log(name, JSON.stringify(out));
  return out;
}
async function login(phone, password) {
  const r = await req('/auth/login', {
    method: 'POST',
    body: { phone, password },
  });
  if (!r.json?.token) throw new Error(`login ${phone} -> ${r.status}`);
  return r.json.token;
}
const verdict = (name, pass, detail) => {
  results.phases[name] = { ...(results.phases[name] || {}), pass, detail };
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
  return pass;
};
let allPass = true;
const check = (n, p, d) => {
  allPass = verdict(n, p, d) && allPass;
};

// ---- tokens (synthetic seed accounts only) ----
const phones = (process.env.LOGIN_PHONES || '').split(',').filter(Boolean);
const tokens = [];
for (const p of phones) tokens.push(await login(p, process.env.LOGIN_PASSWORD));
const ownerToken = process.env.OWNER_PHONE
  ? await login(process.env.OWNER_PHONE, process.env.OWNER_PASSWORD)
  : null;
results.tokens = tokens.length;

// ---- 1 baseline ----
const base1 = await loadPhase('baseline', { token: tokens[0] });
check(
  'baseline',
  base1.errors === 0 &&
    base1.p95Ms < GATES.baselineP95Ms &&
    base1.p99Ms < GATES.baselineP99Ms,
  `errors=${base1.errors} p95=${base1.p95Ms} p99=${base1.p99Ms} rps=${base1.rps}`,
);

// ---- 2 SSE shed ----
{
  const cap = Number(process.env.SSE_CAP || 10);
  const total = cap + 5;
  const ctrls = [];
  const outcomes = [];
  for (let i = 0; i < total; i++) {
    const c = new AbortController();
    ctrls.push(c);
    const tok = tokens[i % tokens.length];
    outcomes.push(
      fetch(`${BASE}/push/events`, {
        headers: {
          authorization: `Bearer ${tok}`,
          accept: 'text/event-stream',
        },
        signal: c.signal,
      })
        .then(async (r) => ({
          status: r.status,
          retryAfter: r.headers.get('retry-after'),
          body: r.status === 200 ? null : await r.text().catch(() => ''),
        }))
        .catch((e) => ({ status: 0, error: String(e.message || e) })),
    );
    await sleep(60);
  }
  await sleep(800);
  // Held streams never resolve; race each with a short timer.
  const settled = await Promise.all(
    outcomes.map((p) =>
      Promise.race([p, sleep(300).then(() => ({ status: 'held' }))]),
    ),
  );
  const held = settled.filter(
    (s) => s.status === 'held' || s.status === 200,
  ).length; // fetch resolves on SSE headers
  const shed = settled.filter((s) => s.status === 503);
  const raOk = shed.every(
    (s) => Number(s.retryAfter) >= 15 && Number(s.retryAfter) <= 30,
  );
  for (const c of ctrls) c.abort();
  await sleep(1200);
  const reopen = await Promise.race([
    fetch(`${BASE}/push/events`, {
      headers: {
        authorization: `Bearer ${tokens[0]}`,
        accept: 'text/event-stream',
      },
    })
      .then((r) => r.status)
      .catch(() => 0),
    sleep(1500).then(() => 'held'),
  ]);
  results.phases.sse = {
    cap,
    attempted: total,
    held,
    shed503: shed.length,
    retryAfters: shed.map((s) => s.retryAfter),
    reopenAfterClose: reopen,
  };
  check(
    'sse',
    held === cap &&
      shed.length === total - cap &&
      raOk &&
      (reopen === 'held' || reopen === 200),
    `held=${held}/${cap} shed=${shed.length} retryAfterOk=${raOk} reopen=${reopen}`,
  );
}

// ---- 3 queue backlog (compiled InProcessQueue; SCALE_QUEUE default OFF in API) ----
{
  const { InProcessQueue } = await import(
    new URL('../backend/dist/scale/queue.js', import.meta.url)
  );
  const q = new InProcessQueue(2, 50, 60000, 10);
  let done = 0;
  q.register('slow', async () => {
    await sleep(50);
    done++;
  });
  q.register('poison', async () => {
    throw new Error('synthetic poison');
  });
  let accepted = 0,
    shed = 0;
  for (let i = 0; i < 90; i++) {
    try {
      await q.enqueue('slow', { i }, { idempotencyKey: `k${i}` });
      accepted++;
    } catch {
      shed++;
    }
  }
  const dupe = await q
    .enqueue('slow', {}, { idempotencyKey: 'k0' })
    .catch((e) => ({ error: e.message }));
  const t0 = Date.now();
  await q.drain();
  const drainMs = Date.now() - t0;
  await q.enqueue('poison', {});
  await q.drain();
  results.phases.queue = {
    accepted,
    shed,
    deduped: dupe.deduped === true,
    done,
    deadLetters: q.deadLetters().length,
    drainMs,
  };
  check(
    'queue',
    shed > 0 &&
      dupe.deduped === true &&
      done === accepted &&
      q.deadLetters().length === 1,
    `accepted=${accepted} shed=${shed} done=${done} dead=${q.deadLetters().length} drainMs=${drainMs}`,
  );
}

// ---- 4 DB slow: 4s ACCESS EXCLUSIVE lock on users ----
{
  const lock = spawn(
    process.env.PSQL,
    [
      '-h',
      '127.0.0.1',
      '-p',
      process.env.PGPORT,
      '-U',
      process.env.PGUSER,
      '-d',
      process.env.PGDATABASE,
      '-c',
      'BEGIN; LOCK TABLE users IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(4); COMMIT;',
    ],
    { env: { ...process.env, LD_LIBRARY_PATH: process.env.PG_LIB || '' } },
  );
  const lockDone = new Promise((r) => lock.on('close', r));
  await sleep(500);
  const healthLat = [],
    authOut = [];
  const jobs = [];
  for (let i = 0; i < 10; i++)
    jobs.push(req('/health').then((r) => healthLat.push(r.ms)));
  for (let i = 0; i < 10; i++)
    jobs.push(
      req('/auth/me', { token: tokens[0] }).then((r) => authOut.push(r)),
    );
  await Promise.all(jobs);
  await lockDone;
  healthLat.sort((a, b) => a - b);
  const maxAuth = Math.max(...authOut.map((r) => r.ms));
  const rec = await loadPhase('dbSlowRecovery', {
    requests: 100,
    concurrency: 10,
    token: tokens[0],
  });
  results.phases.dbSlow = {
    healthP95Ms: pct(healthLat, 0.95),
    authStatuses: authOut.map((r) => r.status),
    authMaxMs: Math.round(maxAuth),
  };
  check(
    'dbSlow',
    pct(healthLat, 0.95) < GATES.healthP95DuringDbSlowMs &&
      maxAuth < GATES.maxHangMs &&
      rec.errors === 0,
    `healthP95=${pct(healthLat, 0.95)} authMax=${Math.round(maxAuth)} auth=${authOut.map((r) => r.status).join(',')} recoveryErrors=${rec.errors}`,
  );
}

// ---- 5 backup under load (pg_dump + platform backup if enabled) ----
{
  const dumpFile = process.env.BACKUP_FILE || '/var/tmp/p5e-backup.dump';
  const loadP = loadPhase('backupUnderLoad', {
    requests: 400,
    concurrency: 20,
    token: tokens[0],
  });
  const t0 = Date.now();
  let dumpOk = false,
    listCount = 0,
    dumpErr = '';
  try {
    await execFileP(
      process.env.PG_DUMP,
      [
        '-h',
        '127.0.0.1',
        '-p',
        process.env.PGPORT,
        '-U',
        process.env.PGUSER,
        '-d',
        process.env.PGDATABASE,
        '-Fc',
        '-f',
        dumpFile,
      ],
      {
        env: { ...process.env, LD_LIBRARY_PATH: process.env.PG_LIB || '' },
        timeout: 120000,
      },
    );
    const { stdout } = await execFileP(
      process.env.PG_RESTORE,
      ['--list', dumpFile],
      {
        env: { ...process.env, LD_LIBRARY_PATH: process.env.PG_LIB || '' },
        timeout: 60000,
      },
    );
    listCount = stdout.split('\n').filter(Boolean).length;
    dumpOk = true;
  } catch (e) {
    dumpErr = String(e.message || e).slice(0, 200);
  }
  const dumpMs = Date.now() - t0;
  let platform = { attempted: false };
  if (ownerToken) {
    const st = await req('/admin/backups/status', { token: ownerToken });
    platform = {
      attempted: true,
      enabled: st.json?.enabled ?? null,
      statusCode: st.status,
    };
    if (st.json?.enabled) {
      const load2 = loadPhase('platformBackupUnderLoad', {
        requests: 300,
        concurrency: 20,
        token: tokens[0],
      });
      const created = await req('/admin/backups', {
        token: ownerToken,
        method: 'POST',
        body: {},
        timeoutMs: 180000,
      });
      const l2 = await load2;
      platform = {
        ...platform,
        createStatus: created.status,
        backupStatus: created.json?.status ?? null,
        sizeBytes: created.json?.sizeBytes ?? null,
        tablesCount: created.json?.tablesCount ?? null,
        rowsTotal: created.json?.rowsTotal ?? null,
        loadErrors: l2.errors,
        loadP95Ms: l2.p95Ms,
      };
    }
  }
  const l = await loadP;
  const size = existsSync(dumpFile) ? statSync(dumpFile).size : 0;
  results.phases.backup = {
    dumpOk,
    dumpMs,
    dumpBytes: size,
    restoreListEntries: listCount,
    dumpErr,
    platform,
  };
  const platformOk =
    !platform.attempted ||
    !platform.enabled ||
    (platform.createStatus >= 200 &&
      platform.createStatus < 300 &&
      platform.backupStatus === 'ready');
  check(
    'backup',
    dumpOk &&
      size > 0 &&
      listCount > 0 &&
      l.errorRate < GATES.backupLoadErrorRate &&
      platformOk,
    `dump=${dumpOk} bytes=${size} list=${listCount} loadErr=${l.errors}/${l.requests} p95=${l.p95Ms} platform=${JSON.stringify(platform)}`,
  );
}

// ---- 6 DB down / recovery without API restart ----
{
  const pidBefore = apiPid();
  await execFileP(
    'su',
    [
      'nobody',
      '-s',
      '/bin/bash',
      '-c',
      `LD_LIBRARY_PATH=${process.env.PG_LIB} ${process.env.PG_CTL} -D ${process.env.PGDATA} -m immediate stop`,
    ],
    { timeout: 30000 },
  ).catch((e) => {
    results.phases.dbDownStopErr = String(e.message).slice(0, 200);
  });
  await sleep(1000);
  const health = await req('/health');
  const ready = await req('/health/ready');
  const auth = await req('/auth/me', { token: tokens[0] });
  const t0 = Date.now();
  await execFileP(
    'su',
    [
      'nobody',
      '-s',
      '/bin/bash',
      '-c',
      `LD_LIBRARY_PATH=${process.env.PG_LIB} ${process.env.PG_CTL} -D ${process.env.PGDATA} -o '-p ${process.env.PGPORT} -h 127.0.0.1 -k ${process.env.PGSOCKET_DIR}' -l ${process.env.PGSOCKET_DIR}/pg.log start`,
    ],
    { timeout: 60000 },
  );
  let readyMs = null;
  while (Date.now() - t0 < GATES.dbRecoveryMs) {
    const r = await req('/health/ready');
    if (r.status === 200) {
      readyMs = Date.now() - t0;
      break;
    }
    await sleep(500);
  }
  const rec = await loadPhase('dbDownRecovery', {
    requests: 100,
    concurrency: 10,
    token: tokens[0],
  });
  results.phases.dbDown = {
    health: health.status,
    ready: ready.status,
    readyMsBounded: Math.round(ready.ms),
    authStatus: auth.status,
    authMs: Math.round(auth.ms),
    recoveryReadyMs: readyMs,
    apiPidBefore: pidBefore,
    apiPidAfter: apiPid(),
  };
  check(
    'dbDown',
    health.status === 200 &&
      ready.status === 503 &&
      auth.status === 503 &&
      auth.ms < GATES.maxHangMs &&
      readyMs !== null &&
      apiPid() === pidBefore &&
      rec.errors === 0,
    `health=${health.status} ready=${ready.status} auth=${auth.status}/${Math.round(auth.ms)}ms recovered=${readyMs}ms samePid=${apiPid() === pidBefore} recErr=${rec.errors}`,
  );
}

// ---- 7 worker (API) crash -9 mid-load + restart ----
{
  const pid = apiPid();
  const inflight = loadPhase('workerCrashInflight', {
    requests: 200,
    concurrency: 20,
    token: tokens[0],
  });
  await sleep(400);
  if (!pid)
    throw new Error(
      'worker-crash: no verified API pid (see apiPid guard) — refusing to kill',
    );
  process.kill(pid, 'SIGKILL');
  const crashed = await inflight;
  const t0 = Date.now();
  const child = spawn('bash', ['-lc', process.env.API_START_CMD], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  let readyMs = null;
  while (Date.now() - t0 < GATES.workerRecoveryMs) {
    const r = await req('/health/ready');
    if (r.status === 200) {
      readyMs = Date.now() - t0;
      break;
    }
    await sleep(1000);
  }
  // fresh token after restart (sessions are DB-backed; old should also work)
  const oldTokenMe = await req('/auth/me', { token: tokens[0] });
  const rec = await loadPhase('workerCrashRecovery', {
    requests: 150,
    concurrency: 15,
    token: tokens[0],
  });
  results.phases.workerCrash = {
    killedPid: pid,
    newPid: apiPid(),
    inflightStatuses: crashed.statuses,
    inflightMaxMs: crashed.maxMs,
    recoveryReadyMs: readyMs,
    oldTokenMeStatus: oldTokenMe.status,
  };
  check(
    'workerCrash',
    crashed.maxMs < GATES.maxHangMs && readyMs !== null && rec.errors === 0,
    `inflight=${JSON.stringify(crashed.statuses)} max=${crashed.maxMs}ms ready=${readyMs}ms oldToken=${oldTokenMe.status} recErr=${rec.errors}`,
  );
}

results.finishedAt = new Date().toISOString();
results.allPass = allPass;
if (process.env.OUT)
  writeFileSync(process.env.OUT, JSON.stringify(results, null, 2));
console.log(
  JSON.stringify(
    {
      allPass,
      phases: Object.fromEntries(
        Object.entries(results.phases).map(([k, v]) => [k, v.pass ?? v]),
      ),
    },
    null,
    2,
  ),
);
process.exit(allPass ? 0 : 1);
