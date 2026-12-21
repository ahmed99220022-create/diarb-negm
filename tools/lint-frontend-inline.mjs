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
// per-rule counts. This tool FAILS when any rule's count grows above
// its baseline, when a rule with no baseline entry fires at all, or
// on any fatal parse error. Counts may only shrink; when they do,
// regenerate the baseline with --write-baseline in the same commit
// so the ratchet keeps tightening. New code gets no allowance.
//
// Usage: node tools/lint-frontend-inline.mjs [--write-baseline] [htmlPath]
// Requires backend/node_modules (eslint, @eslint/js, globals) — the
// CI lint job installs backend deps before running `npm run lint`,
// which includes this tool.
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
const baselinePath = path.join(
  repoRoot,
  'tools',
  'lint-frontend-inline-baseline.json',
);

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

if (writeBaseline) {
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify(
      {
        note: 'Per-rule eslint counts for frontend/index.html inline JS. Ratchet: counts may only shrink. Regenerate with: node tools/lint-frontend-inline.mjs --write-baseline',
        blocks,
        counts: sortedCounts,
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

let baseline = { counts: {} };
if (fs.existsSync(baselinePath)) {
  baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
} else {
  console.error(
    'lint-frontend-inline: baseline file missing — run with --write-baseline',
  );
  failed = true;
}

const rules = new Set([
  ...Object.keys(sortedCounts),
  ...Object.keys(baseline.counts ?? {}),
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
    console.log(
      `lint-frontend-inline: ${rule} shrank ${allowed} -> ${now}; regenerate the baseline (--write-baseline) to lock this in`,
    );
  }
}

console.log(
  `lint-frontend-inline: ${blocks} inline blocks, counts ${JSON.stringify(sortedCounts)}${failed ? ' — FAIL' : ' — OK (within baseline)'}`,
);
process.exit(failed ? 1 : 0);
