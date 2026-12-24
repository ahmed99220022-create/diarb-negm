// Zero-dependency load smoke (Phase3 Team C): reproducible on any
// box with Node >= 18, no k6 install needed. This is a SMOKE GATE
// (does the target answer the guest journeys correctly and fast
// enough at trivial load), NOT a capacity claim — stage evidence
// rules live in load/README.md. Refuses known production hosts
// exactly like load/k6/lib.js.
//
//   BASE_URL=http://localhost:3001 node load/smoke.mjs
//   BASE_URL=http://localhost:3001 REQUESTS=200 CONCURRENCY=10 \
//     P95_BUDGET_MS=2000 node load/smoke.mjs
//
// Exit 0 = all requests 200 and p95 within budget. JSON summary
// on stdout; failures listed on stderr.
const BASE = (process.env.BASE_URL || '').replace(/\/$/, '');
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
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];
function isProdHost(host) {
  return (
    PROD_HOSTS.includes(host) || PROD_SUFFIXES.some((s) => host.endsWith(s))
  );
}
if (!BASE) {
  console.error('BASE_URL is required (staging/local URL)');
  process.exit(2);
}
let u;
try {
  u = new URL(BASE);
} catch {
  console.error(`BASE_URL is not a valid URL: ${BASE}`);
  process.exit(2);
}
if (u.protocol !== 'http:' && u.protocol !== 'https:') {
  console.error(`BASE_URL must be http(s), got ${u.protocol}`);
  process.exit(2);
}
if (u.username || u.password) {
  console.error('BASE_URL must not carry credentials');
  process.exit(2);
}
const host = u.hostname.toLowerCase().replace(/\.$/, '');
if (!LOOPBACK_HOSTS.includes(host)) {
  // Allowlist (coverage-infra P1-1): any non-loopback host needs a
  // double confirmation naming the exact host; production hosts
  // (incl. Render/HF/custom suffixes) need the prod confirmation.
  if (process.env.ALLOW_LOAD_HOST !== host) {
    console.error(
      `Refusing non-loopback load target ${host}: set ALLOW_LOAD_HOST=${host} plus ALLOW_NONLOOPBACK_LOAD=I_UNDERSTAND (staging) or ALLOW_PROD_LOAD=I_UNDERSTAND (production).`,
    );
    process.exit(2);
  }
  if (isProdHost(host) && process.env.ALLOW_PROD_LOAD !== 'I_UNDERSTAND') {
    console.error(`Refusing to load-test production host ${host}.`);
    process.exit(2);
  }
  if (
    !isProdHost(host) &&
    process.env.ALLOW_NONLOOPBACK_LOAD !== 'I_UNDERSTAND'
  ) {
    console.error(`Refusing non-loopback load target ${host}.`);
    process.exit(2);
  }
}
const REQUESTS = Math.max(
  1,
  Math.min(100000, Number(process.env.REQUESTS || 100) || 100),
);
const CONCURRENCY = Math.max(
  1,
  Math.min(200, Number(process.env.CONCURRENCY || 10) || 10),
);
const P95_BUDGET_MS = Math.max(
  1,
  Number(process.env.P95_BUDGET_MS || 2000) || 2000,
);
const PATHS = [
  '/health',
  '/categories',
  '/vendors?limit=100',
  '/products?limit=100',
];

const latencies = [];
const failures = [];
let next = 0;
async function worker() {
  for (;;) {
    const i = next++;
    if (i >= REQUESTS) return;
    const path = PATHS[i % PATHS.length];
    const t0 = performance.now();
    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      await res.arrayBuffer(); // drain: latency includes the body
      latencies.push(performance.now() - t0);
      if (res.status !== 200) failures.push(`${path} -> ${res.status}`);
    } catch (e) {
      latencies.push(performance.now() - t0);
      failures.push(`${path} -> ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
const started = Date.now();
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
const wallMs = Date.now() - started;
latencies.sort((a, b) => a - b);
const pct = (q) =>
  Math.round(
    latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))],
  );
const summary = {
  base: BASE,
  requests: REQUESTS,
  concurrency: CONCURRENCY,
  failures: failures.length,
  wallMs,
  rps: Math.round((REQUESTS / wallMs) * 1000),
  p50Ms: pct(0.5),
  p95Ms: pct(0.95),
  p99Ms: pct(0.99),
  p95BudgetMs: P95_BUDGET_MS,
  note: 'smoke gate only — no capacity claim (see load/README.md)',
};
console.log(JSON.stringify(summary, null, 2));
if (failures.length) {
  console.error(
    `FAIL: ${failures.length} failed request(s), first: ${failures[0]}`,
  );
  process.exit(1);
}
if (summary.p95Ms > P95_BUDGET_MS) {
  console.error(`FAIL: p95 ${summary.p95Ms}ms > budget ${P95_BUDGET_MS}ms`);
  process.exit(1);
}
