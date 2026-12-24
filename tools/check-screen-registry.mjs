#!/usr/bin/env node
/* Official screen registry gate (F-04, coverage-screens 2026-12-21).
   docs/screen-registry.json is the ONE provable inventory of named
   surfaces: customer pages, the 19 sections, vendor/admin/mine tabs,
   courier panel, dialogs (open* functions), splash/cart/notifications/
   assistant, privacy/offline. This tool re-derives the inventory from
   frontend/index.html and fails if the registry drifted from the code,
   if a harness file is unlisted, or if CI stops running the harness
   runner / this checker / the i18n gate.
   Regenerate after an intentional surface change:
     node tools/check-screen-registry.mjs --write
   Harness "coverage" here is MENTION-based (the tab id appears in a
   harness file) — it proves a harness touches the surface name, not
   that every behaviour on it is verified. Uncovered surfaces are
   listed explicitly in the registry; the historic "216 screens"
   design count is NOT claimed (no such registry existed in-repo). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'frontend/index.html'), 'utf8');
const registryPath = path.join(root, 'docs/screen-registry.json');

function tabList(kind) {
  const m = html.match(
    new RegExp(`if\\(kind === '${kind}'\\) return \\[([^\\]]+)\\]`),
  );
  if (!m) throw new Error(`dnScreenTabs('${kind}') not found`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}
function catList() {
  const start = html.indexOf('var CATS_SEED = [');
  const seg = html.slice(start, html.indexOf('];', start));
  return [...seg.matchAll(/\{id:'([^']+)'/g)].map((x) => x[1]);
}
const CUSTOMER_PAGES = [
  'home',
  'cat',
  'biz',
  'product',
  'search',
  'map',
  'offers',
  'guest-gate',
  'estate-inquiry',
  'mine',
  'onboarding',
  'courier-setup',
  'state',
];
for (const page of CUSTOMER_PAGES) {
  if (!html.includes(`'${page}'`)) {
    throw new Error(`customer page '${page}' not found in index.html`);
  }
}
const dialogs = [
  ...new Set([...html.matchAll(/function (open[A-Z]\w*)\(/g)].map((m) => m[1])),
].sort();
const harnessDir = path.join(root, 'frontend/tests');
const harnesses = fs
  .readdirSync(harnessDir)
  .filter((f) => f.endsWith('.html'))
  .sort();
const harnessText = Object.fromEntries(
  harnesses.map((f) => [f, fs.readFileSync(path.join(harnessDir, f), 'utf8')]),
);

const surfaces = {
  customerPages: CUSTOMER_PAGES,
  sections: catList(),
  vendorTabs: tabList('vendor'),
  adminTabs: tabList('admin'),
  mineTabs: tabList('mine'),
  courier: ['courier-panel', 'courier-setup'],
  dialogs,
  extra: ['splash', 'cart', 'notifications', 'assistant', 'privacy', 'offline'],
};
// 125-surface accounting from the audit: 11 customer pages (cat/mine
// are containers counted via sections/tabs) + sections + tabs +
// courier panel + splash/cart/notifications/assistant/privacy/offline.
const coreCount =
  CUSTOMER_PAGES.length -
  2 +
  surfaces.sections.length +
  surfaces.vendorTabs.length +
  surfaces.adminTabs.length +
  surfaces.mineTabs.length +
  1 +
  surfaces.extra.length;

function mentioned(id) {
  const needle = new RegExp(`['"/]${id.replace(/[-]/g, '\\-')}['"/]`);
  return harnesses.filter((f) => needle.test(harnessText[f]));
}
const tabSurfaces = [
  ...surfaces.vendorTabs.map((id) => ['vendor', id]),
  ...surfaces.adminTabs.map((id) => ['admin', id]),
  ...surfaces.mineTabs.map((id) => ['mine', id]),
  ...surfaces.sections.map((id) => ['section', id]),
];
const uncoveredByHarness = tabSurfaces
  .filter(([, id]) => mentioned(id).length === 0)
  .map(([kind, id]) => `${kind}/${id}`);

const registry = {
  note:
    'Official named-surface inventory derived from frontend/index.html ' +
    'by tools/check-screen-registry.mjs. Harness coverage is ' +
    'mention-based, not behavioural proof. The historic 216 design ' +
    'count is not claimed against this registry.',
  counts: {
    customerPages: CUSTOMER_PAGES.length,
    sections: surfaces.sections.length,
    vendorTabs: surfaces.vendorTabs.length,
    adminTabs: surfaces.adminTabs.length,
    mineTabs: surfaces.mineTabs.length,
    dialogs: dialogs.length,
    coreSurfaces: coreCount,
    namedSurfacesWithDialogs: coreCount + dialogs.length,
    harnesses: harnesses.length,
    uncoveredByHarnessMention: uncoveredByHarness.length,
  },
  surfaces,
  harnesses,
  uncoveredByHarnessMention: uncoveredByHarness,
  ci: {
    harnessRunner: 'tools/run-frontend-harnesses.mjs',
    registryChecker: 'tools/check-screen-registry.mjs',
    chromiumUx:
      'tools/chromium-ux.mjs needs a seeded local backend + Chrome; ' +
      'it is documented here and run manually against a local stack, ' +
      'not in the light CI frontend job (see docs/screen-registry.md).',
  },
};

if (process.argv.includes('--write')) {
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');
  console.log(`wrote ${registryPath}`);
  console.log(JSON.stringify(registry.counts));
  process.exit(0);
}

let failures = 0;
const fail = (msg) => {
  failures++;
  console.error(`FAIL ${msg}`);
};
if (!fs.existsSync(registryPath)) {
  fail('docs/screen-registry.json missing — run with --write');
} else {
  const onDisk = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  if (JSON.stringify(onDisk) !== JSON.stringify(registry)) {
    fail(
      'docs/screen-registry.json drifted from frontend/index.html — ' +
        'regenerate with: node tools/check-screen-registry.mjs --write',
    );
  }
}
for (const f of ['privacy.html', 'offline.html']) {
  if (!fs.existsSync(path.join(root, 'frontend', f)))
    fail(`frontend/${f} missing`);
}
if (fs.existsSync(path.join(root, 'frontend/ai-product-image-panel.html'))) {
  fail('dead mock page is back in published frontend/ (F-09)');
}
const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
for (const needle of [
  'tools/run-frontend-harnesses.mjs',
  'tools/check-screen-registry.mjs',
  'tools/i18n-coverage.mjs',
]) {
  if (!ci.includes(needle)) fail(`CI does not run ${needle}`);
}
console.log(JSON.stringify(registry.counts));
console.log(
  `uncovered by harness mention (${uncoveredByHarness.length}): ` +
    uncoveredByHarness.join(', '),
);
if (failures) {
  console.error(`screen-registry: ${failures} failure(s)`);
  process.exit(1);
}
console.log('screen-registry: OK');
