// Split-online second receipt (orders): deposit confirm leaves
// partially_paid; balance receipt upload/confirm/reject + resubmit.
import type { AuthedUser } from '../common';
import { CommerceService } from './commerce.module';
import * as fs from 'fs';
import * as path from 'path';

const OID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const CUST = '33333333-3333-4333-8333-333333333333';
const VEND = '44444444-4444-4444-8444-444444444444';

type Row = Record<string, unknown>;

interface OrderRow extends Row {
  status: string;
  paymentStatus: string;
  receiptStatus: string | null;
  balancePaidMethod?: string;
  balancePaidAt?: Date;
}

interface ReceiptRow extends Row {
  status?: unknown;
}

interface AuditRow extends Row {
  action?: unknown;
  details?: { stage?: unknown };
}

interface SvcStub {
  orders: {
    findOne: () => Promise<OrderRow>;
    save: (o: OrderRow) => Promise<OrderRow>;
    update: (w: unknown, patch: Row) => Promise<{ affected: number }>;
    manager: { save: (e: unknown, o: Row) => Promise<Row> };
  };
  vendors: { findOne: () => Promise<Row> };
  users: { findOne: () => Promise<Row> };
  receipts: {
    find: () => Promise<ReceiptRow[]>;
    findOne: (q: { where: { status?: unknown } }) => Promise<ReceiptRow | null>;
    create: (o: ReceiptRow) => ReceiptRow;
    update: (w: unknown, patch: Row) => Promise<{ affected: number }>;
  };
  audit: {
    create: (o: AuditRow) => AuditRow;
    save: (o: AuditRow) => Promise<AuditRow>;
  };
  ds: {
    manager: {
      getRepository: () => {
        create: (o: Row) => Row;
        save: (o: Row) => Promise<Row>;
        delete: () => Promise<undefined>;
      };
    };
  };
  presentOrderLoaded: (o: OrderRow) => Promise<OrderRow>;
  receiptActorKind: () => Promise<string>;
  people: { assertVendorActivated: () => Promise<undefined> };
  moneyTx: <T>(fn: (em: null) => Promise<T>) => Promise<T>;
  moneyRepo: <T>(em: unknown, e: unknown, repo: T) => T;
  createDeliveryForOrder: () => Promise<undefined>;
  notify: () => Promise<undefined>;
  notifyAdmins: () => Promise<undefined>;
  notifyVendorTeamWithPerm: () => Promise<undefined>;
  notifyReceiptDecisionDual: () => Promise<undefined>;
  vendorTitleOf: () => Promise<null>;
  customerNameOf: () => Promise<string>;
  auditActorName: () => Promise<string>;
  checkReceiptPhotoHashFree: () => Promise<{
    hash: string | null;
    unfetchable: boolean;
  }>;
  checkReceiptPayee: () => Promise<{
    mismatch: boolean;
    detail: null;
    nameMissing: boolean;
  }>;
  assertReceiptNumberFree: () => Promise<{ crossMethod: boolean }>;
  saveReceiptRow: (r: ReceiptRow) => Promise<ReceiptRow>;
  submitOrderReceipt: (
    orderId: string,
    user: AuthedUser,
    b: { method?: unknown; receiptNumber?: unknown; amount?: unknown },
  ) => Promise<unknown>;
  confirmOrderReceipt: (orderId: string, user: AuthedUser) => Promise<unknown>;
  rejectOrderReceipt: (
    orderId: string,
    user: AuthedUser,
    reason?: string,
    reasonCode?: string,
  ) => Promise<unknown>;
  confirmPayment: (orderId: string, user: AuthedUser) => Promise<unknown>;
}

function harness(): {
  svc: SvcStub;
  order: OrderRow;
  receipts: ReceiptRow[];
  audits: AuditRow[];
} {
  const order: OrderRow = {
    id: OID,
    orderNumber: 'DN-1',
    userId: CUST,
    vendorId: VID,
    status: 'awaiting_payment_confirmation',
    paymentStatus: 'awaiting_payment_confirmation',
    paymentMethod: 'instapay',
    total: 200,
    amountDueNow: 50,
    balanceDue: 150,
    balanceMethod: 'online',
    paymentModeSnapshot: 'split_online',
    walletCreditApplied: 0,
    receiptStatus: null,
    deliveryFee: 0,
    cashOnDeliveryFee: 0,
  };
  const vendor: Row = {
    id: VID,
    ownerId: VEND,
    nameAr: 'نشاط',
    paymentDetails: { instapay: '0100' },
  };
  const receipts: ReceiptRow[] = [];
  const audits: AuditRow[] = [];
  const svc = Object.create(CommerceService.prototype) as SvcStub;
  svc.orders = {
    findOne: () => Promise.resolve(order),
    save: (o: OrderRow) => Promise.resolve(o),
    update: (_w: unknown, patch: Row) => {
      Object.assign(order, patch);
      return Promise.resolve({ affected: 1 });
    },
    manager: { save: (_e: unknown, o: Row) => Promise.resolve(o) },
  };
  svc.vendors = { findOne: () => Promise.resolve(vendor) };
  svc.users = {
    findOne: () =>
      Promise.resolve({
        id: CUST,
        fullName: 'عميل',
        phone: '0100',
        gender: null,
      }),
  };
  svc.receipts = {
    find: () => Promise.resolve(receipts),
    findOne: ({ where }: { where: { status?: unknown } }) =>
      Promise.resolve(receipts.find((r) => r.status === where.status) ?? null),
    create: (o: ReceiptRow) => o,
    update: (_w: unknown, patch: Row) => {
      receipts
        .filter((r) => r.status === 'pending')
        .forEach((r) => Object.assign(r, patch));
      return Promise.resolve({ affected: 1 });
    },
  };
  svc.audit = {
    create: (o: AuditRow) => o,
    save: (o: AuditRow) => {
      audits.push(o);
      return Promise.resolve(o);
    },
  };
  svc.ds = {
    manager: {
      getRepository: () => ({
        create: (o: Row) => o,
        save: (o: Row) => Promise.resolve({ id: 'claim-1', ...o }),
        delete: (): Promise<undefined> => Promise.resolve(undefined),
      }),
    },
  };
  svc.presentOrderLoaded = (o: OrderRow) => Promise.resolve(o);
  svc.receiptActorKind = () => Promise.resolve('vendor');
  svc.people = {
    assertVendorActivated: (): Promise<undefined> => Promise.resolve(undefined),
  };
  svc.moneyTx = <T>(fn: (em: null) => Promise<T>): Promise<T> => fn(null);
  svc.moneyRepo = <T>(_em: unknown, _e: unknown, repo: T): T => repo;
  svc.createDeliveryForOrder = (): Promise<undefined> =>
    Promise.resolve(undefined);
  svc.notify = (): Promise<undefined> => Promise.resolve(undefined);
  svc.notifyAdmins = (): Promise<undefined> => Promise.resolve(undefined);
  svc.notifyVendorTeamWithPerm = (): Promise<undefined> =>
    Promise.resolve(undefined);
  svc.notifyReceiptDecisionDual = (): Promise<undefined> =>
    Promise.resolve(undefined);
  svc.vendorTitleOf = (): Promise<null> => Promise.resolve(null);
  svc.customerNameOf = () => Promise.resolve('عميل');
  svc.auditActorName = () => Promise.resolve('تاجر');
  svc.checkReceiptPhotoHashFree = () =>
    Promise.resolve({ hash: null, unfetchable: false });
  svc.checkReceiptPayee = () =>
    Promise.resolve({ mismatch: false, detail: null, nameMissing: false });
  svc.assertReceiptNumberFree = () => Promise.resolve({ crossMethod: false });
  svc.saveReceiptRow = (r: ReceiptRow) => {
    receipts.push(r);
    return Promise.resolve(r);
  };
  return { svc, order, receipts, audits };
}
const cust: AuthedUser = {
  id: CUST,
  sub: CUST,
  phone: null,
  role: 'customer',
};
const vend: AuthedUser = {
  id: VEND,
  sub: VEND,
  phone: null,
  role: 'customer',
};

describe('split-online order second receipt', () => {
  it('deposit confirm -> partially_paid, balance receipt -> paid + balancePaid recorded', async () => {
    const { svc, order, audits } = harness();
    await svc.submitOrderReceipt(OID, cust, {
      method: 'instapay',
      receiptNumber: 'REF1001',
      amount: 50,
    });
    expect(order.paymentStatus).toBe('receipt_submitted');
    await svc.confirmOrderReceipt(OID, vend);
    expect(order.status).toBe('confirmed');
    expect(order.paymentStatus).toBe('partially_paid');
    // wrong balance amount rejected exactly
    await expect(
      svc.submitOrderReceipt(OID, cust, {
        method: 'instapay',
        receiptNumber: 'REF1002',
        amount: 149,
      }),
    ).rejects.toThrow(/150/);
    await svc.submitOrderReceipt(OID, cust, {
      method: 'instapay',
      receiptNumber: 'REF1002',
      amount: 150,
    });
    expect(order.paymentStatus).toBe('partially_paid');
    expect(order.receiptStatus).toBe('pending');
    // idempotent re-submit same number: no second row
    await svc.submitOrderReceipt(OID, cust, {
      method: 'instapay',
      receiptNumber: 'REF1002',
      amount: 150,
    });
    await svc.confirmOrderReceipt(OID, vend);
    expect(order.paymentStatus).toBe('paid');
    expect(order.balancePaidMethod).toBe('online');
    expect(order.balancePaidAt).toBeInstanceOf(Date);
    // sequential replay idempotent
    await svc.confirmOrderReceipt(OID, vend);
    expect(order.paymentStatus).toBe('paid');
    expect(
      audits.filter((a) => a.action === 'order.receipt_confirmed'),
    ).toHaveLength(2);
    expect(audits.at(-1)?.details?.stage).toBe('balance');
  });

  it('balance reject -> partially_paid, resubmit + confirm works', async () => {
    const { svc, order } = harness();
    order.status = 'confirmed';
    order.paymentStatus = 'partially_paid';
    await svc.submitOrderReceipt(OID, cust, {
      method: 'instapay',
      receiptNumber: 'REF2001',
      amount: 150,
    });
    await svc.rejectOrderReceipt(OID, vend, 'مش واضح', 'unclear');
    expect(order.paymentStatus).toBe('partially_paid');
    expect(order.receiptStatus).toBe('rejected');
    await svc.submitOrderReceipt(OID, cust, {
      method: 'instapay',
      receiptNumber: 'REF2002',
      amount: 150,
    });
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
    expect(fe).toContain(
      "if(ent.paymentStatus==='partially_paid'){\n    if(dnBalanceIsCash(ent)) return '';",
    );
    expect(fe).toContain('أدخل رقم إيصال الباقي');
    expect(fe).toContain('تم استلام باقي المبلغ');
    const runAll = fs.readFileSync(
      path.join(root, 'backend/migrations/run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('split-online-order-balance-paid.sql');
  });
});
