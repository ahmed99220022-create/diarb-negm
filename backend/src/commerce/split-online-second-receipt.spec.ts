// Split-online second receipt (orders): deposit confirm leaves
// partially_paid; balance receipt upload/confirm/reject + resubmit.
import { CommerceService } from './commerce.module';
import * as fs from 'fs';
import * as path from 'path';

const OID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const CUST = '33333333-3333-4333-8333-333333333333';
const VEND = '44444444-4444-4444-8444-444444444444';

function harness() {
  const order: any = {
    id: OID, orderNumber: 'DN-1', userId: CUST, vendorId: VID,
    status: 'awaiting_payment_confirmation', paymentStatus: 'awaiting_payment_confirmation',
    paymentMethod: 'instapay', total: 200, amountDueNow: 50, balanceDue: 150,
    balanceMethod: 'online', paymentModeSnapshot: 'split_online',
    walletCreditApplied: 0, receiptStatus: null, deliveryFee: 0, cashOnDeliveryFee: 0,
  };
  const vendor: any = { id: VID, ownerId: VEND, nameAr: 'نشاط', paymentDetails: { instapay: '0100' } };
  const receipts: any[] = []; const audits: any[] = [];
  const svc: any = Object.create(CommerceService.prototype);
  svc.orders = {
    findOne: async () => order, save: async (o: any) => o,
    update: async (_w: any, patch: any) => { Object.assign(order, patch); return { affected: 1 }; },
    manager: { save: async (_e: any, o: any) => o },
  };
  svc.vendors = { findOne: async () => vendor };
  svc.users = { findOne: async () => ({ id: CUST, fullName: 'عميل', phone: '0100', gender: null }) };
  svc.receipts = {
    findOne: async ({ where }: any) => receipts.find((r) => r.status === where.status) ?? null,
    create: (o: any) => o,
    update: async (_w: any, patch: any) => {
      receipts.filter((r) => r.status === 'pending').forEach((r) => Object.assign(r, patch));
      return { affected: 1 };
    },
  };
  svc.audit = { create: (o: any) => o, save: async (o: any) => { audits.push(o); return o; } };
  svc.ds = { manager: { getRepository: () => ({
    create: (o: any) => o, save: async (o: any) => ({ id: 'claim-1', ...o }),
    delete: async () => undefined,
  }) } };
  svc.presentOrderLoaded = async (o: any) => o;
  svc.receiptActorKind = async () => 'vendor';
  svc.people = { assertVendorActivated: async () => undefined };
  svc.moneyTx = async (fn: any) => fn(null);
  svc.moneyRepo = (_em: any, _e: any, repo: any) => repo;
  svc.createDeliveryForOrder = async () => undefined;
  svc.notify = async () => undefined;
  svc.notifyAdmins = async () => undefined;
  svc.notifyVendorTeamWithPerm = async () => undefined;
  svc.notifyReceiptDecisionDual = async () => undefined;
  svc.vendorTitleOf = async () => null;
  svc.customerNameOf = async () => 'عميل';
  svc.auditActorName = async () => 'تاجر';
  svc.checkReceiptPhotoHashFree = async () => null;
  svc.checkReceiptPayee = async () => ({ mismatch: false, detail: null, nameMissing: false });
  svc.assertReceiptNumberFree = async () => ({ crossMethod: false });
  svc.saveReceiptRow = async (r: any) => { receipts.push(r); return r; };
  return { svc, order, receipts, audits };
}
const cust = { id: CUST, role: 'customer' } as any;
const vend = { id: VEND, role: 'customer' } as any;

describe('split-online order second receipt', () => {
  it('deposit confirm -> partially_paid, balance receipt -> paid + balancePaid recorded', async () => {
    const { svc, order, audits } = harness();
    await svc.submitOrderReceipt(OID, cust, { method: 'instapay', receiptNumber: 'REF1001', amount: 50 });
    expect(order.paymentStatus).toBe('receipt_submitted');
    await svc.confirmOrderReceipt(OID, vend);
    expect(order.status).toBe('confirmed');
    expect(order.paymentStatus).toBe('partially_paid');
    // wrong balance amount rejected exactly
    await expect(svc.submitOrderReceipt(OID, cust,
      { method: 'instapay', receiptNumber: 'REF1002', amount: 149 }))
      .rejects.toThrow(/150/);
    await svc.submitOrderReceipt(OID, cust, { method: 'instapay', receiptNumber: 'REF1002', amount: 150 });
    expect(order.paymentStatus).toBe('partially_paid');
    expect(order.receiptStatus).toBe('pending');
    // idempotent re-submit same number: no second row
    await svc.submitOrderReceipt(OID, cust, { method: 'instapay', receiptNumber: 'REF1002', amount: 150 });
    await svc.confirmOrderReceipt(OID, vend);
    expect(order.paymentStatus).toBe('paid');
    expect(order.balancePaidMethod).toBe('online');
    expect(order.balancePaidAt).toBeInstanceOf(Date);
    // sequential replay idempotent
    await svc.confirmOrderReceipt(OID, vend);
    expect(order.paymentStatus).toBe('paid');
    expect(audits.filter((a) => a.action === 'order.receipt_confirmed')).toHaveLength(2);
    expect(audits.at(-1).details.stage).toBe('balance');
  });

  it('balance reject -> partially_paid, resubmit + confirm works', async () => {
    const { svc, order } = harness();
    order.status = 'confirmed'; order.paymentStatus = 'partially_paid';
    await svc.submitOrderReceipt(OID, cust, { method: 'instapay', receiptNumber: 'REF2001', amount: 150 });
    await svc.rejectOrderReceipt(OID, vend, 'مش واضح', 'unclear');
    expect(order.paymentStatus).toBe('partially_paid');
    expect(order.receiptStatus).toBe('rejected');
    await svc.submitOrderReceipt(OID, cust, { method: 'instapay', receiptNumber: 'REF2002', amount: 150 });
    await svc.confirmPayment(OID, vend);
    expect(order.paymentStatus).toBe('paid');
    expect(order.balancePaidMethod).toBe('online');
  });

  it('frontend wires balance pay + vendor confirm; migration chained', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const fe = fs.readFileSync(path.join(root, 'frontend/index.html'), 'utf8');
    // Balance-pay wiring (display-truth refactor): partially_paid +
    // non-cash balance (dnBalanceIsCash false for balanceMethod
    // 'online') shows the balance-receipt action in dnMinePayBtnHTML.
    expect(fe).toContain("if(ent.paymentStatus==='partially_paid'){\n    if(dnBalanceIsCash(ent)) return '';");
    expect(fe).toContain('أدخل رقم إيصال الباقي');
    expect(fe).toContain('تم استلام باقي المبلغ');
    const runAll = fs.readFileSync(path.join(root, 'backend/migrations/run-all.sh'), 'utf8');
    expect(runAll).toContain('split-online-order-balance-paid.sql');
  });
});
