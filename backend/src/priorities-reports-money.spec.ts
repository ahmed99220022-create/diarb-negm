// Priorities audit 2026-12-15 — REPORTS, MONEY & WALLET team.
// Regression pins for the fixes on branch
// feat/priorities-reports-money-wallet (from canonical 7cde92f):
//  1. Arabic-insensitive report name search («احمد» finds «أحمد»).
//  2. Refund pricing never exceeds / goes below the amount actually
//     paid (negative paid, hall deposit > paid).
//  3. Booking refunds enter report totals/windows (were orders-only).
//  4. Paid cards = collected money: delivered COD + confirmed
//     booking deposit/balance parts (were paymentStatus='paid' only).
//  5. bookings-counts CSV == screen: all 9 section buckets, owner/
//     model/refundsOwed/pendingOwed columns, 2dp money.
//  6. Finance resolveScope: scoped employee never falls through to
//     platform scope on a budget code (defence in depth).
import * as fs from 'fs';
import * as path from 'path';
import { resolveReportFilters, normName } from './report-filters';
import { computeBookingRefund, computeOrderRefund } from './refund-rules';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
// Source pins are whitespace-insensitive: prettier formatting of
// admin/finance must not break them, same fields verified.
const squash = (x: string) =>
  x
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .replace(/\[ /g, '[')
    .replace(/ \]/g, ']');
const admin = squash(src('admin/admin.module.ts'));
const finance = squash(src('finance/finance.module.ts'));
const frontend = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('report name search is Arabic-insensitive', () => {
  const data = {
    vendors: [
      { id: 'v1', ownerId: 'u1', nameAr: 'صيدلية الشيف', nameEn: null },
      { id: 'v2', ownerId: 'u1', nameAr: 'مطعم الشيف', nameEn: null },
    ],
    users: [
      { id: 'u1', fullName: 'أحمد موسى' },
      { id: 'u2', fullName: 'مندوب حُر' },
    ],
    couriers: [{ id: 'c1', userId: 'u2', company: null, companyId: null }],
    companies: [],
  };
  it('hamza/alef, ta-marbuta and alef-maqsura variants match', () => {
    expect(
      [
        ...resolveReportFilters({ vendorName: 'احمد' }, data).vendorNameIds!,
      ].sort(),
    ).toEqual(['v1', 'v2']);
    expect([
      ...resolveReportFilters({ activity: 'صيدليه' }, data).vendorNameIds!,
    ]).toEqual(['v1']);
    expect(
      resolveReportFilters({ customerName: 'موسي' }, data).customerIds,
    ).toEqual(['u1']);
  });
  it('diacritics/tatweel do not hide «حر» freelance', () => {
    expect(normName('حُــر')).toBe('حر');
    expect(
      resolveReportFilters({ companyName: 'حُر' }, data).courierIds,
    ).toEqual(['c1']);
  });
  it('folding never widens to everything', () => {
    expect(
      resolveReportFilters({ vendorName: 'خالد' }, data).vendorNameIds!.size,
    ).toBe(0);
  });
});

describe('refund pricing is capped at the amount actually paid', () => {
  const soon = new Date(Date.now() + 72 * 3600_000).toISOString();
  it('negative paid amount prices a zero refund, never negative', () => {
    expect(
      computeBookingRefund({
        paidAmount: -50,
        resourceType: 'doctor',
        appointmentAt: soon,
      }).amount,
    ).toBe(0);
    expect(
      computeOrderRefund({
        paid: true,
        paidAmount: -50,
        deliveryFeePaidOnline: -10,
      }).amount,
    ).toBe(0);
  });
  it('hall deposit larger than the paid amount cannot over-refund', () => {
    const r = computeBookingRefund({
      paidAmount: 100,
      resourceType: 'hall',
      appointmentAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
      hallDeposit: { depositPaid: 500, balancePaid: 500 },
    });
    expect(r.amount).toBeLessThanOrEqual(100);
    expect(r.amount).toBe(100);
  });
  it('normal hall split still prices deposit bands + balance', () => {
    const r = computeBookingRefund({
      paidAmount: 1000,
      resourceType: 'hall',
      appointmentAt: new Date(Date.now() + 5 * 24 * 3600_000).toISOString(),
      hallDeposit: { depositPaid: 400, balancePaid: 600 },
    });
    // >3d and <=7d: 50% of deposit (200) + full balance (600).
    expect(r.amount).toBe(800);
  });
});

describe('admin reports: booking refunds + collected-money cards (source pins)', () => {
  it('bookingsByVendor carries refunds over cancelled rows too', () => {
    expect(admin).toContain(
      'bookings: number; revenue: number; commissions: number; refunds: number',
    );
    expect(admin).toContain(
      "COUNT(*) FILTER (WHERE b.status <> 'cancelled')::int AS bookings",
    );
    expect(admin).toContain('row.refunds += Number(b.refunds ?? 0)');
    expect(admin).toContain('w.refunds += Number(b.refunds ?? 0)');
  });
  it('paid cards include delivered COD and partially_paid booking parts', () => {
    expect(admin).toContain(
      "o.\"paymentStatus\" = 'pending_cod' AND o.status = 'delivered'",
    );
    expect(admin).toContain(
      "b.\"paymentStatus\" IN ('paid', 'partially_paid')",
    );
    expect(admin).toContain('b."paidAmount" - b."paidOnlineAmount"');
    expect(admin).toContain('b."balancePaidAt"');
  });
  it('CSV carries every section bucket and the full detail columns at 2dp', () => {
    for (const label of ['قاعات', 'دروس', 'خروجات وألعاب', 'تأجير سيارات']) {
      expect(admin).toContain(`line(['${label}'`);
    }
    expect(admin).toContain(
      "'صاحب النشاط', 'النشاط', 'القسم', 'نموذج الإيراد'",
    );
    expect(admin).toContain('formatMoney(rep.totals.refundsOwed)');
    expect(admin).toContain('formatMoney(r.pendingOwed)');
  });
  it('screen detail table shows refundsOwed like the CSV', () => {
    // P2-1 (screens-noharness): absent refundsOwed renders unavailable,
    // never a fake 0.00 — no ||0 / Number() coercion at the call site.
    expect(frontend).toContain('egp(row.refundsOwed)');
    expect(frontend).not.toContain('egp(Number(row.refundsOwed');
    expect(frontend).toContain('egp(tot.refundsOwed)');
  });
});

describe('finance scope confinement (source pin)', () => {
  it('budget fallthrough branch is guarded by !scopeVendorId', () => {
    expect(finance).toContain('!adminFinanceVetoed &&');
    expect(finance).toContain('!eff.scopeVendorId &&');
    expect(finance).toContain("eff.permissions.includes('budget.view') ||");
  });
});
