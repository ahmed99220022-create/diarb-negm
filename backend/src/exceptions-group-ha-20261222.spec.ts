// Exceptions group Ha (16,17,21,27,32,34,35,38) — implemented
// subset pins: 21, 27 (digest binding), 32, 34, 35. Items 16/17/38
// remain NOT RUN in this slice (see report); nothing here claims
// an approved exception or readiness.
import * as fs from 'fs';
import * as path from 'path';
import {
  legacyPackageSessionIdempotencyKey,
  packageSessionIdempotencyKey,
} from './commerce/commerce.module';
import {
  CATEGORIES_19,
  SECTIONS_GUEST_VISIBLE,
  SECTIONS_OWNER_HIDDEN_SLUGS,
  SECTIONS_TOTAL,
} from './seed';

const root = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('Ha #21 backup encryption required baked into image', () => {
  it('Dockerfile sets the flag (not a secret) in runtime stage', () => {
    const df = read('backend/Dockerfile');
    expect(df).toContain('ENV BACKUP_ENCRYPTION_REQUIRED=true');
    expect(df).not.toMatch(/BACKUP_ENCRYPTION_KEY=/);
  });
});

describe('Ha #34 sections count contract 19/18/news-hidden', () => {
  it('constants match the seed list and hidden slug', () => {
    expect(SECTIONS_TOTAL).toBe(19);
    expect(SECTIONS_GUEST_VISIBLE).toBe(18);
    expect(CATEGORIES_19).toHaveLength(SECTIONS_TOTAL);
    expect(SECTIONS_TOTAL - SECTIONS_OWNER_HIDDEN_SLUGS.length).toBe(
      SECTIONS_GUEST_VISIBLE,
    );
    for (const slug of SECTIONS_OWNER_HIDDEN_SLUGS) {
      expect(CATEGORIES_19.map((c) => c[0])).toContain(slug);
    }
  });
});

describe('Ha #35 legacy long package key compat', () => {
  const longKey = 'k'.repeat(121) + 'abcd';
  it('legacy derivation is the pre-sections8 sliced shape', () => {
    expect(legacyPackageSessionIdempotencyKey(longKey, 0)).toBe(
      `${'k'.repeat(120)}:s0`,
    );
    expect(legacyPackageSessionIdempotencyKey(longKey, 0)).not.toBe(
      packageSessionIdempotencyKey(longKey, 0),
    );
  });
  it('package loop probes legacy, replays, then migrates', () => {
    const commerce = read('backend/src/commerce/commerce.module.ts');
    expect(commerce).toContain('legacyPackageSessionIdempotencyKey(');
    expect(commerce).toContain('one.idempotentReplay === true');
    expect(commerce).toContain('idempotencyKey: legacyKey');
  });
});

describe('Ha #32 apt major pins + rot check', () => {
  it('pins file covers the three ensure-tools packages', () => {
    const pins = read('.github/ci/apt-tool-pins.txt');
    for (const pkg of ['python3', 'curl', 'tzdata']) {
      expect(pins).toMatch(new RegExp(`^${pkg}\\t`, 'm'));
    }
    expect(read('.circleci/config.yml')).toContain(
      'check-apt-pins.sh installed',
    );
    expect(read('.github/workflows/apt-pin-rot.yml')).toContain(
      'check-apt-pins.sh candidate',
    );
  });
});

describe('Ha #27 scanned digest bound to SBOM artifact', () => {
  it('CI records and verifies the scanned image digest', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain('--iidfile /tmp/diarb-negm-image.iid');
    expect(ci).toContain('scanned-image-digest');
    expect(ci).not.toContain('id-token: write');
  });
});
