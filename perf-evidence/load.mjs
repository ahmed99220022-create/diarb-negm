#!/usr/bin/env node
// Local staging load tool (no deps). Modes:
//  bench  --base URL --seconds N --conc C --mix vendors,products,categories,health,vendor1,search [--token T]
//  single --base URL --path /vendors?limit=100 [--token T] [--save file]
import fs from 'node:fs';
const args = {};
for (let i = 3; i < process.argv.length; i += 2)
  args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const base = args.base || 'http://127.0.0.1:3541';
const headers = args.token ? { authorization: `Bearer ${args.token}` } : {};
const mode = process.argv[2];

async function one(path) {
  const t0 = performance.now();
  try {
    const r = await fetch(base + path, { headers });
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
  const r = await one(args.path || '/vendors?limit=100');
  console.log(
    JSON.stringify({
      path: args.path,
      status: r.status,
      ms: +r.ms.toFixed(1),
      bytes: r.bytes,
    }),
  );
  if (args.save) fs.writeFileSync(args.save, r.body);
} else if (mode === 'bench') {
  const seconds = +(args.seconds || 30),
    conc = +(args.conc || 10);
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
