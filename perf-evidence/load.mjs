#!/usr/bin/env node
// Local staging load tool (no deps). Modes:
//  bench  --base URL --seconds N --conc C --mix vendors,products,categories,health,vendor1,search
//  single --base URL --path /vendors?limit=100 [--save file]
// Token via PERF_TOKEN env only (never argv — visible in ps).
// SAFETY (coverage-infra P1-2): loopback targets only by default;
// any non-loopback host needs ALLOW_NONLOOPBACK_LOAD=I_UNDERSTAND +
// ALLOW_LOAD_HOST=<exact host>, production hosts additionally
// ALLOW_PROD_LOAD=I_UNDERSTAND. seconds<=3600, conc<=50, per-request
// timeout, --save confined to perf-evidence/results/ or /tmp and
// never overwrites an existing file.
import fs from 'node:fs';
import path from 'node:path';
const args = {};
for (let i = 3; i < process.argv.length; i += 2) {
  const k = (process.argv[i] || '').replace(/^--/, '');
  if (
    !['base', 'seconds', 'conc', 'mix', 'path', 'save'].includes(k) ||
    process.argv[i + 1] === undefined
  ) {
    console.error(
      `unknown/incomplete argument: ${process.argv[i]} (token goes in PERF_TOKEN env, never argv)`,
    );
    process.exit(2);
  }
  args[k] = process.argv[i + 1];
}
const base = (args.base || 'http://127.0.0.1:3541').replace(/\/$/, '');
const PROD_HOSTS = [
  'diarb-negm-production.up.railway.app',
  'ahmed99220022-create.github.io',
  'diarb-negm.pages.dev',
  'diarb-negm.onrender.com',
];
const PROD_SUFFIXES = [
  '.up.railway.app',
  '.pages.dev',
  '.onrender.com',
  '.hf.space',
];
{
  let u;
  try {
    u = new URL(base);
  } catch {
    console.error(`--base is not a valid URL: ${base}`);
    process.exit(2);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    console.error('--base must be http(s)');
    process.exit(2);
  }
  if (u.username || u.password) {
    console.error('--base must not carry credentials');
    process.exit(2);
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const isProd =
    PROD_HOSTS.includes(host) || PROD_SUFFIXES.some((x) => host.endsWith(x));
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    if (process.env.ALLOW_LOAD_HOST !== host) {
      console.error(
        `Refusing non-loopback load target ${host}: set ALLOW_LOAD_HOST=${host} plus ALLOW_NONLOOPBACK_LOAD=I_UNDERSTAND (staging) or ALLOW_PROD_LOAD=I_UNDERSTAND (production).`,
      );
      process.exit(2);
    }
    if (isProd && process.env.ALLOW_PROD_LOAD !== 'I_UNDERSTAND') {
      console.error(`Refusing production host ${host}.`);
      process.exit(2);
    }
    if (!isProd && process.env.ALLOW_NONLOOPBACK_LOAD !== 'I_UNDERSTAND') {
      console.error(`Refusing non-loopback load target ${host}.`);
      process.exit(2);
    }
  }
}
const headers = process.env.PERF_TOKEN
  ? { authorization: `Bearer ${process.env.PERF_TOKEN}` }
  : {};
const mode = process.argv[2];

async function one(path) {
  const t0 = performance.now();
  try {
    const r = await fetch(base + path, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    const buf = await r.arrayBuffer();
    return {
      ms: performance.now() - t0,
      status: r.status,
      bytes: buf.byteLength,
      body: Buffer.from(buf),
    };
  } catch (e) {
    return { ms: performance.now() - t0, status: 0, bytes: 0, err: String(e) };
  }
}
const pct = (a, p) =>
  a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : null;

if (mode === 'single') {
  const reqPath = args.path || '/vendors?limit=100';
  if (!reqPath.startsWith('/') || reqPath.startsWith('//')) {
    console.error('--path must be an absolute path on --base');
    process.exit(2);
  }
  const r = await one(reqPath);
  console.log(
    JSON.stringify({
      path: args.path,
      status: r.status,
      ms: +r.ms.toFixed(1),
      bytes: r.bytes,
    }),
  );
  if (args.save) {
    const dest = path.resolve(args.save);
    const allowed = [
      path.resolve(path.dirname(new URL(import.meta.url).pathname), 'results'),
      '/tmp',
    ];
    if (!allowed.some((d) => dest === d || dest.startsWith(d + path.sep))) {
      console.error('--save must be under perf-evidence/results/ or /tmp');
      process.exit(2);
    }
    fs.writeFileSync(dest, r.body, { flag: 'wx' }); // never overwrite
  }
} else if (mode === 'bench') {
  const seconds = +(args.seconds || 30),
    conc = +(args.conc || 10);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 3600) {
    console.error('--seconds must be 1..3600');
    process.exit(2);
  }
  if (!Number.isInteger(conc) || conc < 1 || conc > 50) {
    console.error('--conc must be an integer 1..50');
    process.exit(2);
  }
  const paths = {
    vendors: '/vendors?limit=100',
    vendors20: '/vendors?limit=20',
    products: '/products?limit=100',
    categories: '/categories',
    health: '/health',
    search: '/vendors?q=' + encodeURIComponent('قياس') + '&limit=20',
    vendor1: null, // filled below
  };
  if ((args.mix || '').includes('vendor1')) {
    const r = await one('/vendors?limit=1');
    const id = JSON.parse(r.body.toString())[0]?.id;
    paths.vendor1 = '/vendors/' + id;
  }
  const mix = (args.mix || 'vendors')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const m of mix)
    if (!(m in paths) || !paths[m]) {
      console.error(`unknown --mix entry: ${m}`);
      process.exit(2);
    }
  const lat = {},
    counts = {},
    errors = {};
  for (const m of mix) {
    lat[m] = [];
    counts[m] = 0;
    errors[m] = 0;
  }
  const deadline = Date.now() + seconds * 1000;
  let seq = 0;
  async function worker() {
    while (Date.now() < deadline) {
      const m = mix[seq++ % mix.length];
      const r = await one(paths[m]);
      counts[m]++;
      lat[m].push(r.ms);
      if (r.status !== 200) errors[m]++;
    }
  }
  const t0 = Date.now();
  await Promise.all(Array.from({ length: conc }, worker));
  const wall = (Date.now() - t0) / 1000;
  const out = {
    seconds: +wall.toFixed(1),
    conc,
    mix,
    totalReq: seq,
    rps: +(seq / wall).toFixed(1),
    byPath: {},
  };
  for (const m of mix) {
    const a = lat[m].sort((x, y) => x - y);
    out.byPath[m] = {
      n: counts[m],
      errors: errors[m],
      rps: +(counts[m] / wall).toFixed(1),
      p50: +pct(a, 50)?.toFixed(1),
      p95: +pct(a, 95)?.toFixed(1),
      p99: +pct(a, 99)?.toFixed(1),
      max: +a[a.length - 1]?.toFixed(1),
    };
  }
  console.log(JSON.stringify(out, null, 1));
} else {
  console.error('mode bench|single');
  process.exit(2);
}
