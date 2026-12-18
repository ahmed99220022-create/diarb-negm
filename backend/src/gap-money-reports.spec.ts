// Gap audit 2026-12-15 (money/wallet/reports, base fda2723):
// 1) A vendor deposit stored with mode null/online_full/cash_full
//    skipped the 10–100000 EGP bound entirely (only split modes
//    checked), so 5 or 200000 could be stored and later snapshot
//    into split orders. Any stored deposit value is now bounded.
// 2) Every .xlsx endpoint returned a bare Buffer, which Nest
//    JSON-serialises — downloads were JSON text, not a zip Excel
//    can open (proven live on synthetic PG: PK bytes inside
//    {"type":"Buffer","data":[...]}). StreamableFile now.
// 3) The revenue report had no CSV/XLSX export (bookings-counts
//    did), so headline/detail could not leave the screen without
//    hand-typing. Export now builds from the same revenueReport()
//    object: collected headline + by-vendor detail + totals +
//    by-model, no-match = zeros.
import * as fs from 'fs';
import * as path from 'path';
import { validateVendorPaymentPolicy } from './entities';
import { revenueReportRows, reportRowsToCsv } from './admin/admin.module';

const details = { instapay: 'x@instapay' };
const enabledAll = ['cash_on_delivery', 'instapay'] as never;

describe('deposit bounds apply to any stored deposit value', () => {
  it.each([
    null,
    undefined,
    'online_full',
    'cash_full',
    'split_cash',
    'split_online',
  ])('mode %s rejects deposit 5 and 200000', (mode) => {
    expect(() =>
      validateVendorPaymentPolicy(mode, 5, details, enabledAll),
    ).toThrow(/عربون/);
    expect(() =>
      validateVendorPaymentPolicy(mode, 200000, details, enabledAll),
    ).toThrow(/عربون/);
    expect(() =>
      validateVendorPaymentPolicy(mode, 'abc', details, enabledAll),
    ).toThrow(/عربون/);
  });
  it('in-bounds deposit passes in every mode; null stays no-deposit', () => {
    for (const mode of [null, 'online_full', 'cash_full', 'split_online']) {
      expect(() =>
        validateVendorPaymentPolicy(mode, 10, details, enabledAll),
      ).not.toThrow();
      expect(() =>
        validateVendorPaymentPolicy(mode, 100000, details, enabledAll),
      ).not.toThrow();
    }
    expect(() =>
      validateVendorPaymentPolicy('online_full', null, details, enabledAll),
    ).not.toThrow();
    expect(() => validateVendorPaymentPolicy(null, null, {}, [])).not.toThrow();
  });
  it('split still requires a deposit at all', () => {
    expect(() =>
      validateVendorPaymentPolicy('split_cash', null, details, enabledAll),
    ).toThrow(/عربون/);
  });
});

const rep = {
  today: { revenue: 100.1, orders: 2, bookings: 1 },
  week: { revenue: 300, orders: 5, bookings: 2 },
  all: { revenue: 1000.55, orders: 9, bookings: 4 },
  byVendor: [
    {
      vendorName: '=SUM(A1:A2)',
      ownerName: 'أحمد',
      ownerTitle: 'صاحب النشاط',
      categoryName: 'مطاعم',
      revenueModel: 'both',
      revenue: 600.25,
      orders: 5,
      bookings: 2,
      commissions: 60.03,
      refunds: 10,
      refundsOwed: 5,
      pendingOwed: 2.5,
      netDue: 595.25,
    },
    {
      vendorName: 'نشاط ب',
      ownerName: null,
      ownerTitle: null,
      categoryName: 'ملاعب',
      revenueModel: 'subscription',
      revenue: 400.3,
      orders: 4,
      bookings: 2,
      commissions: 0,
      refunds: 0,
      refundsOwed: 0,
      pendingOwed: 0,
      netDue: 400.3,
    },
  ],
  totals: {
    revenue: 1000.55,
    orders: 9,
    bookings: 4,
    commissions: 60.03,
    refunds: 10,
    refundsOwed: 5,
    pendingOwed: 2.5,
    netDue: 995.55,
  },
  byModel: {
    subscription: {
      vendorCount: 1,
      revenue: 400.3,
      orders: 4,
      bookings: 2,
      commissions: 0,
      refunds: 0,
      refundsOwed: 0,
      pendingOwed: 0,
      netDue: 400.3,
    },
    commission: {
      vendorCount: 0,
      revenue: 0,
      orders: 0,
      bookings: 0,
      commissions: 0,
      refunds: 0,
      refundsOwed: 0,
      pendingOwed: 0,
      netDue: 0,
    },
    both: {
      vendorCount: 1,
      revenue: 600.25,
      orders: 5,
      bookings: 2,
      commissions: 60.03,
      refunds: 10,
      refundsOwed: 5,
      pendingOwed: 2.5,
      netDue: 595.25,
    },
  },
};

describe('revenue report export rows reconcile with the screen object', () => {
  it('headline cards, detail, totals and by-model are all present, 2dp', () => {
    const rows = revenueReportRows(rep);
    const flat = rows.map((r) => r.join('|'));
    expect(flat[1]).toContain('100.10');
    expect(flat[3]).toContain('1000.55');
    // detail rows sum to the totals row (gross value column)
    const detail = rows.slice(6, 8);
    const sum = detail.reduce((a, r) => a + Number(r[7]), 0);
    expect(sum).toBeCloseTo(Number(rows[8][7]), 2);
    expect(rows[8][0]).toBe('الإجمالي');
    expect(flat.some((l) => l.startsWith('اشتراك وعمولة'))).toBe(true);
    expect(flat.some((l) => l.startsWith('عمولة بس|0|'))).toBe(true);
  });
  it('no-match report exports zeros, never blanks or a crash', () => {
    const zero = {
      today: { revenue: 0, orders: 0, bookings: 0 },
      week: { revenue: 0, orders: 0, bookings: 0 },
      all: { revenue: 0, orders: 0, bookings: 0 },
      byVendor: [],
      totals: {
        revenue: 0,
        orders: 0,
        bookings: 0,
        commissions: 0,
        refunds: 0,
        refundsOwed: 0,
        pendingOwed: 0,
        netDue: 0,
      },
      byModel: {
        subscription: {
          vendorCount: 0,
          revenue: 0,
          orders: 0,
          bookings: 0,
          commissions: 0,
          refunds: 0,
          refundsOwed: 0,
          pendingOwed: 0,
          netDue: 0,
        },
      },
    };
    const csv = reportRowsToCsv(revenueReportRows(zero));
    expect(csv).toContain('0.00');
    expect(csv).toContain('الإجمالي');
  });
  it('CSV neutralises formula-injection vendor names and carries BOM', () => {
    const csv = reportRowsToCsv(revenueReportRows(rep));
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).not.toContain(',=SUM');
  });
  it('endpoints + frontend buttons exist with the reports permission', () => {
    const admin = fs.readFileSync(
      path.join(__dirname, 'admin/admin.module.ts'),
      'utf8',
    );
    expect(admin).toContain("@Get('reports/revenue.csv')");
    expect(admin).toContain("@Get('reports/revenue.xlsx')");
    const fe = fs.readFileSync(
      path.join(__dirname, '../../frontend/index.html'),
      'utf8',
    );
    expect(fe).toContain('w14ReportsExportRevenueCSV()');
    expect(fe).toContain('w14ReportsExportRevenueXlsx()');
    expect(fe).toContain("'تصدير الإيرادات CSV':'Export revenue CSV'");
    // XLSX downloads must be real zip bytes, not JSON-serialised Buffer.
    expect(admin).toContain(
      'new StreamableFile(await this.svc.bookingsCountsXlsx',
    );
    expect(admin).toContain(
      'new StreamableFile(await this.svc.revenueReportXlsx',
    );
    const fin = fs.readFileSync(
      path.join(__dirname, 'finance/finance.module.ts'),
      'utf8',
    );
    for (const m of [
      'exportReportXlsx',
      'exportLedgerXlsx',
      'exportCostsXlsx',
    ]) {
      expect(fin).toContain(`new StreamableFile(await this.svc.${m}`);
    }
  });
});
