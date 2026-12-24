#!/usr/bin/env node
/* i18n coverage: how many distinct Arabic UI strings in frontend/index.html
   are fully translated by the embedded DICT (exact or phrase composition),
   partially, or not at all. Run: node tools/i18n-coverage.mjs [--top N] */
import { readFileSync } from 'node:fs';
const html = readFileSync(
  new URL('../frontend/index.html', import.meta.url),
  'utf8',
);
const m = html.match(/var DICT = (\{[\s\S]*?\n\});/);
if (!m) {
  console.error('DICT not found');
  process.exit(2);
}
// Safe DICT parser (coverage-infra P1-9): never eval code extracted
// from the frontend file. DICT is a flat string->string literal;
// parse entries with a strict scanner and refuse anything else
// (getters, expressions, nested objects) instead of executing it.
function parseDictLiteral(src) {
  const dict = {};
  let i = 0;
  const fail = (msg) => {
    console.error(`DICT parse refused: ${msg}`);
    process.exit(2);
  };
  const skipWs = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src.startsWith('//', i)) {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }
      if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        if (end === -1) fail('unterminated comment');
        i = end + 2;
        continue;
      }
      return;
    }
  };
  const parseString = () => {
    const q = src[i];
    if (q !== '"' && q !== "'")
      fail(
        `expected string at offset ${i}, got ${JSON.stringify(src.slice(i, i + 20))}`,
      );
    let out = '';
    i++;
    while (i < src.length && src[i] !== q) {
      const ch = src[i];
      if (ch === '\\') {
        const n = src[i + 1];
        if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
          i += 6;
        } else if (n === 'n') {
          out += '\n';
          i += 2;
        } else if (n === 't') {
          out += '\t';
          i += 2;
        } else if (n === 'r') {
          out += '\r';
          i += 2;
        } else if (n !== undefined) {
          out += n;
          i += 2;
        } else fail('unterminated escape');
      } else if (ch === '\n') fail('unterminated string');
      else {
        out += ch;
        i++;
      }
    }
    if (i >= src.length) fail('unterminated string');
    i++; // closing quote
    return out;
  };
  skipWs();
  if (src[i] !== '{') fail('DICT is not an object literal');
  i++;
  for (;;) {
    skipWs();
    if (src[i] === '}') {
      i++;
      break;
    }
    const key = parseString();
    skipWs();
    if (src[i] !== ':') fail(`expected ':' after key at offset ${i}`);
    i++;
    skipWs();
    const val = parseString();
    dict[key] = val; // duplicate keys: last wins, reported below
    skipWs();
    if (src[i] === ',') {
      i++;
      continue;
    }
    if (src[i] === '}') {
      i++;
      break;
    }
    fail(`expected ',' or '}' at offset ${i}`);
  }
  skipWs();
  if (i !== src.length) fail('trailing content after DICT literal');
  return dict;
}
const DICT = parseDictLiteral(m[1]);
// P2-14: duplicate keys are silent last-wins in a JS object literal;
// surface them (and value conflicts) instead of false certainty.
const keyOccurrences = new Map();
for (const km of m[1].matchAll(
  /"((?:\\"|[^"])*)"\s*:\s*"((?:\\"|[^"])*)"|'((?:\\'|[^'])*)'\s*:\s*'((?:\\'|[^'])*)'/g,
)) {
  const key = km[1] ?? km[3];
  const val = km[2] ?? km[4];
  const list = keyOccurrences.get(key) || [];
  list.push(val);
  keyOccurrences.set(key, list);
}
const duplicateKeys = [...keyOccurrences.entries()]
  .filter(([, v]) => v.length > 1)
  .map(([k, v]) => ({ key: k, count: v.length, values: [...new Set(v)] }));
const conflictingDuplicates = duplicateKeys.filter((d) => d.values.length > 1);
const KEYS = Object.keys(DICT).sort((a, b) => b.length - a.length);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Match frontend PHRASE_RES exactly: multiword / punctuated keys
// partial-replace with Arabic-letter boundaries (Arabic punctuation and
// « » are boundaries); plain single-word keys are whole-node exact only.
const AR_LETTER = '[\\u0621-\\u064A\\u0671-\\u06D3]';
const RES = KEYS.filter(
  (k) => k.length >= 3 && (/\s/.test(k) || /[:\uFF1A\u00AB\u00BB()/]/.test(k)),
).map((k) => {
  const pre = new RegExp('^' + AR_LETTER).test(k)
    ? '(?<!' + AR_LETTER + ')'
    : '';
  const post = new RegExp(AR_LETTER + '$').test(k)
    ? '(?!' + AR_LETTER + ')'
    : '';
  return { k, re: new RegExp(pre + esc(k) + post, 'g') };
});
const AR = /[\u0600-\u06FF]/;
function translate(s) {
  const core = s.trim();
  if (core in DICT) return DICT[core];
  let out = core;
  for (const { k, re } of RES)
    if (out.includes(k)) out = out.replace(re, DICT[k]);
  return out;
}
const src = html
  .replace(/data:image[^"']+/g, '')
  .replace(/var DICT = \{[\s\S]*?\n\};/, '');
const counts = new Map();
const add = (t) => {
  t = t.trim();
  // Code fragments caught between > and < (comments, JS spanning a
  // text-node match) are not UI strings — excluding them keeps the
  // gate about translatable text, not source comments (F-03).
  if (
    /\/\*|\*\/|===|!==|function\s|\bvar\s|\breturn\b|';|\.replace\(|indexOf\(|^\s*' :|\[\\s|aria-label=|value=|^\s*=/.test(
      t,
    )
  )
    return;
  if (!/[\u0621-\u064A]/.test(t)) return; // Arabic digits/punctuation only
  if (t && AR.test(t) && !/[{}+]/.test(t))
    counts.set(t, (counts.get(t) || 0) + 1);
};
for (const t of src.matchAll(/>([^<>]{2,300})</g)) add(t[1]);
for (const t of src.matchAll(/'([^'\n]{2,300})'|"([^"\n]{2,300})"/g)) {
  const v = t[1] || t[2];
  if (!/[<>]/.test(v)) add(v);
}
// Attributes are UI strings too (placeholder/title/aria/alt/label).
for (const t of src.matchAll(
  /(?:placeholder|title|aria-label|aria-description|aria-placeholder|alt|label)="([^"]{2,300})"/g,
))
  add(t[1]);
let full = 0,
  partial = 0,
  none = 0,
  fullOcc = 0,
  occ = 0;
const untranslated = [];
for (const [s, c] of counts) {
  occ += c;
  const out = translate(s);
  if (!AR.test(out)) {
    full++;
    fullOcc += c;
  } else if (out !== s) {
    partial++;
    untranslated.push([c, s, out]);
  } else {
    none++;
    untranslated.push([c, s, out]);
  }
}
console.log(
  JSON.stringify(
    {
      dictEntries: KEYS.length,
      distinctArabicStrings: counts.size,
      occurrences: occ,
      fullyTranslated: full,
      partiallyTranslated: partial,
      untranslated: none,
      fullyTranslatedOccurrences: fullOcc,
      distinctCoveragePct: +((100 * full) / counts.size).toFixed(1),
      occurrenceCoveragePct: +((100 * fullOcc) / occ).toFixed(1),
      duplicateDictKeys: duplicateKeys.length,
      conflictingDuplicateDictKeys: conflictingDuplicates.length,
      // Honest scope: dictionary presence only, never meaning.
      measuredScope:
        'static Arabic strings (text nodes, quoted literals up to 300 chars, UI attributes) vs embedded DICT presence',
      notMeasured: [
        'translation meaning/correctness',
        'dynamic composites built at runtime',
        'server content, errors, notifications, email',
        'strings over 300 chars',
      ],
    },
    null,
    2,
  ),
);
if (process.argv.includes('--duplicates'))
  for (const d of conflictingDuplicates) console.log(JSON.stringify(d));
if (
  process.argv.includes('--strict-duplicates') &&
  conflictingDuplicates.length
) {
  console.error(
    `conflicting duplicate DICT keys: ${conflictingDuplicates.length}`,
  );
  process.exit(1);
}
const top = +(process.argv[process.argv.indexOf('--top') + 1] || 0);
if (top)
  for (const [c, s, o] of untranslated
    .sort((a, b) => b[0] - a[0])
    .slice(0, top))
    console.log(c, JSON.stringify(s), '->', JSON.stringify(o));

// F-03 gate: --max-untranslated=N fails when partial+untranslated
// distinct strings exceed N (CI ratchet; target 0). --list prints the
// remaining strings as JSON for translation work.
if (process.argv.includes('--list'))
  console.log(JSON.stringify(untranslated.map(([, str]) => str)));
const maxArg = process.argv.find((a) => a.startsWith('--max-untranslated='));
if (maxArg) {
  const max = Number(maxArg.split('=')[1]);
  const remaining = partial + none;
  if (remaining > max) {
    console.error(
      `i18n-coverage: ${remaining} partial/untranslated strings > max ${max}`,
    );
    process.exit(1);
  }
}
