// Prio-money & wallet (2026-12-15, base 7cde92f) — regression pins:
// 1) Receipt PHOTO dedup was one-directional: dues submits checked
//    payment_receipts, but order/booking submits never checked
//    subscription_payment_receipts — one transfer photo could prove
//    a dues payment AND a customer order payment.
// 2) Refund payout/cash proof dedup ran only between refund
//    requests: the customer's own original receipt photo/number
//    could be re-attached as the vendor's payout proof, settling
//    the refund with no money moving back.
// 3) Non-atomic money tails: markCommissionCashPaid / markCashPaid /
//    finalizeSubscriptionPayment / confirmPayment /
//    confirmOrderReceipt wrote ledger+row+audit as separate
//    commits (finalize even saved the subscription BEFORE the
//    ledger). Critical writes now share one transaction; delivery
//    creation is healed on confirm replay; zero-amount finalize
//    refuses instead of extending coverage with no ledger row.
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { CommerceService } from './commerce/commerce.module';
import { PeopleService } from './people/people.module';
import { PaymentReceipt, SubscriptionPaymentReceipt } from './entities';
import { sha256Hex } from './receipt-antifraud';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, unknown>;
type CommerceSvc = Omit<CommerceService, 'ds' | 'receipts' | 'audit'> & {
  ds: unknown;
  receipts: { find: () => Promise<unknown[]> };
  audit: {
    save: () => Promise<undefined>;
    create: (x: unknown) => unknown;
  };
  assertPayoutProofFreeCrossTable: (
    method: string,
    receiptNumber: string | null,
    photoHash: string | null,
    userId: string,
  ) => Promise<void>;
  checkReceiptPhotoHashFree: (
    kind: string,
    id: string,
    url: string,
    userId: string,
    strict: boolean,
  ) => Promise<string>;
};

function commerceSvc(): CommerceSvc {
  return Object.create(CommerceService.prototype) as CommerceSvc;
}

describe('prio-money 2 — payout proof cross-table dedup', () => {
  function svcWith(rows: { payment?: Row[]; sub?: Row[] }): CommerceSvc {
    const s = commerceSvc();
    s.ds = {
      manager: {
        getRepository: (entity: unknown) => ({
          find: ({ where }: { where: Record<string, unknown> }) => {
            const all =
              entity === PaymentReceipt
                ? (rows.payment ?? [])
                : entity === SubscriptionPaymentReceipt
                  ? (rows.sub ?? [])
                  : [];
            return Promise.resolve(
              all.filter((r) =>
                Object.entries(where).every(([k, v]) => r[k] === v),
              ),
            );
          },
        }),
      },
    };
    return s;
  }

  it('live customer receipt with same method+number blocks payout proof', async () => {
    const s = svcWith({
      payment: [
        {
          method: 'instapay',
          receiptNumberNorm: 'ABC123',
          status: 'confirmed',
          userId: UUID2,
        },
      ],
    });
    await expect(
      s.assertPayoutProofFreeCrossTable('instapay', 'abc-123', null, UUID),
    ).rejects.toThrow(/مستخدم قبل كده/);
  });

  it('same number under a different method is allowed (S4 soft rule)', async () => {
    const s = svcWith({
      payment: [
        {
          method: 'vodafone_cash',
          receiptNumberNorm: 'ABC123',
          status: 'confirmed',
          userId: UUID2,
        },
      ],
    });
    await expect(
      s.assertPayoutProofFreeCrossTable('instapay', 'ABC123', null, UUID),
    ).resolves.toBeUndefined();
  });

  it('wallet-family compatibility: vodafone receipt blocks etisalat payout proof only via wallet code, not each other', async () => {
    // vodafone vs etisalat are DIFFERENT methods (Ahmed S4 rule).
    const s = svcWith({
      sub: [
        {
          method: 'vodafone_cash',
          receiptNumberNorm: '999',
          status: 'pending',
          submittedBy: UUID2,
        },
      ],
    });
    await expect(
      s.assertPayoutProofFreeCrossTable('etisalat_cash', '999', null, UUID),
    ).resolves.toBeUndefined();
    await expect(
      s.assertPayoutProofFreeCrossTable('vodafone_cash', '999', null, UUID),
    ).rejects.toThrow(/مستخدم قبل كده/);
  });

  it('rejected evidence frees only its own submitter', async () => {
    const s = svcWith({
      payment: [
        {
          method: 'instapay',
          receiptNumberNorm: 'ABC123',
          status: 'rejected',
          userId: UUID2,
        },
      ],
    });
    await expect(
      s.assertPayoutProofFreeCrossTable('instapay', 'ABC123', null, UUID),
    ).rejects.toThrow(/مستخدم قبل كده/);
    await expect(
      s.assertPayoutProofFreeCrossTable('instapay', 'ABC123', null, UUID2),
    ).resolves.toBeUndefined();
  });

  it('live receipt photo blocks payout/cash proof across all methods', async () => {
    const hash = 'a'.repeat(64);
    const s = svcWith({
      sub: [
        {
          method: 'wallet',
          receiptPhotoHash: hash,
          status: 'confirmed',
          submittedBy: UUID2,
        },
      ],
    });
    await expect(
      s.assertPayoutProofFreeCrossTable('', null, hash, UUID),
    ).rejects.toThrow(/صورة الإثبات/);
  });

  it('wiring: submitPayoutProof + submitCashProof call the cross-table check (pre + in-tx guard)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf-8',
    );
    const calls = src.split('assertPayoutProofFreeCrossTable(').length - 1;
    // 1 definition + payout pre-check + payout guard + cash pre-check + cash guard
    expect(calls).toBeGreaterThanOrEqual(5);
    expect(src).toMatch(
      /assertPayoutProofFreeCrossTable\(\s*method,\s*receiptNumber,\s*photoSha,\s*user\.id,\s*tx,?\s*\)/,
    );
  });
});

describe('prio-money 1 — order receipt photo vs dues receipts', () => {
  let server: http.Server;
  let url: string;
  const bytes = Buffer.from('synthetic-receipt-photo-bytes');
  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(bytes);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address() as { port: number };
    url = `http://127.0.0.1:${addr.port}/receipt.jpg`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });

  function svcWithSubRows(subRows: Row[]): CommerceSvc {
    const s = commerceSvc();
    s.receipts = { find: () => Promise.resolve([]) };
    s.audit = {
      save: () => Promise.resolve(undefined),
      create: (x: unknown) => x,
    };
    s.ds = {
      manager: {
        getRepository: (entity: unknown) => ({
          find: () =>
            Promise.resolve(
              entity === SubscriptionPaymentReceipt ? subRows : [],
            ),
        }),
      },
    };
    return s;
  }

  it('photo already proving a dues payment cannot prove an order payment', async () => {
    const hash = sha256Hex(bytes);
    const s = svcWithSubRows([
      { receiptPhotoHash: hash, status: 'confirmed', submittedBy: UUID2 },
    ]);
    await expect(
      s.checkReceiptPhotoHashFree('order', UUID, url, UUID, true),
    ).rejects.toThrow(/مستخدمة قبل كده/);
  });

  it('rejected dues photo frees only its own submitter', async () => {
    const hash = sha256Hex(bytes);
    const s = svcWithSubRows([
      { receiptPhotoHash: hash, status: 'rejected', submittedBy: UUID2 },
    ]);
    await expect(
      s.checkReceiptPhotoHashFree('booking', UUID, url, UUID, true),
    ).rejects.toThrow(/مستخدمة قبل كده/);
    const s2 = svcWithSubRows([
      { receiptPhotoHash: hash, status: 'rejected', submittedBy: UUID },
    ]);
    await expect(
      s2.checkReceiptPhotoHashFree('booking', UUID, url, UUID, true),
    ).resolves.toBe(hash);
  });

  it('unused photo passes and returns its SHA-256', async () => {
    const s = svcWithSubRows([]);
    await expect(
      s.checkReceiptPhotoHashFree('order', UUID, url, UUID, true),
    ).resolves.toBe(sha256Hex(bytes));
  });
});

describe('prio-money 3 — atomic money tails (people)', () => {
  type Em = {
    getRepository: (entity: { name: string }) => {
      create: (x: unknown) => unknown;
      save: () => Promise<Record<string, never>>;
      find: () => Promise<never[]>;
      update: () => Promise<{ affected: number }>;
      findOne: () => Promise<null>;
    };
  };
  type PeopleSvc = Omit<
    PeopleService,
    | 'ds'
    | 'vendors'
    | 'plans'
    | 'subs'
    | 'notify'
    | 'notifyTeamPaymentsView'
    | 'notifyAdmins'
    | 'subscriptionSummary'
  > & {
    ds: unknown;
    assertOwner: () => Promise<void>;
    vendors: { findOne: () => Promise<Record<string, unknown>> };
    priorIdempotentAudit: () => Promise<null>;
    subscriptionSummary: () => Promise<{ commissionOwed: number }>;
    notify: () => Promise<void>;
    notifyTeamPaymentsView: () => Promise<void>;
    notifyAdmins: () => Promise<void>;
    maybeUnfreezeAfterCommissionPayment: () => Promise<boolean>;
    currentPaidUntil: () => Promise<null>;
    plans: { findOne: () => Promise<{ id: string; priceMonthly: number }> };
    subs: { save: () => Promise<void> };
    markCommissionCashPaidLocked: (
      vendorId: string,
      admin: { id: string },
      amount: number,
      method: string,
    ) => Promise<{ amount: number }>;
    finalizeSubscriptionPayment: (
      sub: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<unknown>;
  };

  function peopleSvc(): PeopleSvc {
    return Object.create(PeopleService.prototype) as PeopleSvc;
  }

  it('markCommissionCashPaid: ledger+statements+audit share one tx; audit failure => no notify', async () => {
    const s = peopleSvc();
    const writes: string[] = [];
    let txUsed = false;
    const em = {
      getRepository: (entity: { name: string }) => ({
        create: (x: unknown) => x,
        save: () => {
          writes.push(entity.name);
          if (entity.name === 'AuditLog')
            return Promise.reject(new Error('audit down'));
          return Promise.resolve({});
        },
        find: () => Promise.resolve([]),
        update: () => Promise.resolve({ affected: 1 }),
        findOne: () => Promise.resolve(null),
      }),
    };
    s.ds = {
      transaction: (fn: (em: Em) => Promise<unknown>) => {
        txUsed = true;
        return Promise.resolve(fn(em));
      },
      getRepository: () => ({
        findOne: () => Promise.resolve({ id: ADMIN, role: 'admin' }),
      }),
    };
    s.assertOwner = () => Promise.resolve(undefined);
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: UUID,
          ownerId: UUID2,
          nameAr: 'نشاط',
          commissionPercent: 10,
          revenueModel: 'commission',
        }),
    };
    s.priorIdempotentAudit = () => Promise.resolve(null);
    s.subscriptionSummary = () => Promise.resolve({ commissionOwed: 100 });
    let notified = 0;
    s.notify = () => {
      notified++;

      return Promise.resolve();
    };
    s.notifyTeamPaymentsView = () => {
      notified++;

      return Promise.resolve();
    };
    s.notifyAdmins = () => {
      notified++;

      return Promise.resolve();
    };
    s.maybeUnfreezeAfterCommissionPayment = () => Promise.resolve(false);
    await expect(
      s.markCommissionCashPaidLocked(UUID, { id: ADMIN }, 50, 'cash'),
    ).rejects.toThrow('audit down');
    expect(txUsed).toBe(true);
    // Ledger write was attempted INSIDE the tx (rolls back with it
    // in Postgres); notifications never fired.
    expect(writes).toContain('SubscriptionPayment');
    expect(notified).toBe(0);
  });

  it('markCommissionCashPaid happy path commits then notifies', async () => {
    const s = peopleSvc();
    const writes: string[] = [];
    const em = {
      getRepository: (entity: { name: string }) => ({
        create: (x: unknown) => x,
        save: () => {
          writes.push(entity.name);
          return Promise.resolve({});
        },
        find: () => Promise.resolve([]),
        update: () => Promise.resolve({ affected: 1 }),
        findOne: () => Promise.resolve(null),
      }),
    };
    s.ds = {
      transaction: (fn: (em: Em) => Promise<unknown>) =>
        Promise.resolve(fn(em)),
      getRepository: () => ({
        findOne: () => Promise.resolve({ id: ADMIN, role: 'admin' }),
      }),
    };
    s.assertOwner = () => Promise.resolve(undefined);
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: UUID,
          ownerId: UUID2,
          nameAr: 'نشاط',
          commissionPercent: 10,
          revenueModel: 'commission',
        }),
    };
    s.priorIdempotentAudit = () => Promise.resolve(null);
    s.subscriptionSummary = () => Promise.resolve({ commissionOwed: 100 });
    let notified = 0;
    s.notify = () => {
      notified++;

      return Promise.resolve();
    };
    s.notifyTeamPaymentsView = () => {
      notified++;

      return Promise.resolve();
    };
    s.notifyAdmins = () => {
      notified++;

      return Promise.resolve();
    };
    s.maybeUnfreezeAfterCommissionPayment = () => Promise.resolve(false);
    const out = await s.markCommissionCashPaidLocked(
      UUID,
      { id: ADMIN },
      50,
      'instapay',
    );
    expect(out.amount).toBe(50);
    expect(writes).toEqual(
      expect.arrayContaining(['SubscriptionPayment', 'AuditLog']),
    );
    expect(notified).toBe(3);
  });

  it('finalizeSubscriptionPayment: zero amount refuses before any write (zero = silence)', async () => {
    const s = peopleSvc();
    let saved = 0;
    s.currentPaidUntil = () => Promise.resolve(null);
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: UUID,
          ownerId: UUID2,
          nameAr: 'نشاط',
          status: 'approved',
        }),
    };
    s.plans = { findOne: () => Promise.resolve({ id: UUID, priceMonthly: 0 }) };
    s.subs = {
      save: () => {
        saved++;

        return Promise.resolve();
      },
    };
    s.notify = () => {
      saved++;

      return Promise.resolve();
    };
    const sub = { id: UUID, vendorId: UUID, planId: UUID, status: 'past_due' };
    await expect(
      s.finalizeSubscriptionPayment(sub, {
        method: 'cash',
        admin: { id: UUID2 },
        auditAction: 'subscription.paid',
      }),
    ).rejects.toThrow(/مفيش مبلغ اشتراك/);
    expect(saved).toBe(0);
    expect(sub.status).toBe('past_due');
  });

  it('wiring: all four tails + confirm doors use moneyTx; replay heals delivery', () => {
    const people = fs.readFileSync(
      path.join(__dirname, 'people', 'people.module.ts'),
      'utf-8',
    );
    const commerce = fs.readFileSync(
      path.join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf-8',
    );
    expect(
      people.split('await this.moneyTx(').length - 1,
    ).toBeGreaterThanOrEqual(3);
    expect(
      commerce.split('await this.moneyTx(').length - 1,
    ).toBeGreaterThanOrEqual(2);
    expect(commerce).toContain(
      "if (o.status === 'confirmed') await this.createDeliveryForOrder(o, v);",
    );
    expect(people).toContain('sumMoney(fresh.map((r) => r.amount))');
    expect(people).toContain('compareMoney(opts.amount, totalAmount) !== 0');
  });
});
