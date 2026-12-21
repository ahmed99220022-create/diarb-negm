#!/usr/bin/env node
/** .env.example drift gate (ops/env-example-drift-20261215).
 *
 *  Fails when backend code reads an environment variable that is not
 *  documented in backend/.env.example (active or commented-out), and
 *  when .env.example documents a variable no scanned code reads
 *  (stale entry). Duplicate keys in the example also fail.
 *
 *  Scanned scope (the shipped backend + its operator tools):
 *    - backend/src/**\/*.ts   (excluding *.spec.ts — tests set their
 *      own harness vars, e.g. API_BASE / E2E_*, which are not
 *      operator configuration)
 *    - backend/tools/**\/*.js (excluding this file, whose allowlist
 *      names would otherwise count as "reads")
 *  Out of scope by design: frontend (no env config), load/ and
 *  tools/ at repo root (local harnesses), CI scripts, and
 *  infra/compose/.env.example (its four interpolated vars are
 *  checked against docker-compose.staging.yml by eye; see that
 *  file's header).
 *
 *  Read patterns recognised:
 *    process.env.NAME / env.NAME
 *    process.env['NAME'] / env['NAME']
 *    helper(env, 'NAME') / helper(process.env, 'NAME') — flag/intIn/intEnv/boolEnv/present/opsBool/
 *      observabilityFlag/parseBoolEnv and any other (env, 'NAME')
 *      call; sub('NAME') / p2('NAME') in scale/locale config
 *    named string arrays that enumerate env names:
 *      RAILWAY_MARKERS, RENDER_MARKERS, OFFSITE_REQUIRED_VARS,
 *      ENV_VAR_NAMES_EXPECTED, and the literal arrays in prod-env.ts
 *      (gmail/supa/scale-sub/rate-limit tuples)
 *    AUTH_(IDLE|ABSOLUTE)_SESSION_DAYS_(ADMIN|CUSTOMER) literals
 *      (session-policy.ts picks the key by role)
 *
 *  Allowlist (read in code, deliberately NOT in .env.example):
 *    WIPE_TEST_PAUSE_IN_SEED_AFTER and WIPE_TEST_PAUSE_<PHASE>_MS
 *      — test-only failure injection (reset.module.ts); forbidden
 *        in production by assertProductionConfig, so documenting
 *        them as settable config would invite exactly the stray
 *        value the prod gate refuses. They are documented in
 *        reset.module.ts instead.
 *  Everything else — including platform-injected Railway/Render
 *  markers — is documented (commented) in .env.example, so removing
 *  that documentation fails this gate too.
 *
 *  Usage:  node tools/env-example-drift.js [--json]
 *  Exit 0 = no drift; 1 = drift (names listed); 2 = could not check.
 *  Also wired as backend/src/env-example-drift.spec.ts so the unit
 *  gate catches drift without a separate CI step. */
'use strict';
const fs = require('fs');
const path = require('path');

const BACKEND_DIR = path.join(__dirname, '..');

const ALLOWLIST = new Map([
  [
    'WIPE_TEST_PAUSE_IN_SEED_AFTER',
    'test-only failure injection (reset.module.ts); forbidden in production',
  ],
]);
const ALLOWLIST_PATTERNS = [
  [
    /^WIPE_TEST_PAUSE_[A-Z_]+_MS$/,
    'test-only failure injection (reset.module.ts); forbidden in production',
  ],
];

function isAllowlisted(name) {
  if (ALLOWLIST.has(name)) return true;
  return ALLOWLIST_PATTERNS.some(([re]) => re.test(name));
}

function walk(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walk(p, exts, out);
    } else if (exts.includes(path.extname(entry.name))) {
      out.push(p);
    }
  }
  return out;
}

/** Strip block and line comments so `process.env.X` mentioned in a
 *  comment does not count as a read. String literals are preserved
 *  (env names live in them); this is a scanner, not a parser, and
 *  the codebase has no comment markers inside relevant strings. */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

const NAME = '[A-Z][A-Z0-9_]*';
const PATTERNS = [
  new RegExp(`(?:process\\.env|\\benv)\\.(${NAME})`, 'g'),
  new RegExp(`(?:process\\.env|\\benv)\\[\\s*['"](${NAME})['"]\\s*\\]`, 'g'),
  // helper(env, 'NAME') — flag/intIn/intEnv/boolEnv/present/...
  new RegExp(`\\(\\s*(?:process\\.env|env)\\s*,\\s*['"](${NAME})['"]`, 'g'),
  // sub('NAME') / p2('NAME') closures in scale-config/locale-config
  new RegExp(`\\b(?:sub|p2)\\(\\s*['"](${NAME})['"]\\s*\\)`, 'g'),
  // session-policy.ts role-picked keys
  /['"](AUTH_(?:IDLE|ABSOLUTE)_SESSION_DAYS_(?:ADMIN|CUSTOMER))['"]/g,
];

/** Named arrays enumerating env names: parse the literals between
 *  the array's brackets. */
const NAMED_ARRAYS = [
  'RAILWAY_MARKERS',
  'RENDER_MARKERS',
  'OFFSITE_REQUIRED_VARS',
  'ENV_VAR_NAMES_EXPECTED',
];

function collectFromSource(src, file, into) {
  const clean = stripComments(src);
  const add = (name) => {
    if (!into.has(name)) into.set(name, new Set());
    into.get(name).add(file);
  };
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(clean)) !== null) add(m[1]);
  }
  for (const arr of NAMED_ARRAYS) {
    const start = clean.indexOf(arr);
    if (start === -1) continue;
    const open = clean.indexOf('[', start);
    const close = clean.indexOf(']', open);
    if (open === -1 || close === -1) continue;
    const body = clean.slice(open, close);
    for (const m of body.matchAll(new RegExp(`['"](${NAME})['"]`, 'g'))) {
      add(m[1]);
    }
  }
  // prod-env.ts literal tuples/arrays: ['GLOBAL_RATE_LIMIT_IP', MAX],
  // for (const sub of ['SCALE_CACHE_ENABLED', ...]), gmail/supa sets.
  if (file.endsWith(path.join('src', 'prod-env.ts'))) {
    for (const m of clean.matchAll(
      new RegExp(`\\[\\s*['"](${NAME})['"]`, 'g'),
    )) {
      add(m[1]);
    }
    for (const m of clean.matchAll(
      /(?:const (?:gmail|supa|parts) = \[)([^\]]*)\]/g,
    )) {
      for (const n of m[1].matchAll(new RegExp(`['"](${NAME})['"]`, 'g'))) {
        add(n[1]);
      }
    }
    for (const m of clean.matchAll(/of \[([^\]]*)\]/g)) {
      for (const n of m[1].matchAll(new RegExp(`['"](${NAME})['"]`, 'g'))) {
        add(n[1]);
      }
    }
  }
  // Dynamic test-pause keys: process.env[`WIPE_TEST_PAUSE_${phase}_MS`]
  for (const m of clean.matchAll(
    /process\.env\[`([A-Z_]+)\$\{[^}]+\}([A-Z_]*)`\]/g,
  )) {
    add(`${m[1]}<PHASE>${m[2]}`);
  }
}

function collectEnvVars(backendDir = BACKEND_DIR) {
  const into = new Map();
  const files = [
    ...walk(path.join(backendDir, 'src'), ['.ts']).filter(
      (f) => !f.endsWith('.spec.ts'),
    ),
    ...walk(path.join(backendDir, 'tools'), ['.js']).filter(
      (f) => path.basename(f) !== 'env-example-drift.js',
    ),
  ];
  for (const f of files) {
    collectFromSource(
      fs.readFileSync(f, 'utf8'),
      path.relative(backendDir, f),
      into,
    );
  }
  return into;
}

/** Parse .env.example: active `NAME=value` and commented
 *  `# NAME=value` both count as documented. Returns
 *  { documented: Map<name, {active, value}>, duplicates: [] }. */
function parseExample(text) {
  const documented = new Map();
  const duplicates = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    const [, comment, name, value] = m;
    if (documented.has(name)) duplicates.push(name);
    documented.set(name, { active: !comment, value: value.trim() });
  }
  return { documented, duplicates };
}

function check(backendDir = BACKEND_DIR) {
  const read = collectEnvVars(backendDir);
  const { documented, duplicates } = parseExample(
    fs.readFileSync(path.join(backendDir, '.env.example'), 'utf8'),
  );
  const missing = [];
  const allowlisted = [];
  for (const [name, files] of [...read.entries()].sort()) {
    if (documented.has(name)) continue;
    if (isAllowlisted(name) || name.includes('<PHASE>')) {
      allowlisted.push(name);
    } else {
      missing.push({ name, files: [...files].sort() });
    }
  }
  const extra = [...documented.keys()]
    .filter((name) => !read.has(name) && !isAllowlisted(name))
    .sort();
  return {
    readCount: read.size,
    documentedCount: documented.size,
    missing,
    extra,
    duplicates,
    allowlisted: allowlisted.sort(),
    ok: missing.length === 0 && extra.length === 0 && duplicates.length === 0,
  };
}

if (require.main === module) {
  let result;
  try {
    result = check();
  } catch (e) {
    console.error(`env-example-drift: could not check: ${e.message}`);
    process.exit(2);
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `env vars read in backend code: ${result.readCount}; ` +
        `documented in backend/.env.example: ${result.documentedCount}; ` +
        `allowlisted (test-only): ${result.allowlisted.join(', ') || 'none'}`,
    );
    for (const { name, files } of result.missing) {
      console.log(
        `MISSING from .env.example: ${name}  (read in ${files.join(', ')})`,
      );
    }
    for (const name of result.extra) {
      console.log(`EXTRA in .env.example (no scanned code reads it): ${name}`);
    }
    for (const name of result.duplicates) {
      console.log(`DUPLICATE in .env.example: ${name}`);
    }
    console.log(
      result.ok ? 'PASS: no .env.example drift' : 'FAIL: .env.example drift',
    );
  }
  process.exit(result.ok ? 0 : 1);
}

module.exports = {
  collectEnvVars,
  collectFromSource,
  parseExample,
  check,
  isAllowlisted,
  ALLOWLIST,
};
