// Capacity-debt closure (2026-12-21) — documented debt from
// adv5-capacity / adv5-supplychain + the partial adv5 fix:
// unbounded owner reports -> SQL aggregation, frontend 6.15MB
// (minify guard defect + size budget), tesseract self-host/SRI,
// Trivy/apt/SBOM/Node drift, pool ceiling honesty. Load NOT RUN
// here (documented in the fix report); these pins keep the
// closures from regressing silently.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const HTML = read('frontend/index.html');
const HEADERS = read('frontend/_headers');
const PEOPLE = read('backend/src/people/people.module.ts');
const FINANCE = read('backend/src/finance/finance.module.ts');
const CI = read('.github/workflows/ci.yml');
const CIRCLE = read('.circleci/config.yml');

describe('capacity-debt: owner reports aggregate in SQL', () => {
  it('ownerWallet is one FILTER aggregate, no whole-table load', () => {
    const seg = PEOPLE.slice(
      PEOPLE.indexOf('async ownerWallet'),
      PEOPLE.indexOf('async vendorReceipts'),
    );
    expect(seg).toContain('SUM(p.amount) FILTER');
    expect(seg).not.toContain('this.payments.find()');
  });

  it('listJoinRequests / pending receipts load only referenced users, narrow', () => {
    const jr = PEOPLE.slice(
      PEOPLE.indexOf('async listJoinRequests'),
      PEOPLE.indexOf('private monthsHaveGap'),
    );
    expect(jr).not.toContain('this.users.find()');
    expect(jr).toContain('neededUserIds');
    const rc = PEOPLE.slice(
      PEOPLE.indexOf('async listPendingSubscriptionReceipts'),
      PEOPLE.indexOf('async ownerWallet'),
    );
    expect(rc).not.toContain('this.users.find()');
    expect(rc).toContain('In(ownerIds)');
  });

  it('cashflow forecast: DISTINCT ON + GROUP BY, no full payment scan in JS', () => {
    const seg = FINANCE.slice(
      FINANCE.indexOf('async cashflow'),
      FINANCE.indexOf('private async resolveScope'),
    );
    expect(seg).toContain('distinctOn');
    expect(seg).toContain('ARRAY_AGG');
    expect(seg).toContain("groupBy('p.vendorId')");
    expect(seg).not.toContain('subPayRows');
  });

  it('vendorAccount: GROUP BY paid totals, orphan JOIN, single pass', () => {
    const seg = FINANCE.slice(
      FINANCE.indexOf('async vendorAccount'),
      FINANCE.indexOf('private async resolveFinanceFilters'),
    );
    // Orphan-booking vendor resolution joins bookable_resources
    // (multiline .innerJoin( call — pin the join, not its layout).
    expect(seg).toMatch(/\.innerJoin\(\s*'bookable_resources'/);
    expect(seg).toContain("addGroupBy('p.kind')");
    expect(seg).not.toContain('orderList.filter');
    expect(seg).not.toContain('bookingList.filter');
    expect(seg).not.toContain('this.vendors.find()');
  });

  it('approvedRefundMap pushes the vendor scope into SQL', () => {
    const seg = FINANCE.slice(
      FINANCE.indexOf('private async approvedRefundMap'),
      FINANCE.indexOf('private async accruedEmployeeCommission'),
    );
    expect(seg).toContain('r."vendorId" IN (:...vids)');
    expect(seg).toContain("'r.originalTotal'");
  });
});

describe('capacity-debt: tesseract self-hosted, hash-pinned', () => {
  const dir = path.join(ROOT, 'frontend/vendor/tesseract-5.1.1');
  it('vendored bytes match SHA256SUMS', () => {
    const lines = fs
      .readFileSync(path.join(dir, 'SHA256SUMS'), 'utf-8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(6);
    for (const line of lines) {
      const [hash, file] = line.split(/\s+/);
      const actual = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(dir, file)))
        .digest('hex');
      expect(actual).toBe(hash);
    }
  });

  it('no CDN script/worker anywhere in the frontend; CSP is self-only', () => {
    expect(HTML).not.toContain('cdn.jsdelivr.net');
    expect(HTML).not.toContain('unpkg.com');
    expect(HTML).toContain("script-src 'self' 'unsafe-inline';");
    expect(HTML).toContain("worker-src 'self';");
    expect(HEADERS).not.toContain('cdn.jsdelivr.net');
    expect(HEADERS).toContain('/vendor/*');
    expect(HEADERS).toContain('immutable');
  });

  it('stamp-version copies + verifies the vendor tree', () => {
    const stamp = read('tools/stamp-version.sh');
    expect(stamp).toContain('cp -R "$MAIN/frontend/vendor" "$PAGES/vendor"');
    expect(stamp).toContain('sha256sum -c --quiet SHA256SUMS');
  });

  it('supplychain-check verifies vendor hashes + node tag = .nvmrc', () => {
    const sh = read('.github/ci/supplychain-check.sh');
    expect(sh).toContain('vendored asset hash mismatch');
    expect(sh).toContain('node tag drifts from .nvmrc');
    // /frontend/ (coverage-infra) subsumes /frontend/vendor/.
    expect(read('.github/CODEOWNERS')).toContain('/frontend/');
  });
});

describe('capacity-debt: frontend size + minify guard', () => {
  it('minify guard allows comment-stripped localhost, forbids new', () => {
    const min = read('tools/minify-frontend.mjs');
    expect(min).toContain("count(out, 'localhost') > count(html, 'localhost')");
    expect(min).not.toContain('localhost reference count changed');
  });

  it('size budget gate wired in CI and currently satisfied', () => {
    expect(CI).toContain('frontend-size-check.sh');
    const raw = fs.statSync(path.join(ROOT, 'frontend/index.html')).size;
    expect(raw).toBeLessThanOrEqual(6_300_000);
  });
});

describe('capacity-debt: Trivy / apt / SBOM / Node drift', () => {
  it('Trivy covers MEDIUM/unfixed + fs report; hf-space legacy gone', () => {
    // hf-space was deleted by coverage-infra; the union merge kept
    // a docker build step for the deleted directory (would fail
    // the supplychain job). Pin its absence, keep the reports.
    expect(CI).not.toContain('diarb-negm-hf:ci');
    expect(CI).not.toContain('docker build -t diarb-negm-hf');
    expect(CI).toContain('Trivy MEDIUM + unfixed report');
    expect(CI).toContain('scan-type: fs');
    expect(CI).toContain('scanners: vuln,secret,misconfig');
  });

  it('apt installs are recommends-free; CircleCI tokens validated', () => {
    expect(CI).not.toContain('apt-get install -y -qq postgresql');
    // Version-pinned too (coverage-infra): stronger than the
    // original unpinned substring this pin used to expect.
    const aptPins = CI.match(
      /--no-install-recommends 'postgresql-client-16=16\*'/g,
    );
    expect(aptPins?.length).toBe(2);
    expect(CIRCLE).toContain('refusing non-package token');
    expect(CIRCLE).toContain('--no-install-recommends');
  });

  it('SBOM merge adds frontend runtime in both CI systems', () => {
    expect(CI).toContain('sbom-merge.mjs');
    expect(CIRCLE).toContain('sbom-merge.mjs');
    const merge = read('.github/ci/sbom-merge.mjs');
    expect(merge).toContain('SHA256SUMS');
    expect(merge).toContain('google-fonts');
  });

  it('Dockerfile node tags name the exact .nvmrc version', () => {
    const nvmrc = read('.nvmrc').trim();
    for (const df of ['backend/Dockerfile']) {
      for (const line of read(df).split('\n')) {
        if (line.startsWith('FROM node:')) {
          expect(line).toContain(`FROM node:${nvmrc}-alpine@sha256:`);
        }
      }
    }
  });
});

describe('capacity-debt: pool ceiling stays explicit, not zero-claimed', () => {
  it('session-pooler ceiling 15 + budget warnings remain in code', () => {
    const scale = read('backend/src/scale/scale-config.ts');
    expect(scale).toContain('SUPABASE_SESSION_POOLER_CEILING = 15');
    expect(scale).toContain('pool budget exceeded');
    expect(scale).toContain('pool budget unverifiable');
  });
});
