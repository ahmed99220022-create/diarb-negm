#!/usr/bin/env node
// Lint the inline <script> blocks of frontend/index.html (66k+ lines)
// with real eslint — adversarial audit 2026-12-21 (round 2): CI only
// syntax-checked the blocks (node --check), so duplicate keys,
// unreachable code, undefined names, redeclared functions etc. in
// the biggest file in the repo were invisible to lint.
//
// How: every inline block is extracted and placed back at its exact
// line offset in one concatenated script (the blocks share one
// global scope in the browser, in document order), then eslint's
// recommended rules run over it with browser globals. Names the app
// itself publishes as window.<name> = ... are declared as writable
// globals (bare references to them are legal in the browser).
//
// Legacy debt: the file predates linting, so a checked-in baseline
// (tools/lint-frontend-inline-baseline.json) records the current
// violations. ADV3: the baseline is a per-violation fingerprint
// multiset, not bare per-rule counts — fixing one violation and
// adding a different one of the same rule no longer nets to PASS.
// Fingerprint v2 (2026-12-22, baseline fingerprintVersion 2):
// rule + message + anchor + window. Anchor is the name of the
// nearest preceding named function definition (function NAME(,
// NAME = [async] function, NAME: [async] function, NAME = params
// =>; '' before any named function) — textual, precomputed once,
// so the same unused name in a different function is a different
// fingerprint. Window is the violation's statement segment on its
// own line, bounded by ; { } delimiters around its column,
// whitespace-collapsed, capped at 320 chars centred on the column
// when the segment is longer. Line numbers are NOT part of the
// fingerprint, and neither is the rest of the line: inserting
// lines above a baselined violation (a merge helper shifting it
// +25 lines) or editing a distant statement on the same long
// line (lines here reach 36k chars) does not re-fingerprint it —
// regression tests in ui-ci-adv2-frontend.spec.ts pin both, plus
// that a genuinely new unused var still fails. Fail-closed
// residuals, by design: editing inside the violation's own
// statement, renaming its anchor function, or inserting a named
// function between anchor and violation re-fingerprints it
// (new+shrunk) and needs a same-commit baseline regeneration;
// anchors/windows are textual, so delimiters or function-shaped
// text inside strings/comments can bound a window early — still
// deterministic, and any resulting change fails closed, never
// silently passes. Diagnosis kept from v1 (2026-12-22): the
// 779 -> 780 no-unused-vars growth on b240002b was NOT a
// line-shift artifact; 1ff06dd0 added a real unused catch(e)
// after the last baseline regeneration, so the parent already
// carried 780 vs the 779 baseline; that catch is now `catch{}`
// and the count is back to the documented 779 debt (not lowered,
// not absorbed). This tool FAILS on: a new or grown fingerprint,
// a shrunk fingerprint/count (regenerate the baseline in the
// same commit so the ratchet locks in — shrink is a failure, not
// a note), a changed inline-block count, a rule with no baseline
// entry, a baseline whose fingerprintVersion is not 2, or any
// fatal parse error. A spec pins the baseline count ceilings, so
// --write-baseline cannot quietly raise them in the same commit.
// New code gets no allowance.
//
// Usage: node tools/lint-frontend-inline.mjs [--write-baseline]
//          [--baseline=<path>] [htmlPath]
// Requires backend/node_modules (eslint, @eslint/js, globals) — the
// CI lint job installs backend deps before running `npm run lint`,
// which includes this tool.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'backend', 'package.json'));
const { Linter } = require('eslint');
const js = require('@eslint/js');
const globals = require('globals');

const args = process.argv.slice(2);
const writeBaseline = args.includes('--write-baseline');
const htmlPath =
  args.find((a) => !a.startsWith('--')) ??
  path.join(repoRoot, 'frontend', 'index.html');
const baselineArg = args.find((a) => a.startsWith('--baseline='));
const baselinePath = baselineArg
  ? baselineArg.slice('--baseline='.length)
  : path.join(repoRoot, 'tools', 'lint-frontend-inline-baseline.json');
// Coverage-infra P2-15: baseline/html paths confined to the repo or
// /tmp — automation with untrusted args must not write elsewhere.
for (const [label, p] of [
  ['baseline', baselinePath],
  ['html', htmlPath],
]) {
  const rp = path.resolve(p);
  if (!rp.startsWith(repoRoot + path.sep) && !rp.startsWith('/tmp/')) {
    console.error(
      `lint-frontend-inline: ${label} path must be inside the repo or /tmp: ${p}`,
    );
    process.exit(2);
  }
}

const html = fs.readFileSync(htmlPath, 'utf8');
const totalLines = html.split('\n').length;
const lines = new Array(totalLines).fill('');
const blockRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let blocks = 0;
let m;
while ((m = blockRe.exec(html)) !== null) {
  blocks += 1;
  const startLine = html.slice(0, m.index).split('\n').length - 1;
  m[1].split('\n').forEach((line, i) => {
    const at = startLine + i;
    lines[at] = lines[at] ? `${lines[at]} ${line}` : line;
  });
}
if (blocks === 0) {
  console.error(
    `lint-frontend-inline: no inline <script> blocks in ${htmlPath}`,
  );
  process.exit(1);
}
const code = lines.join('\n');

// window.<name> = ... publishes a browser global; bare references to
// it later are legal and must not read as no-undef.
const declared = new Set();
for (const hit of code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
  declared.add(hit[1]);
}
for (const hit of code.matchAll(/\bvar\s+([A-Za-z_$][\w$]*)/g)) {
  declared.add(hit[1]);
}
const published = {};
for (const hit of code.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\s*=/g)) {
  if (!declared.has(hit[1])) published[hit[1]] = 'writable';
}

const linter = new Linter();
const messages = linter.verify(
  code,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser, ...globals.es2021, ...published },
    },
    rules: js.configs.recommended.rules,
  },
  { filename: 'frontend-inline.js' },
);

const fatals = messages.filter((x) => x.fatal);
const counts = {};
for (const x of messages) {
  if (x.fatal) continue;
  const rule = x.ruleId ?? '(no-rule)';
  counts[rule] = (counts[rule] ?? 0) + 1;
}
const sortedCounts = Object.fromEntries(
  Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)),
);
// Per-violation fingerprints v2 (multiset per rule):
// rule + message + anchor + statement window (see header).
// Anchors are precomputed once over the concatenated code and
// located by binary search; windows scan only the violation's
// own line between ; { } delimiters.
const lineStarts = [];
{
  let at = 0;
  for (const line of lines) {
    lineStarts.push(at);
    at += line.length + 1;
  }
}
const anchors = [];
const anchorRe =
  /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(|\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b|\b([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?function\b|\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^()\n]{0,80}\)|[A-Za-z_$][\w$]*)\s*=>/g;
for (const hit of code.matchAll(anchorRe)) {
  anchors.push({
    offset: hit.index,
    name: hit[1] ?? hit[2] ?? hit[3] ?? hit[4],
  });
}
const anchorOf = (x) => {
  const offset =
    (lineStarts[x.line - 1] ?? 0) + Math.max((x.column ?? 1) - 1, 0);
  let lo = 0;
  let hi = anchors.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid].offset < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? anchors[lo - 1].name : '';
};
const windowOf = (x) => {
  const line = lines[x.line - 1] ?? '';
  const col = Math.min(Math.max((x.column ?? 1) - 1, 0), line.length);
  let start = col;
  while (start > 0 && !';{}'.includes(line[start - 1])) start -= 1;
  let end = col;
  while (end < line.length && !';{}'.includes(line[end])) end += 1;
  let segment = line.slice(start, end);
  if (segment.length > 320) {
    const at = col - start;
    const from = Math.max(0, Math.min(at - 160, segment.length - 320));
    segment = segment.slice(from, from + 320);
  }
  return segment.replace(/\s+/g, ' ').trim();
};
const fingerprintCache = new WeakMap();
const fingerprintOf = (x) => {
  let fp = fingerprintCache.get(x);
  if (fp === undefined) {
    fp = createHash('sha256')
      .update(
        `${x.ruleId ?? '(no-rule)'}\0${x.message}\0${anchorOf(x)}\0${windowOf(x)}`,
      )
      .digest('hex')
      .slice(0, 16);
    fingerprintCache.set(x, fp);
  }
  return fp;
};
const fingerprints = {};
for (const x of messages) {
  if (x.fatal) continue;
  const rule = x.ruleId ?? '(no-rule)';
  fingerprints[rule] ??= {};
  const fp = fingerprintOf(x);
  fingerprints[rule][fp] = (fingerprints[rule][fp] ?? 0) + 1;
}
const sortedFingerprints = Object.fromEntries(
  Object.entries(fingerprints)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, fps]) => [
      rule,
      Object.fromEntries(
        Object.entries(fps).sort(([a], [b]) => a.localeCompare(b)),
      ),
    ]),
);

if (writeBaseline) {
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify(
      {
        note: 'Per-violation eslint fingerprints v2 (rule+message+nearest preceding named function anchor+statement-bounded window) for frontend/index.html inline JS. Ratchet: fingerprints may only shrink; regenerate in the same commit. Regenerate with: node tools/lint-frontend-inline.mjs --write-baseline',
        fingerprintVersion: 2,
        blocks,
        counts: sortedCounts,
        fingerprints: sortedFingerprints,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `lint-frontend-inline: baseline written (${blocks} blocks, ${JSON.stringify(sortedCounts)})`,
  );
  process.exit(fatals.length ? 1 : 0);
}

let failed = false;
for (const f of fatals) {
  failed = true;
  console.error(`FATAL ${htmlPath}:${f.line}:${f.column} ${f.message}`);
}

let baseline = { counts: {}, fingerprints: {} };
if (fs.existsSync(baselinePath)) {
  baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (!baseline.fingerprints) {
    console.error(
      'lint-frontend-inline: baseline has no fingerprints (pre-ADV3 format) — regenerate with --write-baseline',
    );
    failed = true;
    baseline.fingerprints = {};
  }
  if (baseline.fingerprintVersion !== 2) {
    console.error(
      `lint-frontend-inline: baseline fingerprintVersion is ${baseline.fingerprintVersion ?? '(missing)'}, tool computes v2 (rule+message+anchor+window) — regenerate with --write-baseline in the same commit`,
    );
    failed = true;
  }
} else {
  console.error(
    'lint-frontend-inline: baseline file missing — run with --write-baseline',
  );
  failed = true;
}
if (baseline.blocks !== blocks) {
  failed = true;
  console.error(
    `lint-frontend-inline: inline block count changed ${baseline.blocks} -> ${blocks} — regenerate the baseline in the same commit if intended`,
  );
}

// ADV4 P2-6: a rule present only in baseline.fingerprints (no
// counts entry) used to be silently ignored; it is part of the
// rule set now, and baseline internal consistency (fingerprint
// multiset sum == count, both directions) is enforced below.
const rules = new Set([
  ...Object.keys(sortedCounts),
  ...Object.keys(baseline.counts ?? {}),
  ...Object.keys(baseline.fingerprints ?? {}),
]);
for (const rule of [...rules].sort()) {
  const now = sortedCounts[rule] ?? 0;
  const allowed = baseline.counts?.[rule] ?? 0;
  if (now > allowed) {
    failed = true;
    console.error(
      `lint-frontend-inline: ${rule} grew ${allowed} -> ${now} (new violations in frontend/index.html inline JS)`,
    );
    for (const x of messages
      .filter((y) => (y.ruleId ?? '(no-rule)') === rule)
      .slice(0, 10)) {
      console.error(`  ${htmlPath}:${x.line}:${x.column} ${x.message}`);
    }
  } else if (now < allowed) {
    failed = true;
    console.error(
      `lint-frontend-inline: ${rule} shrank ${allowed} -> ${now}; regenerate the baseline (--write-baseline) in the same commit to lock this in`,
    );
  }
  // Fingerprint multiset: a swapped violation (same count, new
  // fingerprint) fails here even when the count check passes.
  const nowFps = sortedFingerprints[rule] ?? {};
  const baseFps = baseline.fingerprints?.[rule] ?? {};
  const baseFpTotal = Object.values(baseFps).reduce((a, b) => a + b, 0);
  if (baseFpTotal !== allowed) {
    failed = true;
    console.error(
      `lint-frontend-inline: baseline inconsistent for ${rule}: counts=${allowed} but fingerprints sum=${baseFpTotal} — regenerate the baseline (--write-baseline)`,
    );
  }
  for (const fp of new Set([...Object.keys(nowFps), ...Object.keys(baseFps)])) {
    const n = nowFps[fp] ?? 0;
    const b = baseFps[fp] ?? 0;
    if (n > b) {
      failed = true;
      console.error(
        `lint-frontend-inline: ${rule} new violation fingerprint ${fp} (${b} -> ${n})`,
      );
      for (const x of messages
        .filter(
          (y) =>
            !y.fatal &&
            (y.ruleId ?? '(no-rule)') === rule &&
            fingerprintOf(y) === fp,
        )
        .slice(0, 5)) {
        console.error(`  ${htmlPath}:${x.line}:${x.column} ${x.message}`);
      }
    } else if (n < b) {
      failed = true;
      console.error(
        `lint-frontend-inline: ${rule} fingerprint ${fp} shrank ${b} -> ${n}; regenerate the baseline (--write-baseline) in the same commit`,
      );
    }
  }
}

console.log(
  `lint-frontend-inline: ${blocks} inline blocks, counts ${JSON.stringify(sortedCounts)}${failed ? ' — FAIL' : ' — OK (within baseline)'}`,
);
process.exit(failed ? 1 : 0);
