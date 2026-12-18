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
const DICT = eval('(' + m[1] + ')');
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
  if (t && AR.test(t) && !/[{}+]/.test(t))
    counts.set(t, (counts.get(t) || 0) + 1);
};
for (const t of src.matchAll(/>([^<>]{2,90})</g)) add(t[1]);
for (const t of src.matchAll(/'([^'\n]{2,90})'|"([^"\n]{2,90})"/g)) {
  const v = t[1] || t[2];
  if (!/[<>]/.test(v)) add(v);
}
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
    },
    null,
    2,
  ),
);
const top = +(process.argv[process.argv.indexOf('--top') + 1] || 0);
if (top)
  for (const [c, s, o] of untranslated
    .sort((a, b) => b[0] - a[0])
    .slice(0, top))
    console.log(c, JSON.stringify(s), '->', JSON.stringify(o));
