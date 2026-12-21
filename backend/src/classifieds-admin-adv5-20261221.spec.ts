// adv5 classifieds + admin/reports fixes (2026-12-21).
// Behavioral pins for the pure surfaces (catalog, clock, export
// header) + source pins for the service gates that need a DB to
// exercise end-to-end (covered by the frozen gate's e2e suites).
import { readFileSync } from 'fs';
import { join } from 'path';
import { reportCatalog } from './finance/report-catalog';
import { reportExportRows } from './finance/budget-export';
import { parseClockTime } from './report-filters';
import { ESTATE_AD_TYPES } from './entities';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
const byId = (c: Parameters<typeof reportCatalog>[0]) =>
  Object.fromEntries(reportCatalog(c).map((e) => [e.id, e]));

describe('adv5 admin P2-1: catalog mirrors the gates', () => {
  it('compare/cashflow need budget codes, admin.reports alone is not enough', () => {
    const c = byId({
      scopeKind: 'all',
      permissions: ['admin.reports'],
      scopeVendorId: null,
      isAdmin: false,
    });
    expect(c['finance-compare'].allowed).toBe(false);
    expect(c['finance-cashflow'].allowed).toBe(false);
    const b = byId({
      scopeKind: 'all',
      permissions: ['budget.view'],
      scopeVendorId: null,
      isAdmin: false,
    });
    expect(b['finance-compare'].allowed).toBe(true);
  });

  it('team-only vendor scope views but never exports; owner/delegate export', () => {
    const team = byId({
      scopeKind: 'vendor',
      permissions: ['payments.view'],
      scopeVendorId: null,
      isAdmin: false,
      ownsAllScopedVendors: false,
    });
    expect(team['finance-report'].allowed).toBe(true);
    expect(team['finance-report'].exportAllowed).toBe(false);
    expect(team.receivables.exportAllowed).toBe(false);
    const own = byId({
      scopeKind: 'vendor',
      permissions: [],
      scopeVendorId: null,
      isAdmin: false,
      ownsAllScopedVendors: true,
    });
    expect(own['finance-report'].exportAllowed).toBe(true);
    expect(own.receivables.exportAllowed).toBe(true);
    const delegate = byId({
      scopeKind: 'vendor',
      permissions: ['admin.reports'],
      scopeVendorId: 'v1',
      isAdmin: false,
      scopedReportsDelegate: true,
    });
    expect(delegate.receivables.exportAllowed).toBe(true);
  });

  it('scoped holder gets no expenses/budget platform reports', () => {
    const c = byId({
      scopeKind: 'vendor',
      permissions: ['expenses.view', 'budget.view'],
      scopeVendorId: 'v1',
      isAdmin: false,
    });
    expect(c['company-expenses'].allowed).toBe(false);
    expect(c['budget-comparison'].allowed).toBe(false);
    expect(c['finance-compare'].allowed).toBe(false);
  });

  it('vetoed codes open nothing for a second admin', () => {
    const c = byId({
      scopeKind: 'all',
      permissions: ['*'],
      scopeVendorId: null,
      isAdmin: true,
      vetoedCodes: ['budget.view', 'budget.manage'],
    });
    expect(c['finance-compare'].allowed).toBe(false);
    expect(c['finance-cashflow'].allowed).toBe(false);
  });
});

describe('adv5 admin P1-2: truncation warning reaches the export file', () => {
  it('header carries the warning row only when truncated', () => {
    const base = {
      from: null,
      to: null,
      scope: 'all',
      person: null,
      bucket: null,
      totals: {},
      byVendor: [],
      bySection: [],
      byCustomer: [],
      daily: [],
      lines: [],
      approvals: [],
    } as never;
    const cut = reportExportRows({
      ...(base as object),
      truncated: true,
      scanCap: 20000,
      truncatedWarningAr: 'تحذير: البيانات مقطوعة',
    } as never);
    expect(JSON.stringify(cut)).toContain('تحذير قطع البيانات');
    const full = reportExportRows(base);
    expect(JSON.stringify(full)).not.toContain('تحذير قطع البيانات');
  });
});

describe('adv5 admin P2-6: clock filter is whole minutes', () => {
  it('non-zero seconds rejected, :00 accepted', () => {
    expect(parseClockTime('10:00')).toBe('10:00');
    expect(parseClockTime('10:00:00')).toBe('10:00');
    expect(() => parseClockTime('10:00:45')).toThrow('INVALID_CLOCK_TIME');
  });
});

describe('adv5 classifieds P1-9: estate types unified', () => {
  it('generic estate types are in ESTATE_AD_TYPES', () => {
    for (const t of ['عقارات', 'أراضي', 'محلات'])
      expect(ESTATE_AD_TYPES).toContain(t);
  });
});

describe('adv5 service gates (source pins)', () => {
  it('finance veto: owner identity only exempt, * fallthrough blocked', () => {
    const f = src('finance/finance.module.ts');
    expect(f).toContain('vetoedFinanceCodes');
    expect(f).toContain('adminFinanceVetoed');
    expect(f).toContain('truncatedWarningAr');
    expect(f).toContain('resVendor.get(b.resourceId)');
  });
  it('dashboard counters veto applies to second admin', () => {
    const a = src('admin/admin.module.ts');
    expect(a).toContain('if (!isPlatformOwnerRow(u))');
    expect(a).toContain('presentDirectoryUser');
    expect(a).toContain('الدور الأساسي ما يتحذفش');
    expect(a).toContain('normalizePlaceName');
  });
  it('ads: campaign never free, card payable gate, self edit re-review', () => {
    const o = src('ops/ops.module.ts');
    expect(o).toContain("kind !== 'listing'");
    expect(o).toContain('assertAdReplay');
    const cg = src('card-gateway/card-gateway.module.ts');
    expect(cg).toContain('adCardPayable');
    expect(cg).toContain('ad-not-payable-card-exception');
  });
  it('jobs: attempt ledger, team grant, close-not-delete, seeker expiry', () => {
    const j = src('jobs/jobs.module.ts');
    expect(j).toContain('JobApplicationAttempt');
    expect(j).toContain('job-apply:');
    expect(j).toContain('closed: true');
    expect(j).toContain('jobsSeedHealed');
  });
  it('reports: server label, locked numbering, atomic claim, paging', () => {
    const r = src('reports/reports.module.ts');
    expect(r).toContain('user-report-number');
    expect(r).toContain('البلاغ ده اتحسم أصلًا');
  });
  it('migration registered with RLS for the new table', () => {
    const mig = readFileSync(
      join(
        __dirname,
        '..',
        'migrations',
        'classifieds-admin-adv5-20261221.sql',
      ),
      'utf8',
    );
    expect(mig).toContain('job_application_attempts');
    expect(mig).toContain(
      'ALTER TABLE public.job_application_attempts ENABLE ROW LEVEL SECURITY',
    );
    const runAll = readFileSync(
      join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('classifieds-admin-adv5-20261221.sql');
  });
  it('frontend shows truncation banners and pages the directory', () => {
    const fe = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(fe).toContain('d.truncatedWarningAr');
    expect(fe).toContain('/admin/users?limit=500&offset=');
    expect(fe).toContain('/reports?limit=500');
  });
});
