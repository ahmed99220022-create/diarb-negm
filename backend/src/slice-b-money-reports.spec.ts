// Slice B (2026-12-15): reports/money/wallet/ledger audit fixes.
// 1) Direct admin booking refund cap = confirmed paid only (canonical
//    bookingConfirmedPaidAmount), never totalPrice for a partially
//    paid booking with no tracked paidAmount or a pending receipt.
// 2) Finance report/ledger/export honour the same narrow filters as
//    admin reports, applied before totals; frontend sends them.
import * as fs from 'fs';
import * as path from 'path';
import { bookingConfirmedPaidAmount } from './commerce/commerce.module';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('slice B — booking refund only-paid cap', () => {
  it('partially paid with no tracked amount = 0 confirmed (not total)', () => {
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 500,
        paymentStatus: 'partially_paid',
        receiptStatus: null,
      }),
    ).toBe(0);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: null,
        totalPrice: 500,
        paymentStatus: 'partially_paid',
        receiptStatus: null,
      }),
    ).toBe(0);
  });
  it('paid with a still-pending receipt = 0 confirmed', () => {
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 500,
        paymentStatus: 'paid',
        receiptStatus: 'pending',
      }),
    ).toBe(0);
  });
  it('tracked paid wins; legacy fully-paid without tracking keeps total', () => {
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: '120.50',
        totalPrice: 500,
        paymentStatus: 'partially_paid',
        receiptStatus: null,
      }),
    ).toBe(120.5);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 500,
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
      }),
    ).toBe(500);
  });
  it('refundBooking uses the canonical helper, no totalPrice fallback', () => {
    const src = read('commerce/commerce.module.ts');
    const start = src.indexOf('async refundBooking(');
    // Whole method (preamble grew past the old 4000-char window):
    // up to the next service method.
    const end = src.indexOf('\n  async ', start + 10);
    const body = src.slice(start, end > start ? end : start + 20000);
    expect(body).toContain('const collected = bookingConfirmedPaidAmount(b);');
    expect(body).not.toContain('Number(b.totalPrice)');
  });
});

describe('slice B — finance filters wiring', () => {
  const fin = read('finance/finance.module.ts');
  it('report filters lines before totals and recomputes sub/ad totals', () => {
    expect(fin).toContain('resolveFinanceFilters(q)');
    expect(fin).toContain('financeRowMatches(narrow, l)');
    expect(fin.indexOf('financeRowMatches(narrow, l)')).toBeLessThan(
      fin.indexOf('const totals = computeTotals({'),
    );
    expect(fin).toContain('scope.isOwnerLike && !person && !narrow');
  });
  it('ledger rows carry attribution and filter before return', () => {
    expect(fin).toContain('financeRowMatches(narrow, r)');
    expect(fin).toContain('companyId: cp.companyId');
    expect(fin).toContain('courierByOrder');
  });
  it('controller passes the full query to report/ledger/exports', () => {
    expect(fin).toContain('return this.svc.report(u, q ?? {});');
    expect(fin).toContain('return this.svc.ledger(u, q ?? {});');
    expect(fin).toContain('return this.svc.exportReport(u, q ?? {});');
    expect(fin).toContain('return this.svc.exportLedger(u, q ?? {});');
  });
  it('frontend sends narrow filters and renders the inputs', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(html).toContain(
      "['vendorName','activity','customerName','courierName','companyName','timeFrom','timeTo']",
    );
    for (const id of [
      'wfin-vendorname-',
      'wfin-activity-',
      'wfin-customer-',
      'wfin-courier-',
      'wfin-company-',
      'wfin-timefrom-',
      'wfin-timeto-',
    ]) {
      expect(html).toContain(id);
    }
    expect(html).toContain("'/finance/export/ledger.csv' + wfinQS(st)");
  });
});
