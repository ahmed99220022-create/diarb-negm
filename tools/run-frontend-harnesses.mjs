#!/usr/bin/env node
/* Runs every frontend/tests/*-harness.html in headless Chrome (CDP)
   against a localhost static server for frontend/ and fails on any
   FAIL line, a harness with zero PASS lines, or a timeout (F-04:
   the harnesses existed but nothing in CI ran them).
   Env: CHROME_BIN (default: google-chrome/chromium on PATH, then the
   local Playwright cache), HARNESS_ONLY (comma-separated substrings),
   HARNESS_TIMEOUT_MS (per harness, default 90000), FRONTEND_DIR.
   Known pre-existing failures live in
   tools/frontend-harness-baseline.json (exact FAIL names, verified
   identical on the base commit): the runner fails on any NEW
   failure; a baseline entry that now passes is reported so the
   baseline can shrink (not a failure: some are time-of-day slots). Regenerate: --write-baseline.
   A failing harness is retried once (fixed internal sleeps flake
   under load); both attempts are reported.
   Only this process's own Chrome child is killed, by PID. */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendDir = process.env.FRONTEND_DIR || path.join(root, 'frontend');
const only = (process.env.HARNESS_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
const timeoutMs = Number(process.env.HARNESS_TIMEOUT_MS || 90000);
let harnesses = fs
  .readdirSync(path.join(frontendDir, 'tests'))
  .filter((f) => f.endsWith('.html'))
  .sort();
if (only.length) {
  harnesses = harnesses.filter((f) => only.some((o) => f.includes(o)));
}
if (!harnesses.length) {
  console.error('no harnesses matched');
  process.exit(2);
}

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const name of [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
  ]) {
    const r = spawnSync('which', [name], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  const cache = path.join(process.env.HOME || '', '.cache/ms-playwright');
  if (fs.existsSync(cache)) {
    for (const dir of fs.readdirSync(cache).sort().reverse()) {
      const bin = path.join(cache, dir, 'chrome-linux64/chrome');
      if (fs.existsSync(bin)) return bin;
    }
  }
  return null;
}
const chromeBin = findChrome();
if (!chromeBin) {
  console.error('Chrome not found — set CHROME_BIN');
  process.exit(2);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.webmanifest': 'application/manifest+json',
};
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(frontendDir, urlPath === '/' ? 'index.html' : urlPath);
  if (
    !file.startsWith(frontendDir) ||
    !fs.existsSync(file) ||
    fs.statSync(file).isDirectory()
  ) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const cdpPort = 19000 + Math.floor(Math.random() * 2000);
const profile = fs.mkdtempSync('/tmp/dn-harness-profile-');
const chrome = spawn(
  chromeBin,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    `--remote-debugging-port=${cdpPort}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let chromeLog = '';
chrome.stderr.on('data', (d) => (chromeLog += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.json();
    } catch {
      /* chrome not up yet */
    }
    await sleep(200);
  }
  throw new Error('CDP not ready: ' + chromeLog.slice(-500));
}

const baselinePath = path.join(root, 'tools/frontend-harness-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');
const baseline =
  !writeBaseline && fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    : {};
const observed = {};
let failures = 0;
try {
  const targets = await waitJson(`http://127.0.0.1:${cdpPort}/json/list`);
  const ws = new WebSocket(
    targets.find((t) => t.type === 'page').webSocketDebuggerUrl,
  );
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const myId = ++id;
      pending.set(myId, res);
      ws.send(JSON.stringify({ id: myId, method, params }));
    });
  await send('Page.enable');
  await send('Runtime.enable');

  const runOnce = async (harness) => {
    const url = `http://127.0.0.1:${port}/tests/${harness}`;
    // Isolate attempts/harnesses: persisted lang/state from a prior
    // harness must not leak into the next (retry pollution).
    await send('Storage.clearDataForOrigin', {
      origin: `http://127.0.0.1:${port}`,
      storageTypes: 'all',
    });
    await send('Page.navigate', { url: 'about:blank' });
    await sleep(300);
    await send('Page.navigate', { url });
    const started = Date.now();
    let lastText = '';
    let stableSince = Date.now();
    let text = '';
    while (Date.now() - started < timeoutMs) {
      await sleep(500);
      const r = await send('Runtime.evaluate', {
        expression:
          "(function(){var o=document.getElementById('out');return o?o.textContent:'';})()",
        returnByValue: true,
      });
      text = r.result?.result?.value || '';
      if (text !== lastText) {
        lastText = text;
        stableSince = Date.now();
      } else if (
        text &&
        text !== 'RUNNING' &&
        Date.now() - stableSince > 2500 &&
        Date.now() - started > 4000
      ) {
        break;
      }
    }
    const lines = text.split('\n').filter(Boolean);
    const pass = lines.filter((l) => l.startsWith('PASS')).length;
    const failLines = lines.filter((l) => l.startsWith('FAIL'));
    const timedOut = Date.now() - started >= timeoutMs;
    // r3-ownerweb reports metrics + DONE instead of PASS/FAIL lines.
    const metricsDone =
      pass === 0 && lines.includes('DONE') && !failLines.length;
    return { pass, failLines, timedOut, text, metricsDone };
  };
  for (const harness of harnesses) {
    let r = await runOnce(harness);
    if (r.failLines.length || (r.pass === 0 && !r.metricsDone) || r.timedOut) {
      console.log(
        `HARNESS RETRY ${harness} (first attempt pass=${r.pass} fail=${r.failLines.length})`,
      );
      r = await runOnce(harness);
    }
    const failNames = r.failLines.map((l) =>
      l
        .replace(/^FAIL\s+/, '')
        .split(' ::')[0]
        .trim(),
    );
    observed[harness] = failNames;
    if (writeBaseline) {
      console.log(
        `HARNESS ${harness}: pass=${r.pass} fail=${failNames.length} ${failNames.join(',')}`,
      );
      continue;
    }
    const known = baseline[harness] || [];
    const newFails = failNames.filter((n) => !known.includes(n));
    const fixedKnown = known.filter((n) => !failNames.includes(n));
    if (newFails.length || (r.pass === 0 && !r.metricsDone) || r.timedOut) {
      failures++;
      console.log(
        `HARNESS FAIL ${harness}: pass=${r.pass} fail=${failNames.length}` +
          (r.timedOut ? ' TIMEOUT' : ''),
      );
      for (const l of r.failLines) console.log('  ' + l);
      if (r.pass === 0 && !r.metricsDone)
        console.log('  output: ' + r.text.slice(0, 500));
    } else if (known.length) {
      console.log(
        `HARNESS KNOWN-FAIL ${harness}: pass=${r.pass} known=${known.length} (${known.join(',')})` +
          (fixedKnown.length
            ? ' now-passing: ' + fixedKnown.join(',') + ' (shrink baseline)'
            : ''),
      );
    } else {
      console.log(
        `HARNESS PASS ${harness}: pass=${r.pass} fail=0` +
          (r.metricsDone ? ' (metrics DONE)' : ''),
      );
    }
  }
  if (writeBaseline) {
    const out = {};
    for (const [h, names] of Object.entries(observed))
      if (names.length) out[h] = names;
    fs.writeFileSync(baselinePath, JSON.stringify(out, null, 2) + '\n');
    console.log('baseline written: ' + JSON.stringify(out));
  }
  ws.close();
} finally {
  try {
    chrome.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
if (failures) {
  console.error(`frontend harnesses: ${failures} failing`);
  process.exit(1);
}
console.log(`frontend harnesses: all ${harnesses.length} passed`);
