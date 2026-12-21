#!/usr/bin/env node
// SBOM completeness (supply-adv5 P2-6, capacity-debt): `npm sbom`
// only sees backend/package-lock.json. The browser also runs the
// vendored tesseract OCR (frontend/vendor/tesseract-5.1.1/) and
// loads Google Fonts — neither was in the SBOM. This merges them
// into the CycloneDX document as components (vendored files with
// their pinned sha256 hashes from SHA256SUMS, fonts as a service
// component with no version — Google serves it dynamically).
// Usage: node .github/ci/sbom-merge.mjs <sbom.cdx.json> (in place)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sbomPath = process.argv[2];
if (!sbomPath) {
  console.error('usage: sbom-merge.mjs <sbom.cdx.json>');
  process.exit(2);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sbom = JSON.parse(fs.readFileSync(sbomPath, 'utf8'));
if (sbom.bomFormat !== 'CycloneDX' || !Array.isArray(sbom.components)) {
  console.error('sbom-merge: not a CycloneDX document with components[]');
  process.exit(1);
}

const vendorDir = path.join(root, 'frontend', 'vendor', 'tesseract-5.1.1');
const sums = fs
  .readFileSync(path.join(vendorDir, 'SHA256SUMS'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => {
    const [hash, file] = line.split(/\s+/);
    return { hash, file };
  });
if (!sums.length || sums.some((s) => !/^[0-9a-f]{64}$/.test(s.hash))) {
  console.error('sbom-merge: vendored SHA256SUMS unreadable');
  process.exit(1);
}

const pkgOf = (file) =>
  file.startsWith('lang/ara')
    ? '@tesseract.js-data/ara'
    : file.startsWith('lang/eng')
      ? '@tesseract.js-data/eng'
      : file.includes('core')
        ? 'tesseract.js-core'
        : 'tesseract.js';
const versionOf = (file) =>
  file.startsWith('lang/') ? '4.0.0_best_int' : '5.1.1';

const extra = sums.map(({ hash, file }) => ({
  type: 'library',
  name: pkgOf(file),
  version: versionOf(file),
  purl: `pkg:npm/${pkgOf(file)}@${versionOf(file)}`,
  hashes: [{ alg: 'SHA-256', content: hash }],
  properties: [
    { name: 'diarb-negm:vendored-file', value: `frontend/vendor/tesseract-5.1.1/${file}` },
    { name: 'diarb-negm:runtime', value: 'browser (self-hosted, lazy OCR)' },
  ],
}));
extra.push({
  type: 'library',
  name: 'google-fonts (Cairo, Tajawal)',
  properties: [
    { name: 'diarb-negm:runtime', value: 'browser (CDN, dynamic CSS, no SRI possible)' },
    { name: 'diarb-negm:hosts', value: 'fonts.googleapis.com, fonts.gstatic.com' },
  ],
});

const seen = new Set(
  sbom.components.map((c) => `${c.name}@${c.version ?? ''}:${c.properties?.[0]?.value ?? ''}`),
);
let added = 0;
for (const c of extra) {
  const key = `${c.name}@${c.version ?? ''}:${c.properties?.[0]?.value ?? ''}`;
  if (!seen.has(key)) {
    sbom.components.push(c);
    added++;
  }
}
fs.writeFileSync(sbomPath, JSON.stringify(sbom, null, 2) + '\n');
console.log(
  `sbom-merge: +${added} frontend runtime components (vendored tesseract x${sums.length} files + Google Fonts); total ${sbom.components.length}`,
);
