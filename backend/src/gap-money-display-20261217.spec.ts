// Gap inventory 2026-12-17 (money + financial display): combinations
// the existing suites never exercised — card_gateway commission,
// legacy contradictory amounts (overpaid / negative tracked splits /
// negative refund sign / inflated split balance), wallet-ledger
// same-timestamp chains, export-vs-source sign + XLSX sheet-name /
// control-char corruption, zero-width formula injection.
// Each test pins an invariant every surface must keep:
// paid = paidOnline+paidCash, hold = holdOnline+holdCash, all >= 0,
// commission on collected money for EVERY online method, export
// totals = the rows printed above them.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  orderMoney,
  bookingMoney,
  bookingPaymentParts,
  isDirectPaymentMethod,
} from './finance/finance-buckets';
import { reconcileWalletLedger } from './finance/wallet-reconciliation';
import { csvCell, ledgerExportRows } from './finance/budget-export';
import { buildXlsx, xlsxSafeText, xlsxSheetName } from './xlsx';

const order = (over: Record<string, unknown> = {}) =>
  orderMoney({
    status: 'delivered',
    paymentMethod: 'instapay',
    paymentStatus: 'paid',
    total: 200,
    subtotal: 200,
    cashOnDeliveryFee: 0,
    approvedRefundAmount: 0,
    commissionRate: 10,
    commissionAccrues: true,
    ...over,
  });
const booking = (over: Record<string, unknown> = {}) =>
  bookingMoney({
    status: 'confirmed',
    paymentStatus: 'paid',
    totalPrice: 800,
    paidAmount: 800,
    approvedRefundAmount: 0,
    paymentMethod: 'instapay',
    commissionRate: 10,
    commissionAccrues: true,
    ...over,
  });

describe('gap: card_gateway is online money — commission must accrue', () => {
  it('isDirectPaymentMethod covers card_gateway (ONLINE = direct + card)', () => {
    expect(isDirectPaymentMethod('card_gateway')).toBe(true);
  });
  it('sold card-paid order accrues commission like instapay, net of partial refund', () => {
    expect(order({ paymentMethod: 'card_gateway' }).commission).toBe(20);
    expect(
      order({ paymentMethod: 'card_gateway', approvedRefundAmount: 50 })
        .commission,
    ).toBe(15);
    expect(order({ paymentMethod: 'card_gateway' }).paidOnline).toBe(200);
  });
  it('rental card-paid booking accrues on collected deposit, then full', () => {
    expect(booking({ paymentMethod: 'card_gateway' }).commission).toBe(80);
    expect(
      booking({
        paymentMethod: 'card_gateway',
        paymentStatus: 'partially_paid',
        paidAmount: 300,
      }).commission,
    ).toBe(30);
  });
  it('admin dues SQL commission gates include card_gateway (dues = report)', () => {
    const src = readFileSync(
      join(__dirname, 'admin', 'report-money-sql.ts'),
      'utf8',
    );
    const gates =
      src.match(/paymentMethod" IN \('vodafone_cash'[^)]*\)/g) ?? [];
    expect(gates.length).toBeGreaterThanOrEqual(2);
    for (const g of gates) expect(g).toContain('card_gateway');
  });
  it('admin dues SQL: split-deposit (partially_paid) order commission base = deposit, like the report', () => {
    // Report side: preparing split order, deposit 50 collected -> commission 5.
    expect(
      order({
        status: 'preparing',
        paymentStatus: 'partially_paid',
        total: 100,
        subtotal: 100,
        paymentModeSnapshot: 'split_cash',
        amountDueNow: 50,
        balanceDue: 50,
      }).commission,
    ).toBe(5);
    const src = readFileSync(
      join(__dirname, 'admin', 'report-money-sql.ts'),
      'utf8',
    );
    const collected =
      src.match(/COLLECTED_ORDER_TOTAL_SQL = `([^`]*)`/)?.[1] ?? '';
    expect(collected).toContain("'partially_paid'");
  });
  it('admin dues SQL: legacy paid booking with paidAmount=0 falls back to total, like bookingMoney', () => {
    expect(booking({ paidAmount: 0 }).commission).toBe(80);
    const src = readFileSync(
      join(__dirname, 'admin', 'report-money-sql.ts'),
      'utf8',
    );
    const sql = src.match(/BOOKING_COMMISSION_SQL = `([^`]*)`/)?.[1] ?? '';
    expect(sql).toContain('COALESCE(b."paidAmount", 0) > 0');
  });
});

describe('gap: legacy contradictory booking amounts never display negative', () => {
  it.each([
    'partially_paid',
    'receipt_submitted',
    'awaiting_payment_confirmation',
    'pending_cod',
  ])(
    'overpaid legacy row (paidAmount > total) holds 0, not a negative hold (%s)',
    (paymentStatus) => {
      const m = booking({ paymentStatus, paidAmount: 150, totalPrice: 100 });
      expect(m.hold).toBe(0);
      expect(m.holdOnline).toBe(0);
      expect(m.holdCash).toBe(0);
    },
  );
  it('negative tracked split is clamped inside [0, paid] and reconciles', () => {
    const a = booking({
      paidAmount: 100,
      totalPrice: 100,
      paidOnlineAmount: -50,
      paidCashAmount: 150,
    });
    expect(a.paidOnline).toBeGreaterThanOrEqual(0);
    expect(a.paidCash).toBeGreaterThanOrEqual(0);
    expect(a.paidOnline! + a.paidCash!).toBe(100);
    const b = booking({
      paidAmount: 100,
      totalPrice: 100,
      paidOnlineAmount: 150,
      paidCashAmount: -50,
    });
    expect(b.paidOnline).toBe(100);
    expect(b.paidCash).toBe(0);
  });
  it('deposit snapshot larger than the hold cannot make holdOnline exceed hold', () => {
    const m = booking({
      paymentStatus: 'receipt_submitted',
      paidAmount: 0,
      totalPrice: 100,
      balanceMethod: 'cash_on_delivery',
      depositAmount: 150,
    });
    expect(m.hold).toBe(100);
    expect(m.holdOnline).toBeLessThanOrEqual(m.hold);
    expect(m.holdCash).toBeGreaterThanOrEqual(0);
    expect(m.holdOnline! + m.holdCash!).toBe(m.hold);
  });
  it('negative approved-refund sign never inflates net sales or commission base', () => {
    const m = booking({ approvedRefundAmount: -200 });
    expect(m.refunded).toBe(0);
    expect(m.netSales).toBe(800);
    expect(m.commission).toBe(80);
  });
  it('negative paidAmount legacy row displays paid 0 / hold = total, never negative paid', () => {
    const m = booking({
      paymentStatus: 'partially_paid',
      paidAmount: -50,
      totalPrice: 100,
    });
    expect(m.paid).toBe(0);
    expect(m.hold).toBe(100);
    expect(m.paidOnline).toBe(0);
    expect(m.commission).toBe(0);
  });
  it('bookingPaymentParts: tracked online beyond paidAmount still sums to paid', () => {
    const parts = bookingPaymentParts({
      paidAmount: 100,
      paidOnlineAmount: 120,
      paidCashAmount: 0,
      paidAt: new Date('2026-12-01T10:00:00Z'),
    });
    expect(parts.reduce((s, p) => s + p.amount, 0)).toBe(100);
    const neg = bookingPaymentParts({
      paidAmount: 100,
      paidOnlineAmount: -20,
      paidCashAmount: 120,
      paidAt: new Date('2026-12-01T10:00:00Z'),
      balancePaidAt: new Date('2026-12-02T10:00:00Z'),
    });
    expect(neg.every((p) => p.amount > 0)).toBe(true);
    expect(neg.reduce((s, p) => s + p.amount, 0)).toBe(100);
  });
});

describe('gap: legacy contradictory order amounts never display impossible', () => {
  it('split balance snapshot larger than the unpaid remainder is capped to it', () => {
    const m = order({
      status: 'preparing',
      paymentStatus: 'partially_paid',
      total: 100,
      subtotal: 100,
      paymentModeSnapshot: 'split_cash',
      amountDueNow: 50,
      balanceDue: 999,
    });
    expect(m.paid).toBe(50);
    expect(m.hold).toBe(50);
    expect(m.holdOnline! + m.holdCash!).toBe(m.hold);
  });
  it('negative approved-refund sign / negative fee never inflate net or gross', () => {
    const m = order({ approvedRefundAmount: -50, cashOnDeliveryFee: -30 });
    expect(m.refunded).toBe(0);
    expect(m.netSales).toBe(200);
    expect(m.gross).toBe(200);
    expect(m.commission).toBe(20);
  });
});

describe('gap: wallet reconciliation same-timestamp chain (one tx, uuid ids)', () => {
  const at = '2026-12-17T10:00:00.000Z';
  it('rows written in one transaction validate in balanceAfter order, not uuid order', () => {
    // Real chain: +100 (bal 100) then -30 (bal 70) then +10 (bal 80),
    // all with the transaction timestamp; uuid sort would scramble it.
    const out = reconcileWalletLedger([
      {
        id: 'a-spend',
        userId: 'u1',
        vendorId: 'v1',
        refundRequestId: 'r1',
        orderId: 'o1',
        kind: 'wallet_spend',
        amount: -30,
        balanceAfter: 70,
        createdAt: at,
      },
      {
        id: 'b-credit',
        userId: 'u1',
        vendorId: 'v1',
        refundRequestId: 'r1',
        orderId: null,
        kind: 'refund_credit',
        amount: 100,
        balanceAfter: 100,
        createdAt: at,
      },
      {
        id: 'c-reversal',
        userId: 'u1',
        vendorId: 'v1',
        refundRequestId: 'r1',
        orderId: 'o1',
        kind: 'spend_reversal',
        amount: 10,
        balanceAfter: 80,
        createdAt: at,
      },
    ]);
    expect(out.issueCounts.balance_after_drift ?? 0).toBe(0);
    expect(out.ok).toBe(true);
  });
  it('a same-timestamp chain with NO consistent ordering still flags drift', () => {
    const out = reconcileWalletLedger([
      {
        id: 'a',
        userId: 'u1',
        vendorId: 'v1',
        refundRequestId: 'r1',
        kind: 'refund_credit',
        amount: 100,
        balanceAfter: 999,
        createdAt: at,
      },
      {
        id: 'b',
        userId: 'u1',
        vendorId: 'v1',
        refundRequestId: 'r2',
        kind: 'refund_credit',
        amount: 50,
        balanceAfter: 888,
        createdAt: at,
      },
    ]);
    expect(out.issueCounts.balance_after_drift).toBeGreaterThanOrEqual(1);
    expect(out.ok).toBe(false);
  });
});

describe('gap: export rows reconcile with their own totals / file opens', () => {
  it('ledger export: signed legacy amount prints positive and totals match rows', () => {
    const rows = ledgerExportRows([
      {
        date: '2026-12-17',
        time: '10:00',
        kind: 'refund',
        label: 'استرداد',
        amount: -50,
        direction: 'out',
        ref: null,
        actorName: null,
      },
      {
        date: '2026-12-17',
        time: '11:00',
        kind: 'receipt',
        label: 'إيصال',
        amount: 200,
        direction: 'in',
        ref: null,
        actorName: null,
      },
    ]);
    const flat = rows.map((r) => r.join('|')).join('\n');
    expect(flat).toContain('50.00');
    expect(flat).not.toContain('-50.00');
    expect(rows[rows.length - 2]).toEqual(['إجمالي الخارج (ج.م)', '50.00']);
    expect(rows[rows.length - 1]).toEqual([
      'الصافي — داخل ناقص خارج (ج.م)',
      '150.00',
    ]);
  });
  it('xlsx: duplicate sheet names after cleaning are de-duplicated (Excel rejects dupes)', () => {
    const buf = buildXlsx([
      { name: 'تقرير/المال', rows: [['a']] },
      { name: 'تقرير:المال', rows: [['b']] },
      { name: 'تقرير/المال', rows: [['c']] },
    ]);
    const xml = buf.toString('utf8');
    const names = [...xml.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(31);
  });
  it('xlsx: XML-invalid control chars in names/cells are stripped, file stays parseable', () => {
    const buf = buildXlsx([
      { name: 'مال\u0000\u000b', rows: [['محل\u0000النور\u001f', 12.5]] },
    ]);
    const xml = buf.toString('utf8');
    const sheetData = xml.slice(
      xml.indexOf('<sheetData>'),
      xml.indexOf('</sheetData>'),
    );
    const sheetTag = xml.match(/<sheet name="[^"]*"/)?.[0] ?? '';
    for (const bad of ['\u0000', '\u000b', '\u001f']) {
      expect(sheetData).not.toContain(bad);
      expect(sheetTag).not.toContain(bad);
    }
    expect(sheetData).toContain('محلالنور');
    expect(xlsxSheetName('مال\u0000')).not.toContain('\u0000');
  });
  it('formula injection behind zero-width / fullwidth markers is neutralised', () => {
    for (const v of [
      '\u200b=2+5',
      '\u200c+2+5',
      '\ufeff@SUM(A1)',
      '＝2+5',
      '\u00a0-2+5',
    ]) {
      expect(csvCell(v)).toContain("'");
      expect(xlsxSafeText(v)).toContain("'");
    }
    // Real money strings stay numeric.
    expect(csvCell('-147.00')).toBe('-147.00');
    expect(xlsxSafeText('-147.00')).toBe('-147.00');
  });
});
