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
// multiset (rule + message + trimmed source line; line numbers are
// excluded so unrelated shifts stay green), not bare per-rule
// counts — fixing one violation and adding a different one of the
// same rule no longer nets to PASS. Line numbers are NOT part of
// the fingerprint: inserting lines above a baselined violation
// (a merge helper shifting it +25 lines) does not re-fingerprint
// it — regression tests in ui-ci-adv2-frontend.spec.ts pin that,
// plus that a genuinely new unused var still fails. Diagnosis
// (2026-12-22): the 779 -> 780 no-unused-vars growth on b240002b
// was NOT a line-shift artifact; the fingerprint recomputes
// identically at both line numbers (5c0af336591fbf66). 1ff06dd0
// added a real unused catch(e) after the last baseline
// regeneration, so the parent already carried 780 vs the 779
// baseline; that catch is now `catch{}` and the count is back
// to the documented 779 debt (not lowered, not absorbed).
// Known remaining fragility: the fingerprint includes the whole
// trimmed source line, so editing an unrelated part of a long
// line that carries a baselined violation re-fingerprints it
// (new+shrunk). A context-window fingerprint (function anchor +
// statement-bounded window) is the fix, but it changes every
// fingerprint and must land with a regenerated baseline in the
// same commit; regenerating needs a full eslint verify of this
// file (>384MB live heap), so it must be done where that fits,
// never by hand-editing hashes. This tool FAILS on: a new or
// grown fingerprint, a shrunk fingerprint/count (regenerate the
// baseline in the same commit so the ratchet locks in — shrink is
// a failure, not a note), a changed inline-block count, a rule
// with no baseline entry, or any fatal parse error. A spec pins
// the baseline count ceilings, so --write-baseline cannot quietly
// raise them in the same commit. New code gets no allowance.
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
for (const [label, p] of [['baseline', baselinePath], ['html', htmlPath]]) {
  const rp = path.resolve(p);
  if (!rp.startsWith(repoRoot + path.sep) && !rp.startsWith('/tmp/')) {
    console.error(`lint-frontend-inline: ${label} path must be inside the repo or /tmp: ${p}`);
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
// Per-violation fingerprints (multiset per rule).
const fingerprintOf = (x) =>
  createHash('sha256')
    .update(
      `${x.ruleId ?? '(no-rule)'}\0${x.message}\0${(lines[x.line - 1] ?? '').trim()}`,
    )
    .digest('hex')
    .slice(0, 16);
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
        note: 'Per-violation eslint fingerprints (rule+message+line) for frontend/index.html inline JS. Ratchet: fingerprints may only shrink; regenerate in the same commit. Regenerate with: node tools/lint-frontend-inline.mjs --write-baseline',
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
