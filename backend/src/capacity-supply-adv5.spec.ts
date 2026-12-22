// Capacity+supply adv5 (2026-12-21): source pins for the fixes
// that need a live DB / CI to exercise behaviourally. Load test:
// NOT RUN (see diarb-negm-capacity-supply-adv5-fix-2026-12-21.md).
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const FOLD = `'إأآٱةىؤئ', 'ااااهيوي'`;

describe('capacity-adv5 P1-4 search expressions match index expressions', () => {
  const catalog = read('backend/src/catalog/catalog.module.ts');
  const mig = read('backend/migrations/capacity-adv5-search-indexes.sql');

  it('product search folds without COALESCE on all five columns', () => {
    expect(catalog).not.toContain('translate(COALESCE(');
    expect(catalog).toContain('translate(${col}, ' + FOLD + ') ILIKE :n');
    expect(catalog).toContain('translate(${col}, ' + FOLD + ') ILIKE :q');
    for (const col of [
      '"nameAr"',
      '"nameEn"',
      'description',
      '"descriptionEn"',
      '"descriptionAr"',
    ]) {
      expect(mig).toContain(
        `ON products USING gin ((translate(${col}, ${FOLD})) gin_trgm_ops)`,
      );
    }
  });

  it('vendor search: raw columns un-wrapped, descriptionAr folded + indexed', () => {
    expect(catalog).not.toContain('COALESCE(v."nameEn",\'\')');
    expect(catalog).not.toContain('COALESCE(v."descriptionAr",\'\')');
    expect(catalog).toContain(
      `translate(v."descriptionAr", ${FOLD}) ILIKE :like`,
    );
    expect(mig).toContain(
      `ON vendors USING gin ((translate("descriptionAr", ${FOLD})) gin_trgm_ops)`,
    );
  });

  it('migration is chained in run-all + verify-chain, CONCURRENTLY, no new table', () => {
    expect(read('backend/migrations/run-all.sh')).toContain(
      'capacity-adv5-search-indexes.sql',
    );
    expect(read('backend/migrations/verify-chain.sh')).toContain(
      'capacity-adv5-search-indexes.sql',
    );
    expect(mig).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
    expect(mig).not.toMatch(/CREATE TABLE/i);
  });
});

describe('capacity-adv5 P1-2 cashflow single-pass + narrow selects', () => {
  const fin = read('backend/src/finance/finance.module.ts');
  const cashflow = fin.slice(
    fin.indexOf('async cashflow('),
    fin.indexOf('async cashflow(') + 6000,
  );

  it('no per-vendor filter+sort over all subscription payments', () => {
    expect(cashflow).not.toContain('.filter((p) => p.vendorId === s.vendorId');
    expect(cashflow).toContain('lastPaidByVendor');
  });

  it('whole-table reads select only the fields used', () => {
    // Capacity-debt superseded the narrow whole-table reads with
    // SQL aggregation (DISTINCT ON + GROUP BY) — no payment rows
    // are loaded at all now.
    expect(cashflow).toContain('distinctOn');
    expect(cashflow).toContain('ARRAY_AGG');
    expect(cashflow).toContain(
      'select: { id: true, nameAr: true, revenueModel: true }',
    );
    expect(cashflow).toContain('select: { id: true, priceMonthly: true }');
    expect(cashflow).not.toContain('await this.vendors.find()');
    expect(cashflow).not.toContain('await this.plans.find()');
  });
});

describe('supply-adv5 P1-2/P2-1/P2-2/P2-5/P2-9 CI gates', () => {
  const ci = read('.github/workflows/ci.yml');

  it('heavy e2e + Python FULL run on Dependabot PRs (full gate, unconditional)', () => {
    // Coverage-infra P1-8 superseded supply-adv5 P1-2: instead of
    // heavy jobs only for dependabot[bot] PRs, EVERY PR to main and
    // push to main runs the full gate and the heavy jobs carry no
    // job-level if: at all — strictly stronger. Restoring the old
    // dependabot-actor conditions would re-weaken regular PRs to
    // the light gate, so pin the stronger shape.
    expect(ci).toContain('pull_request:\n    branches: [main]');
    expect(ci).toMatch(/push:\n {4}branches: \[main,/);
    expect(ci).not.toContain("github.actor == 'dependabot[bot]'");
    const jobBlock = (name: string) => {
      const start = ci.indexOf(`\n  ${name}:\n`);
      expect(start).toBeGreaterThan(-1);
      const rest = ci.slice(start + 1);
      const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
      return next === -1 ? rest : rest.slice(0, next);
    };
    for (const job of ['e2e', 'python-full']) {
      expect(jobBlock(job)).not.toMatch(/^ {4}if:/m);
    }
    expect(jobBlock('summary')).toContain('if: always()');
    expect(jobBlock('summary')).toContain(
      'needs: [lint, unit, frontend, e2e, python-full, supplychain]',
    );
  });

  it('moderate prod audit is reported; jest runs from local bin only', () => {
    expect(ci).toContain('--audit-level=moderate');
    for (const f of [
      '.github/workflows/ci.yml',
      '.circleci/config.yml',
      '.github/ci/run-e2e.sh',
    ]) {
      expect(read(f)).not.toContain('npx jest');
      expect(read(f)).toContain('./node_modules/.bin/jest');
    }
  });

  it('supplychain-check: anchored hex SHA, per-step persist, CDN inventory', () => {
    const sh = read('.github/ci/supplychain-check.sh');
    expect(sh).toContain("grep -qE '^[0-9a-f]{40}$'");
    expect(sh).toContain('checkout step without persist-credentials');
    expect(sh).toContain('frontend-cdn-deps.txt');
    expect(sh).toContain('*.tar.gz');
    const inv = read('.github/ci/frontend-cdn-deps.txt');
    // Capacity-debt: tesseract self-hosted — inventory records the
    // closure and only Google Fonts remains a runtime CDN dep.
    expect(inv).toContain('SELF-HOSTED');
    expect(inv).toContain('fonts.googleapis.com');
    expect(inv).not.toMatch(/^tesseract/m);
  });

  it('dependabot cooldown on every ecosystem; CODEOWNERS widened', () => {
    const dep = read('.github/dependabot.yml');
    // Every ecosystem entry carries the 7-day cooldown. 5 entries,
    // not 6: the docker /hf-space entry left with the hf-space
    // legacy itself (coverage-infra deleted the stale tarball
    // deployment) — resurrecting it to satisfy a count would
    // reintroduce the removed risk. Pin coverage, not just count.
    const ecosystems = dep.match(/- package-ecosystem:/g)?.length;
    expect(ecosystems).toBe(5);
    expect(dep.match(/default-days: 7/g)?.length).toBe(ecosystems);
    expect(dep).not.toContain('directory: /hf-space');
    expect(existsSync(join(root, 'hf-space'))).toBe(false);
    const owners = read('.github/CODEOWNERS');
    // /frontend/ (coverage-infra) subsumes the capacity
    // /frontend/index.html + /frontend/_headers entries.
    for (const p of ['/frontend/', '/backend/.npmrc', '/.nvmrc', '/tools/']) {
      expect(owners).toContain(p);
    }
    expect(owners).not.toContain('/hf-space/');
  });

  it('dockerignore mirrors credential exclusions; committed .pyc gone', () => {
    const di = read('backend/.dockerignore');
    for (const p of ['*.p12', '*.pfx', 'credentials*.json', '*.enc']) {
      expect(di).toContain(p);
    }
    expect(
      existsSync(join(root, 'backend/__pycache__/test-e2e.cpython-312.pyc')),
    ).toBe(false);
    expect(read('.gitignore')).toContain('__pycache__/');
  });
});
