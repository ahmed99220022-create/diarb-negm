// Display-vs-server audit (2026-12-17): server data feeding money
// displays must never present unconfirmed money as confirmed.
import * as fs from 'fs';
import * as path from 'path';
import { bookingConfirmedPaidAmount } from './commerce/commerce.module';

const commerce = fs.readFileSync(
  path.join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf-8',
);
const ops = fs.readFileSync(
  path.join(__dirname, 'ops', 'ops.module.ts'),
  'utf-8',
);
const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('display-audit server truth', () => {
  it('legacy paid + rejected receipt is zero confirmed money', () => {
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 500,
        paymentStatus: 'paid',
        receiptStatus: 'rejected',
      }),
    ).toBe(0);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 500,
        paymentStatus: 'paid',
        receiptStatus: 'pending',
      }),
    ).toBe(0);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 500,
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
      }),
    ).toBe(500);
    // confirmed deposit stays confirmed even if balance receipt rejected
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 100,
        totalPrice: 500,
        paymentStatus: 'partially_paid',
        receiptStatus: 'rejected',
      }),
    ).toBe(100);
  });

  it('my-orders sends split fields for orders and bookings', () => {
    expect(ops).toContain('paymentModeSnapshot: o.paymentModeSnapshot');
    expect(ops).toContain('balanceDue: Number(o.balanceDue');
    expect(ops).toContain('paidAmount: Number(b.paidAmount');
    expect(ops).toContain('depositPaid: Number(b.depositPaid');
    expect(html).toContain('paidAmount: (it.paidAmount!=null');
  });

  it('delivery row carries exact cash to collect', () => {
    expect(commerce).toContain('cashToCollect:');
    expect(html).toContain('d.cashToCollect!=null');
    expect(html).toContain('الكاش الواجب تحصيله');
  });

  it('payment lists include partial confirmed and exclude unconfirmed legacy', () => {
    expect(commerce).toContain("o.paymentStatus === 'partially_paid'");
    expect(commerce).toMatch(
      /\(o\.receiptStatus === 'pending' \|\| o\.receiptStatus === 'rejected'\)\s*\)\s*continue/,
    );
    expect(commerce).toMatch(/amount:\s*o\.paymentStatus === 'partially_paid'/);
    expect(commerce).toMatch(/amount:\s*b\.paymentStatus === 'partially_paid'/);
  });

  it('ads revenue comes from ledger, not package price fallback', () => {
    expect(ops).toContain('revenueAds: revenuePaidTotal');
    expect(ops).not.toContain('approvedCampaignsRevenue: approved.reduce');
  });

  it('owner finance cards separate unconfirmed hold from held funds', () => {
    expect(html).toContain('معلّق غير مؤكد');
    expect(html).not.toContain(
      'Number(_finT.paid || 0) + Number(_finT.hold || 0) - Number(_finT.refunded',
    );
    expect(html).toContain('Number(r.commission || 0)');
  });
});
