// Wallet remaining-zero (synthetic): an approved refund whose ledger
// remaining is 0 while amount > 0 must reach a terminal status with
// no extra ledger debit and no full-amount proof notification, and
// a ledger remaining above amount must never be spent/paid above
// amount. Auth/presenter/notify are stubbed; the money paths are
// the real CommerceService methods.
import { CommerceService } from './commerce.module';

process.env.PLATFORM_OWNER_EMAIL = 'owner@synthetic.test';
const RID = '11111111-1111-4111-8111-111111111111';
const UID = '22222222-2222-4222-8222-222222222222';
const VID = '33333333-3333-4333-8333-333333333333';
const ADMIN = '44444444-4444-4444-8444-444444444444';

type Row = Record<string, unknown> & { status?: string };
function refund(over: Row = {}): Row {
  return {
    id: RID,
    userId: UID,
    vendorId: VID,
    requestNumber: 'RF-SYN-1',
    amount: 100,
    status: 'approved',
    cashHold: true,
    proofSubmittedAt: new Date(),
    receiptNumber: 'REF123456',
    payoutMethod: 'instapay',
    ...over,
  };
}
function makeSvc(r: Row, remaining: string) {
  const svc = Object.create(CommerceService.prototype) as Record<
    string,
    unknown
  >;
  const saved: Row[] = [];
  const notes: string[] = [];
  let committed = false;
  const manager = {
    createQueryBuilder: () => ({
      update: () => ({
        set: (patch: Row) => ({
          where: () => ({
            execute: () => {
              Object.assign(r, patch);
              return Promise.resolve({ affected: 1 });
            },
          }),
        }),
      }),
    }),
    findOne: () => Promise.resolve(r),
    find: () => Promise.resolve([]),
    create: (_e: unknown, o: Row) => o,
    save: (...a: Row[]) => {
      saved.push(a[a.length - 1]);
      return Promise.resolve(a[a.length - 1]);
    },
    query: (sql: string) =>
      Promise.resolve(
        sql.includes('SUM(amount)') ? [{ total: remaining, entries: '2' }] : [],
      ),
    getRepository: () => ({
      findOne: () =>
        Promise.resolve({ role: 'admin', email: 'owner@synthetic.test' }),
      find: () => Promise.resolve([]),
    }),
  };
  svc.ds = {
    createQueryRunner: () => ({
      connect: () => Promise.resolve(undefined),
      startTransaction: () => Promise.resolve(undefined),
      manager,
      isTransactionActive: true,
      commitTransaction: () => {
        committed = true;
        return Promise.resolve();
      },
      rollbackTransaction: () => Promise.resolve(undefined),
      release: () => Promise.resolve(undefined),
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(manager),
    getRepository: manager.getRepository,
    query: manager.query,
    manager,
  };
  svc.refunds = {
    findOne: () => Promise.resolve(r),
    find: () => Promise.resolve([]),
    update: (_w: Row, patch: Row) => {
      Object.assign(r, patch);
      return Promise.resolve({ affected: 1 });
    },
  };
  svc.tickets = {
    findOne: () =>
      Promise.resolve({
        id: 't1',
        status: 'new',
        disputeKind: 'refund',
        disputeRefId: RID,
        createdById: UID,
        ticketNumber: 'TK-1',
      }),
    update: () => Promise.resolve({ affected: 1 }),
  };
  svc.vendors = { findOne: () => Promise.resolve(null) };
  svc.audit = { create: (o: Row) => o, save: () => Promise.resolve(undefined) };
  svc.notify = (_u: string, _k: string, _t: string, body: string) => {
    notes.push(body);
    return Promise.resolve();
  };
  svc.notifyAdmins = () => Promise.resolve(undefined);
  svc.notifyRefundTeam = () => Promise.resolve(undefined);
  svc.notifyVendorOwnerOfSettlement = (
    _v: unknown,
    _u: unknown,
    _t: string,
    body: string,
  ) => {
    notes.push(body);
    return Promise.resolve();
  };
  svc.merchantNameOf = () => Promise.resolve('نشاط اصطناعي');
  svc.customerNameOf = () => Promise.resolve('عميل اصطناعي');
  svc.presentRefund = (x: Row) => Promise.resolve(x);
  svc.assertRefundNotSelf = () => Promise.resolve(undefined);
  svc.assertRefundSettlementActor = () =>
    Promise.resolve({
      id: VID,
      ownerId: ADMIN,
      nameAr: 'نشاط اصطناعي',
    });
  svc.assertPayoutProofFreeCrossTable = () => Promise.resolve(undefined);
  svc.assertPlatformDelegate = () => Promise.resolve(true);
  svc.assertDelegateNotParty = () => Promise.resolve(undefined);
  return {
    svc: svc as never as CommerceService &
      Record<string, (...a: never[]) => Promise<unknown>>,
    saved,
    notes,
    wasCommitted: () => committed,
    manager,
  };
}
const debits = (saved: Row[]) =>
  saved.filter((s) => typeof s.amount === 'number' && s.amount < 0);

describe('wallet remaining-zero terminal exit', () => {
  it('confirmRefundReceived remaining=0 settles with no debit', async () => {
    const r = refund();
    const { svc, saved, wasCommitted } = makeSvc(r, '0.00');
    await svc.confirmRefundReceived(RID, { id: UID } as never);
    expect(r.status).toBe('settled_customer');
    expect(wasCommitted()).toBe(true);
    expect(debits(saved)).toEqual([]);
  });

  it('approveCashPayout remaining=0 settles with no debit', async () => {
    const r = refund({ status: 'cash_pending_admin' });
    const { svc, saved, wasCommitted } = makeSvc(r, '0.00');
    await svc.approveCashPayout(RID, { id: ADMIN, role: 'admin' } as never);
    expect(r.status).toBe('settled_cash');
    expect(wasCommitted()).toBe(true);
    expect(debits(saved)).toEqual([]);
  });

  it('resolveRefundDispute (vendor) remaining=0 settles with no debit', async () => {
    const r = refund({ status: 'disputed', disputeTicketId: 't1' });
    const { svc, saved, wasCommitted } = makeSvc(r, '0.00');
    await svc.resolveRefundDispute(
      't1',
      { id: ADMIN, role: 'admin' } as never,
      false,
    );
    expect(r.status).toBe('settled_customer');
    expect(wasCommitted()).toBe(true);
    expect(debits(saved)).toEqual([]);
  });

  it('submitPayoutProof remaining=0 settles, stores no proof, no full-amount notify', async () => {
    const r = refund({
      cashHold: false,
      proofSubmittedAt: null,
      receiptNumber: null,
    });
    const { svc, notes } = makeSvc(r, '0.00');
    await svc.submitPayoutProof(RID, { id: ADMIN, role: 'admin' } as never, {
      receiptNumber: 'REF999888',
      payoutMethod: 'instapay',
    });
    expect(r.status).toBe('settled_wallet');
    expect(r.proofSubmittedAt).toBeNull();
    expect(notes.join(' ')).not.toContain('100');
  });

  it('holdRefundForCash remaining=0 settles instead of holding', async () => {
    const r = refund({ cashHold: false, proofSubmittedAt: null });
    const { svc, notes } = makeSvc(r, '0.00');
    await svc.holdRefundForCash(RID, { id: ADMIN, role: 'admin' } as never);
    expect(r.status).toBe('settled_wallet');
    expect(notes.join(' ')).not.toContain('100');
  });

  it('applyWalletCreditTx sweeps remaining=0 approved to settled_wallet', async () => {
    const r = refund({ cashHold: false, proofSubmittedAt: null });
    const { svc, manager } = makeSvc(r, '0.00');
    (manager as Record<string, unknown>).find = () => Promise.resolve([r]);
    const applied = await (
      svc as unknown as {
        applyWalletCreditTx: (...a: unknown[]) => Promise<number>;
      }
    ).applyWalletCreditTx(manager, UID, VID, 'order-syn', 100);
    expect(applied).toBe(0);
    expect(r.status).toBe('settled_wallet');
  });
});

describe('wallet remaining capped at amount on write', () => {
  it('confirmRefundReceived remaining=150 amount=100 debits only 100', async () => {
    const r = refund();
    const { svc, saved } = makeSvc(r, '150.00');
    await svc.confirmRefundReceived(RID, { id: UID } as never);
    expect(debits(saved).map((d) => d.amount)).toEqual([-100]);
    expect(r.status).toBe('settled_customer');
  });

  it('applyWalletCreditTx remaining=150 amount=50 spends only 50 and settles', async () => {
    const r = refund({ amount: 50, cashHold: false, proofSubmittedAt: null });
    const { svc, manager, saved } = makeSvc(r, '150.00');
    (manager as Record<string, unknown>).find = () => Promise.resolve([r]);
    (manager as Record<string, unknown>).query = (sql: string) =>
      Promise.resolve(
        sql.includes('GROUP BY')
          ? [{ refundRequestId: RID, bal: '150.00' }]
          : sql.includes('SUM(amount)')
            ? [{ total: '150.00', entries: '1' }]
            : [],
      );
    const applied = await (
      svc as unknown as {
        applyWalletCreditTx: (...a: unknown[]) => Promise<number>;
      }
    ).applyWalletCreditTx(manager, UID, VID, 'order-syn', 200);
    expect(applied).toBe(50);
    expect(debits(saved).map((d) => d.amount)).toEqual([-50]);
    expect(r.status).toBe('settled_wallet');
  });
});
