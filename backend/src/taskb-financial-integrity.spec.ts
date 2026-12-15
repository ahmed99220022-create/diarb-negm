// Task-B financial integrity (candidate 872c6a3) — regression pins
// for the defects fixed on fix/taskb-financial-872c6a3-20261214:
//  1) Rx priceOrder: raw-body sub-piastre price (0.001 -> stored
//     0.00) and full-entity save racing confirm/cancel (stale
//     awaiting entity overwrote a paid order). Now round2 + reject
//     sub-piastre + conditional claim (409 loser).
//  2) setOrderPaymentMethod: same full-save race -> conditional
//     claim on paymentMethod IS NULL + still-awaiting.
//  3) markCommissionCashPaid: raw-body 0.001 minted a 0.00 ledger
//     row; owed+0.009 passed tolerance then stored rounded past
//     the cap. Unified with Phase4 money (e992a51) on 73b813e: a
//     recorded cash receipt is piastre-exact or rejected — never
//     silently rounded to money not received; exact owed cap.
//     recordPayment itself never writes a sub-piastre/zero row.
//  4) Settlements: sales/refundsAmt had no maxDecimalPlaces and
//     the service stored them unrounded; net 0.001 passed >0.
//  5) Budget/category duplicate races: check-then-insert losers
//     took bare 23505 500s (setBudget, create/update category,
//     copyBudgets half-copy abort, default-category seed race).
//     Now the same Arabic 400 / skipped / tolerated seed.
// Behavioral unit tests with mock repositories (no DB): the race
// loser is simulated by update()/save() reporting the lost claim
// exactly as Postgres would (affected=0 / QueryFailedError 23505).
import { QueryFailedError } from 'typeorm';
import { CommerceService } from './commerce/commerce.module';
import { PeopleService } from './people/people.module';
import { FinanceService } from './finance/finance.module';
import { SettlementsService } from './settlements/settlements.module';

const OID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const UID = '33333333-3333-4333-8333-333333333333';

function svc<T>(Cls: new (...a: never[]) => T, fields: Record<string, unknown>): T {
  const o = Object.create(Cls.prototype) as Record<string, unknown>;
  Object.assign(o, fields);
  return o as T;
}
const dup23505 = () => {
  const e = new QueryFailedError('insert', [], new Error('duplicate key') as never);
  (e as unknown as { code: string }).code = '23505';
  return e;
};

describe('Task-B Rx priceOrder piastre + conditional claim', () => {
  function build(updateAffected = 1) {
    const order: Record<string, unknown> = {
      id: OID, vendorId: VID, userId: UID, orderNumber: 'RX1',
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      total: 0, subtotal: 0, notes: null,
    };
    const updates: unknown[] = [];
    const s = svc(CommerceService, {
      orders: {
        findOne: async () => ({ ...order }),
        update: async (where: unknown, patch: Record<string, unknown>) => {
          updates.push([where, patch]);
          if (updateAffected) Object.assign(order, patch);
          return { affected: updateAffected };
        },
        save: async () => { throw new Error('full-entity save must not be used'); },
        manager: { save: async () => ({}) },
      },
      vendors: { findOne: async () => ({ id: VID, ownerId: UID, nameAr: 'صيدلية' }) },
      orderItems: { find: async () => [] },
      notify: async () => undefined,
      notifyOwnerAndTeam: async () => undefined,
      presentOrder: (o: unknown) => o,
    });
    return { s, order, updates };
  }
  const vendorUser = { id: UID, role: 'customer' } as never;

  it('rejects a sub-piastre price instead of storing 0.00', async () => {
    const { s, updates } = build();
    await expect(s.priceOrder(OID, vendorUser, { price: 0.001 }))
      .rejects.toThrow('السعر لازم يكون رقم أكبر من صفر');
    expect(updates).toHaveLength(0);
  });

  it('rounds half-up to the piastre (10.005 -> 10.01) in the claim patch', async () => {
    const { s, updates } = build();
    await s.priceOrder(OID, vendorUser, { price: 10.005 });
    expect(updates).toHaveLength(1);
    const [where, patch] = updates[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(where).toMatchObject({
      id: OID, status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
    });
    expect(patch).toMatchObject({ subtotal: 10.01, total: 10.01 });
  });

  it('race loser (order just paid/cancelled) gets Arabic 409, no overwrite', async () => {
    const { s } = build(0);
    await expect(s.priceOrder(OID, vendorUser, { price: 50 }))
      .rejects.toThrow(/اتغيّرت حالته/);
  });
});

describe('Task-B setOrderPaymentMethod conditional claim', () => {
  function build(updateAffected = 1) {
    const order: Record<string, unknown> = {
      id: OID, vendorId: VID, userId: UID,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation', paymentMethod: null,
    };
    const updates: unknown[] = [];
    const s = svc(CommerceService, {
      orders: {
        findOne: async () => ({ ...order }),
        update: async (where: unknown, patch: Record<string, unknown>) => {
          updates.push([where, patch]);
          return { affected: updateAffected };
        },
        save: async () => { throw new Error('full-entity save must not be used'); },
      },
      vendors: {
        findOne: async () => ({
          id: VID, paymentDetails: { instapay: 'shop@instapay' },
          enabledPaymentMethods: ['instapay'],
        }),
      },
      orderItems: { find: async () => [] },
      presentOrder: (o: unknown) => o,
    });
    return { s, updates };
  }
  const customer = { id: UID, role: 'customer' } as never;

  it('claims only while method unset + awaiting', async () => {
    const { s, updates } = build();
    await s.setOrderPaymentMethod(OID, customer, 'instapay');
    const [where, patch] = updates[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(where.status).toBe('awaiting_payment_confirmation');
    expect(where.paymentMethod).toBeDefined(); // IsNull()
    expect(patch.paymentMethod).toBe('instapay');
  });

  it('race loser gets Arabic 409', async () => {
    const { s } = build(0);
    await expect(s.setOrderPaymentMethod(OID, customer, 'instapay'))
      .rejects.toThrow(/اتحددت أو حالته اتغيّرت/);
  });
});

describe('Task-B commission cash piastre + exact cap', () => {
  function build(owed: number) {
    const recorded: Record<string, unknown>[] = [];
    const s = svc(PeopleService, {
      // self-dealing guard (2026-12-15) reads DB role: actor is the
      // platform owner, exempt; piastre/cap rules then decide.
      ds: { getRepository: () => ({ findOne: async () => ({ id: UID, role: 'admin' }) }) },
      assertOwner: async () => undefined,
      vendors: {
        findOne: async () => ({
          id: VID, ownerId: UID, nameAr: 'نشاط', commissionPercent: 10,
          revenueModel: 'commission',
        }),
      },
      priorIdempotentAudit: async () => null,
      subscriptionSummary: async () => ({ commissionOwed: owed }),
      recordPayment: async (p: Record<string, unknown>) => { recorded.push(p); return p; },
      applyCommissionPaymentToStatements: async () => [],
      audit: { create: (x: unknown) => x, save: async (x: unknown) => x },
      auditActorName: async () => 'مالك',
      notify: async () => undefined,
      notifyTeamPaymentsView: async () => undefined,
      notifyAdmins: async () => undefined,
    });
    return { s: s as unknown as Record<string, (...a: never[]) => Promise<unknown>>, recorded };
  }
  const admin = { id: UID, role: 'admin' } as never;
  const call = (s: Record<string, (...a: never[]) => Promise<unknown>>, amount: number) =>
    s.markCommissionCashPaidLocked(VID as never, admin, amount as never, 'cash' as never, undefined as never);

  it('rejects sub-piastre 0.001 (no 0.00 ledger row)', async () => {
    const { s, recorded } = build(100);
    await expect(call(s, 0.001)).rejects.toThrow('المبلغ لازم يكون أكبر من صفر');
    expect(recorded).toHaveLength(0);
  });

  it('rejects owed+0.009 as sub-piastre (old tolerance stored past cap)', async () => {
    const { s, recorded } = build(100);
    await expect(call(s, 100.009)).rejects.toThrow(/بالقرش/);
    expect(recorded).toHaveLength(0);
  });

  it('rejects owed+0.01 piastre-exact past the cap', async () => {
    const { s, recorded } = build(100);
    await expect(call(s, 100.01)).rejects.toThrow(/أكبر من العمولة المستحقة/);
    expect(recorded).toHaveLength(0);
  });

  it('rejects 99.995 instead of silently rounding a cash receipt to 100', async () => {
    const { s, recorded } = build(100);
    await expect(call(s, 99.995)).rejects.toThrow(/بالقرش/);
    expect(recorded).toHaveLength(0);
  });

  it('records the exact piastre amount at the cap', async () => {
    const { s, recorded } = build(100);
    const out = await call(s, 100) as { amount: number };
    expect(out.amount).toBe(100);
    expect(recorded[0].amount).toBe(100);
  });

  it('recordPayment never writes sub-piastre/zero, rounds the rest', async () => {
    const saved: Record<string, unknown>[] = [];
    const s = svc(PeopleService, {
      payments: {
        create: (x: Record<string, unknown>) => x,
        save: async (x: Record<string, unknown>) => { saved.push(x); return x; },
      },
      monthBounds: () => ({ first: '2026-12-01', last: '2026-12-31' }),
    }) as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    const base = { vendorId: VID, kind: 'commission', method: 'cash', paidAt: new Date() };
    expect(await s.recordPayment({ ...base, amount: 0.001 } as never)).toBeNull();
    expect(await s.recordPayment({ ...base, amount: 0 } as never)).toBeNull();
    await s.recordPayment({ ...base, amount: 10.005 } as never);
    expect(saved).toHaveLength(1);
    expect(saved[0].amount).toBe(10.01);
  });
});

describe('Task-B settlement piastre rounding', () => {
  function build() {
    const created: Record<string, unknown>[] = [];
    const s = svc(SettlementsService, {
      vendors: { findOne: async () => ({ id: VID, ownerId: UID, nameAr: 'نشاط' }) },
      users: { findOne: async () => ({ id: UID, fullName: 'مالك' }) },
      audit: { create: (x: unknown) => x, save: async (x: unknown) => x },
      notifyVendorOwner: async () => undefined,
      ds: {
        getRepository: () => ({
          findOne: async () => ({ id: UID, role: 'admin', accountStatus: 'active' }),
          find: async () => [],
        }),
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
          query: async () => [],
          findOne: async () => null,
          create: (_e: unknown, x: Record<string, unknown>) => x,
          save: async (x: Record<string, unknown>) => {
            created.push(x);
            return { id: OID, createdAt: new Date(), updatedAt: new Date(), status: 'review', ...x };
          },
        }),
      },
    });
    // effectivePermissions reads ds; stub via prototype override is
    // not possible (module fn) — ds.query above returns [] rows.
    return { s, created };
  }
  const admin = { id: UID, role: 'admin' } as never;

  it('rejects net 0.001 (stored 0.00 before)', async () => {
    const { s, created } = build();
    await expect(s.create(admin, {
      vendorId: VID, period: '2026-12', sales: 10, refundsAmt: 0, net: 0.001,
    } as never)).rejects.toThrow('صافي التسوية لازم يكون أكبر من صفر');
    expect(created).toHaveLength(0);
  });

  it('rounds sales/refunds/net to the piastre before storing', async () => {
    const { s, created } = build();
    await s.create(admin, {
      vendorId: VID, period: '2026-12', sales: 10.005, refundsAmt: 0.004, net: 10.005,
    } as never);
    expect(created[0]).toMatchObject({ sales: 10.01, refundsAmt: 0, net: 10.01 });
  });
});

describe('Task-B budget/category duplicate races -> Arabic 400 / skipped', () => {
  const user = { id: UID, role: 'admin' } as never;

  it('setBudget loser gets the sequential Arabic 400, not 23505', async () => {
    const s = svc(FinanceService, {
      expenseCats: { findOne: async () => ({ id: VID, name: 'رواتب' }) },
      budgets: {
        findOne: async () => null,
        create: (x: unknown) => x,
        save: async () => { throw dup23505(); },
      },
      logExpense: async () => undefined,
      users: { findOne: async () => null },
    });
    await expect(s.setBudget(user, { categoryId: VID, month: '2026-12', amount: 100 } as never))
      .rejects.toThrow('في ميزانية للتصنيف والشهر دول أصلًا');
  });

  it('createExpenseCategory loser gets Arabic 400, not 23505', async () => {
    const s = svc(FinanceService, {
      ensureDefaultCategories: async () => undefined,
      expenseCats: {
        findOne: async () => null,
        create: (x: unknown) => x,
        save: async () => { throw dup23505(); },
      },
      logExpense: async () => undefined,
    });
    await expect(s.createExpenseCategory(user, { name: 'رواتب الموظفين' } as never))
      .rejects.toThrow('التصنيف ده موجود أصلًا');
  });

  it('copyBudgets skips a concurrently-won category and finishes the month', async () => {
    let saves = 0;
    const s = svc(FinanceService, {
      budgets: {
        find: async ({ where }: { where: { month: string } }) =>
          where.month === '2026-11'
            ? [{ categoryId: 'c1', amount: 10 }, { categoryId: 'c2', amount: 20 }]
            : [],
        create: (x: unknown) => x,
        save: async (x: unknown) => {
          saves += 1;
          if (saves === 1) throw dup23505();
          return x;
        },
      },
      logExpense: async () => undefined,
    });
    const out = await s.copyBudgets(user, { fromMonth: '2026-11', toMonth: '2026-12' } as never);
    expect(out).toMatchObject({ copied: 1, skipped: 1 });
  });

  it('ensureDefaultCategories tolerates the seed race', async () => {
    const s = svc(FinanceService, {
      expenseCats: {
        count: async () => 0,
        create: (x: unknown) => x,
        save: async () => { throw dup23505(); },
      },
    }) as unknown as Record<string, () => Promise<void>>;
    await expect(s.ensureDefaultCategories()).resolves.toBeUndefined();
  });
});
