// classifieds8-proof (2026-12-22): adv8 P2-9 frontend half — the
// activeAds truncation signal must reach the user in place, in
// Arabic and English, via BOTH channels (header on /ads/active,
// body on /ads/unified), and CORS must expose the header to the
// cross-origin frontend. Static pins; live proof is
// backend/test/classifieds8-proof-harness.py.
import { readFileSync } from 'fs';
import { join } from 'path';
import { corsOptions } from './cors';

const frontend = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('classifieds8-proof P2-9 frontend truncation warning', () => {
  it('apiAttempt captures the header and the unified body flag', () => {
    expect(frontend).toContain("res.headers.get('X-Ads-Scan-Truncated')");
    expect(frontend).toContain('window.__dnAdsScanTruncated');
    expect(frontend).toMatch(
      /ads\\\/unified[\s\S]{0,200}data\.scanTruncated/,
    );
  });

  it('warning is bilingual, in place, and static-text only', () => {
    expect(frontend).toContain('function dnAdsTruncatedHTML()');
    expect(frontend).toContain('قائمة غير كاملة');
    expect(frontend).toContain('Partial list');
    expect(frontend).toContain('data-dn-ads-truncated="1"');
    // Rendered on home, category slot and the classifieds section.
    const uses = frontend.split('dnAdsTruncatedHTML()').length - 1;
    expect(uses).toBeGreaterThanOrEqual(5);
  });

  it('escU/egp rendering paths are untouched by the warning', () => {
    expect(frontend).toContain('escU(a.title)');
    expect(frontend).toContain('function egp(n)');
  });

  it('candidate scan cap is honoured exactly (last batch clipped)', () => {
    const ops = readFileSync(join(__dirname, 'ops', 'ops.module.ts'), 'utf8');
    expect(ops).toContain(
      'const take = Math.min(BATCH, MAX_CANDIDATES - scanned);',
    );
    expect(ops).toContain('baseQb().take(take).skip(offset).getMany()');
  });

  it('CORS exposes X-Ads-Scan-Truncated cross-origin', () => {
    const opts = corsOptions() as { exposedHeaders?: string[] };
    expect(opts.exposedHeaders).toContain('X-Ads-Scan-Truncated');
    expect(opts.exposedHeaders).toContain('X-Request-Id');
  });
});
