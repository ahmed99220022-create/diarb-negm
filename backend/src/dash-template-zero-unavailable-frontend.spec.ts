// Dashboard template zero-vs-unavailable (2026-12-15) — every panel
// surface (owner/vendor/customer/courier/company/employee) shares
// statCard/dnDashKind: a CONFIRMED zero renders 0, while
// unavailable/loading/error renders distinctly and NEVER as 0.
// The real frontend functions are extracted and executed here; the
// per-surface wiring is pinned by source guards.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function sliceFn(startMark: string, endMark: string): string {
  const a = HTML.indexOf(startMark);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(endMark, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

const esc = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const fmt = (n: number) => Number(n).toLocaleString('en-US');
const egp = (n: number) =>
  Number(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }) + ' ج.م';
const icon = (name: string) => `<svg data-icon="${name}"></svg>`;

const core = sliceFn('function dnDashKind', '/* ================= Admin panel');
const totals = sliceFn(
  'function wfinTotalsSplitText',
  'function wfinAggTableHTML',
);
type DashApi = {
  dnDashKind: (v: unknown) => string;
  dnDashNum: (v: unknown) => number | null;
  dnDashFmt: (v: unknown) => string | null;
  dnDashEgp: (v: unknown) => string | null;
  dnDashSum: (
    rows: { fee?: unknown }[],
    pick: (x: { fee?: unknown }) => unknown,
  ) => number | null;
  statCard: (
    iconName: string,
    title: string,
    value: unknown,
    sub: string,
  ) => string;
  dnDashEmptyHTML: (msg?: string) => string;
  wfinTotalsHTML: (totals: unknown, opts: unknown) => string;
};
const D = vm.runInNewContext(
  `${core}\n${totals}\n({ dnDashKind, dnDashNum, dnDashFmt, dnDashEgp, dnDashSum, statCard, dnDashEmptyHTML, wfinTotalsHTML });`,
  { esc, fmt, egp, icon },
) as DashApi;

describe('dnDashKind — zero vs unavailable vs loading', () => {
  it('confirmed zero in every displayed form stays zero', () => {
    for (const v of [0, '0', '0.00', '0.00 ج.م', '٠', ' 0 ']) {
      expect(D.dnDashKind(v)).toBe('zero');
    }
  });
  it('missing/invalid is unavailable, never zero', () => {
    for (const v of [
      null,
      undefined,
      '',
      '—',
      '-',
      'غير متاح',
      NaN,
      Infinity,
      false,
    ]) {
      expect(D.dnDashKind(v)).toBe('unavailable');
    }
  });
  it('loading and real values are distinct', () => {
    expect(D.dnDashKind('…')).toBe('loading');
    expect(D.dnDashKind('جاري التحميل من المنصة…')).toBe('loading');
    expect(D.dnDashKind(5)).toBe('value');
    expect(D.dnDashKind('1,250.00 ج.م')).toBe('value');
    expect(D.dnDashKind('0 / 3')).toBe('value');
  });
});

describe('statCard rendering', () => {
  it('zero renders 0 with data-dash-state=zero', () => {
    const h = D.statCard('box', 'طلبات', 0, 'لا طلبات');
    expect(h).toContain('data-dash-state="zero"');
    expect(h).toContain('<b>0</b>');
    expect(h).not.toContain('غير متاح');
  });
  it('unavailable renders غير متاح and never a bare 0', () => {
    for (const v of [null, undefined, NaN, '—']) {
      const h = D.statCard('box', 'طلبات', v, 'sub');
      expect(h).toContain('data-dash-state="unavailable"');
      expect(h).toContain('غير متاح');
      expect(h).toContain('ده مش صفر');
      expect(h).not.toContain('<b>0</b>');
    }
  });
  it('loading renders … distinctly; value is escaped', () => {
    expect(D.statCard('box', 'طلبات', '…', 'sub')).toContain(
      'data-dash-state="loading"',
    );
    const h = D.statCard('box', '<b>x</b>', '<script>1</script>', 'sub');
    expect(h).not.toContain('<script>');
    expect(h).toContain('&lt;script&gt;');
  });
});

describe('dnDashNum/Fmt/Egp/Sum — no coercion of missing to 0', () => {
  it('missing/non-numeric -> null; confirmed zero -> 0', () => {
    for (const v of [null, undefined, '', 'x', NaN, true]) {
      expect(D.dnDashNum(v)).toBeNull();
      expect(D.dnDashFmt(v)).toBeNull();
      expect(D.dnDashEgp(v)).toBeNull();
    }
    expect(D.dnDashNum(0)).toBe(0);
    expect(D.dnDashFmt(0)).toBe('0');
    expect(D.dnDashEgp(0)).toBe('0.00 ج.م');
    expect(D.dnDashEgp('12.5')).toBe('12.50 ج.م');
  });
  it('sum: empty confirmed list = 0; any missing amount = unavailable', () => {
    expect(D.dnDashSum([], (x: { fee: unknown }) => x.fee)).toBe(0);
    expect(
      D.dnDashSum([{ fee: 10 }, { fee: 0 }], (x: { fee: unknown }) => x.fee),
    ).toBe(10);
    expect(
      D.dnDashSum([{ fee: 10 }, {}], (x: { fee?: unknown }) => x.fee),
    ).toBeNull();
  });
});

describe('wfinTotalsHTML (customer/vendor/courier/owner/employee reports)', () => {
  it('missing totals render unavailable cards, no fabricated 0.00', () => {
    const h = D.wfinTotalsHTML({}, { extra: true });
    expect(h).toContain('data-dash-state="unavailable"');
    expect(h).not.toContain('0.00 ج.م');
    expect(h).not.toContain('data-dash-state="zero"');
  });
  it('confirmed zero totals render zero cards', () => {
    const zero = {
      paid: 0,
      supplied: 0,
      hold: 0,
      refunded: 0,
      netSales: 0,
      count: 0,
      soldCount: 0,
      pendingCount: 0,
      refundedCount: 0,
      commission: 0,
      subscription: 0,
      adRevenue: 0,
      commissionSettled: 0,
      profit: 0,
      employeeCommission: 0,
      costs: 0,
      gross: 0,
    };
    const h = D.wfinTotalsHTML(zero, { extra: true });
    expect(h).toContain('data-dash-state="zero"');
    expect(h).toContain('0.00 ج.م');
    expect(h).not.toContain('data-dash-state="unavailable"');
  });
});

describe('per-surface wiring guards', () => {
  it('no hand-rolled stat cards remain outside the shared template', () => {
    expect(HTML).not.toContain('<div class="stat-card">');
    expect(HTML).not.toContain('<div class="stat-card"><b>');
    // Only the template itself (+ the G4 loading-mask regex) build one.
    const builds = HTML.match(/class="card stat-card"/g) || [];
    expect(builds.length).toBe(3);
  });
  it('no statCard call coerces a missing value to 0 with || 0', () => {
    const bad = HTML.split('\n').filter(
      (l) =>
        l.includes('statCard(') &&
        /\|\|\s*0/.test(l.replace(/\(W11\._duesFailCount \|\| 0\)/g, '')),
    );
    expect(bad).toEqual([]);
  });
  it('courier/company: fetch errors surface as unavailable, not zero/silence', () => {
    expect(HTML).toContain('_mineErr ? null : active.length');
    expect(HTML).toContain('_poolErr ? null : pool.length');
    expect(HTML).toContain('I2.statementErr ? null');
    expect(HTML).toContain(
      "dnDashEmptyHTML(I2.companyErr ? 'unavailable' : 'loading')",
    );
    expect(HTML).toContain('W3.adminCompaniesErr');
    expect(HTML).toContain('W4.ownerDeliveriesErr ? null');
  });
  it('owner/employee: dash/ops/tasks/ads errors are unavailable, not …/0', () => {
    expect(HTML).toContain('W4._usersCountErr');
    expect(HTML).toContain('W4._dashCountersErr');
    expect(HTML).toContain('W4._reportsFailed');
    expect(HTML).toContain('(W11._duesFailCount || 0) > 0) ? null');
    expect(HTML).toContain('W4.opsErr');
    expect(HTML).toContain('W4._tasksErr ? null');
    expect(HTML).toContain('W4.adReportErr ? null');
  });
  it('vendor/customer: pending-receipts error and wallet balance', () => {
    expect(HTML).toContain("W4.pendingReceiptsErr ? 'غير متاح'");
    expect(HTML).toContain('dnDashEgp(w.totalBalance)');
    expect(HTML).toContain('ده مش صفر');
  });
  it('G4 loading mask matches data-dash-state cards', () => {
    expect(HTML).toContain(
      'stat-card" data-dash-state="[^"]*">(<span class="ic">',
    );
    expect(HTML).toContain('data-dash-state="loading">$1<b>…</b>');
  });
});
