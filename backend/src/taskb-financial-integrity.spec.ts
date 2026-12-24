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

function svc<T>(
  Cls: new (...a: never[]) => T,
  fields: Record<string, unknown>,
): T {
  const o = Object.create(Cls.prototype as object) as Record<string, unknown>;
  Object.assign(o, fields);
  if (!o.users) o.users = { findOne: () => Promise.resolve(null) };
  if (!o.audit)
    o.audit = {
      create: (x: unknown) => x,
      save: (x: unknown) => Promise.resolve(x),
    };
  return o as T;
}
const dup23505 = () => {
  const e = new QueryFailedError(
    'insert',
    [],
    new Error('duplicate key') as never,
  );
  (e as unknown as { code: string }).code = '23505';
  return e;
};

describe('Task-B Rx priceOrder piastre + conditional claim', () => {
  function build(updateAffected = 1) {
    const order: Record<string, unknown> = {
      id: OID,
      vendorId: VID,
      userId: UID,
      orderNumber: 'RX1',
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      total: 0,
      subtotal: 0,
      notes: 'تفاصيل الروشتة',
    };
    const updates: unknown[] = [];
    const s = svc(CommerceService, {
      orders: {
        findOne: () => Promise.resolve({ ...order }),
        update: (where: unknown, patch: Record<string, unknown>) => {
          updates.push([where, patch]);
          if (updateAffected) Object.assign(order, patch);
          return Promise.resolve({ affected: updateAffected });
        },
        save: () => {
          try {
            throw new Error('full-entity save must not be used');
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
        manager: { save: () => Promise.resolve({}) },
      },
      vendors: {
        findOne: () =>
          Promise.resolve({ id: VID, ownerId: UID, nameAr: 'صيدلية' }),
      },
      orderItems: { find: () => Promise.resolve([]) },
      ds: {
        transaction: (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            save: (_e: unknown, x: unknown) => Promise.resolve(x),
            update: (
              _e: unknown,
              where: unknown,
              patch: Record<string, unknown>,
            ) => {
              updates.push([where, patch]);
              if (updateAffected) Object.assign(order, patch);
              return Promise.resolve({ affected: updateAffected });
            },
          }),
      },
      settleRxWallet: () => Promise.resolve(order),
      notify: () => Promise.resolve(undefined),
      notifyOwnerAndTeam: () => Promise.resolve(undefined),
      presentOrder: (o: unknown) => o,
    });
    return { s, order, updates };
  }
  const vendorUser = { id: UID, role: 'customer' } as never;

  it('rejects a sub-piastre price instead of storing 0.00', async () => {
    const { s, updates } = build();
    await expect(
      s.priceOrder(OID, vendorUser, { price: 0.001 }),
    ).rejects.toThrow('السعر لازم يكون رقم أكبر من صفر');
    expect(updates).toHaveLength(0);
  });

  it('rounds half-up to the piastre (10.005 -> 10.01) in the claim patch', async () => {
    const { s, updates } = build();
    await s.priceOrder(OID, vendorUser, { price: 10.005 });
    expect(updates).toHaveLength(1);
    const [where, patch] = updates[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(where).toMatchObject({
      id: OID,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
    });
    expect(patch).toMatchObject({ subtotal: 10.01, total: 10.01 });
  });

  it('race loser (order just paid/cancelled) gets Arabic 409, no overwrite', async () => {
    const { s } = build(0);
    await expect(s.priceOrder(OID, vendorUser, { price: 50 })).rejects.toThrow(
      /اتغيّرت حالته/,
    );
  });
});

describe('Task-B setOrderPaymentMethod conditional claim', () => {
  function build(updateAffected = 1) {
    const order: Record<string, unknown> = {
      id: OID,
      vendorId: VID,
      userId: UID,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      paymentMethod: null,
      subtotal: 100,
      total: 100,
    };
    const updates: unknown[] = [];
    const s = svc(CommerceService, {
      orders: {
        findOne: () => Promise.resolve({ ...order }),
        update: (where: unknown, patch: Record<string, unknown>) => {
          updates.push([where, patch]);
          return Promise.resolve({ affected: updateAffected });
        },
        save: () => {
          try {
            throw new Error('full-entity save must not be used');
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
      },
      vendors: {
        findOne: () =>
          Promise.resolve({
            id: VID,
            paymentDetails: { instapay: 'shop@instapay' },
            enabledPaymentMethods: ['instapay'],
          }),
      },
      orderItems: { find: () => Promise.resolve([]) },
      ds: {
        transaction: (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            save: (_e: unknown, x: unknown) => Promise.resolve(x),
            update: (
              _e: unknown,
              where: unknown,
              patch: Record<string, unknown>,
            ) => {
              updates.push([where, patch]);
              return Promise.resolve({ affected: updateAffected });
            },
          }),
      },
      settleRxWallet: () => Promise.resolve(order),
      presentOrder: (o: unknown) => o,
    });
    return { s, updates };
  }
  const customer = { id: UID, role: 'customer' } as never;

  it('claims only while method unset + awaiting', async () => {
    const { s, updates } = build();
    await s.setOrderPaymentMethod(OID, customer, 'instapay');
    const [where, patch] = updates[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(where.status).toBe('awaiting_payment_confirmation');
    expect(where.paymentMethod).toBeDefined(); // IsNull()
    expect(patch.paymentMethod).toBe('instapay');
  });

  it('race loser gets Arabic 409', async () => {
    const { s } = build(0);
    await expect(
      s.setOrderPaymentMethod(OID, customer, 'instapay'),
    ).rejects.toThrow(/اتحددت أو حالته اتغيّرت/);
  });
});

describe('Task-B commission cash piastre + exact cap', () => {
  function build(owed: number) {
    const recorded: Record<string, unknown>[] = [];
    const s = svc(PeopleService, {
      // self-dealing guard (2026-12-15) reads DB role: actor is the
      // platform owner, exempt; piastre/cap rules then decide.
      ds: {
        getRepository: () => ({
          findOne: () =>
            Promise.resolve({
              id: UID,
              role: 'admin',
              email: 'owner@example.test',
            }),
        }),
      },
      assertOwner: () => Promise.resolve(undefined),
      vendors: {
        findOne: () =>
          Promise.resolve({
            id: VID,
            ownerId: UID,
            nameAr: 'نشاط',
            commissionPercent: 10,
            revenueModel: 'commission',
          }),
      },
      priorIdempotentAudit: () => Promise.resolve(null),
      subscriptionSummary: () => Promise.resolve({ commissionOwed: owed }),
      recordPayment: (p: Record<string, unknown>) => {
        recorded.push(p);
        return Promise.resolve(p);
      },
      applyCommissionPaymentToStatements: () => Promise.resolve([]),
      audit: {
        create: (x: unknown) => x,
        save: (x: unknown) => Promise.resolve(x),
      },
      auditActorName: () => Promise.resolve('مالك'),
      notify: () => Promise.resolve(undefined),
      notifyTeamPaymentsView: () => Promise.resolve(undefined),
      notifyAdmins: () => Promise.resolve(undefined),
    });
    return {
      s: s as unknown as Record<string, (...a: never[]) => Promise<unknown>>,
      recorded,
    };
  }
  const admin = { id: UID, role: 'admin' } as never;
  const call = (
    s: Record<string, (...a: never[]) => Promise<unknown>>,
    amount: number,
  ) =>
    s.markCommissionCashPaidLocked(
      VID as never,
      admin,
      amount as never,
      'cash' as never,
      undefined as never,
    );

  it('rejects sub-piastre 0.001 (no 0.00 ledger row)', async () => {
    const { s, recorded } = build(100);
    await expect(call(s, 0.001)).rejects.toThrow(
      'المبلغ لازم يكون أكبر من صفر',
    );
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
    const out = (await call(s, 100)) as { amount: number };
    expect(out.amount).toBe(100);
    expect(recorded[0].amount).toBe(100);
  });

  it('recordPayment never writes sub-piastre/zero, rounds the rest', async () => {
    const saved: Record<string, unknown>[] = [];
    const s = svc(PeopleService, {
      payments: {
        create: (x: Record<string, unknown>) => x,
        save: (x: Record<string, unknown>) => {
          saved.push(x);
          return Promise.resolve(x);
        },
      },
      monthBounds: () => ({ first: '2026-12-01', last: '2026-12-31' }),
    }) as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    const base = {
      vendorId: VID,
      kind: 'commission',
      method: 'cash',
      paidAt: new Date(),
    };
    expect(
      await s.recordPayment({ ...base, amount: 0.001 } as never),
    ).toBeNull();
    expect(await s.recordPayment({ ...base, amount: 0 } as never)).toBeNull();
    await s.recordPayment({ ...base, amount: 10.005 } as never);
    expect(saved).toHaveLength(1);
    expect(saved[0].amount).toBe(10.01);
  });
});

describe('Task-B settlement piastre rounding (RC-F1 server recalc)', () => {
  // RC-F1: client amounts are ignored; the stored figures are the
  // server recomputation from source rows. One paid order is seeded
  // through the transaction fake.
  function build(orderTotal: number | null) {
    const created: Record<string, unknown>[] = [];
    const txRepo = (entity: { name: string }) => {
      if (entity.name === 'Order')
        return {
          find: () =>
            Promise.resolve(
              orderTotal == null
                ? []
                : [
                    {
                      id: OID,
                      vendorId: VID,
                      status: 'delivered',
                      paymentMethod: 'card_gateway',
                      paymentStatus: 'paid',
                      total: orderTotal,
                      subtotal: orderTotal,
                      cashOnDeliveryFee: 0,
                      createdAt: new Date(),
                    },
                  ],
            ),
        };
      if (entity.name === 'User')
        return {
          findOne: () =>
            Promise.resolve({
              id: UID,
              role: 'admin',
              accountStatus: 'active',
              fullName: 'مالك',
              email: 'owner@example.test',
            }),
          find: () => Promise.resolve([]),
        };
      if (entity.name === 'Settlement')
        return {
          find: () => Promise.resolve([]),
          create: (x: Record<string, unknown>) => x,
          save: (x: Record<string, unknown>) => {
            created.push(x);
            return Promise.resolve({
              id: OID,
              createdAt: new Date(),
              updatedAt: new Date(),
              status: 'review',
              ...x,
            });
          },
        };
      return {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
        create: (x: Record<string, unknown>) => x,
        save: (x: unknown) => Promise.resolve(x),
      };
    };
    const s = svc(SettlementsService, {
      vendors: {
        findOne: () =>
          Promise.resolve({ id: VID, ownerId: UID, nameAr: 'نشاط' }),
      },
      users: { findOne: () => Promise.resolve({ id: UID, fullName: 'مالك' }) },
      audit: {
        create: (x: unknown) => x,
        save: (x: unknown) => Promise.resolve(x),
      },
      notifyVendorOwner: () => Promise.resolve(undefined),
      ds: {
        getRepository: txRepo,
        transaction: (fn: (tx: unknown) => Promise<unknown>) =>
          fn({ query: () => Promise.resolve([]), getRepository: txRepo }),
      },
    });
    return { s, created };
  }
  const admin = { id: UID, role: 'admin' } as never;
  process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';

  it('client net 0.001 with no source money computes 0 and is rejected', async () => {
    const { s, created } = build(null);
    await expect(
      s.create(admin, {
        vendorId: VID,
        period: '2026-12',
        sales: 10,
        refundsAmt: 0,
        net: 0.001,
      }),
    ).rejects.toThrow('مفيش مبلغ محصّل لدى المنصة');
    expect(created).toHaveLength(0);
  });

  it('stored amounts are the recomputed piastre-exact source figures', async () => {
    const { s, created } = build(10.01);
    await s.create(admin, {
      vendorId: VID,
      period: '2026-12',
      sales: 999,
      refundsAmt: 0.004,
      net: 999,
    });
    expect(created[0]).toMatchObject({
      sales: 10.01,
      refundsAmt: 0,
      net: 10.01,
    });
  });
});

describe('Task-B budget/category duplicate races -> Arabic 400 / skipped', () => {
  const user = { id: UID, role: 'admin' } as never;

  it('setBudget loser gets the sequential Arabic 400, not 23505', async () => {
    const s = svc(FinanceService, {
      expenseCats: {
        findOne: () => Promise.resolve({ id: VID, name: 'رواتب' }),
      },
      budgets: {
        findOne: () => Promise.resolve(null),
        create: (x: unknown) => x,
        save: () => {
          try {
            throw dup23505();
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
      },
      logExpense: () => Promise.resolve(undefined),
      users: { findOne: () => Promise.resolve(null) },
    });
    await expect(
      s.setBudget(user, {
        categoryId: VID,
        month: '2026-12',
        amount: 100,
      }),
    ).rejects.toThrow('في ميزانية للتصنيف والشهر دول أصلًا');
  });

  it('createExpenseCategory loser gets Arabic 400, not 23505', async () => {
    const s = svc(FinanceService, {
      ensureDefaultCategories: () => Promise.resolve(undefined),
      expenseCats: {
        findOne: () => Promise.resolve(null),
        create: (x: unknown) => x,
        save: () => {
          try {
            throw dup23505();
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
      },
      logExpense: () => Promise.resolve(undefined),
    });
    await expect(
      s.createExpenseCategory(user, { name: 'رواتب الموظفين' }),
    ).rejects.toThrow('التصنيف ده موجود أصلًا');
  });

  it('copyBudgets skips a concurrently-won category and finishes the month', async () => {
    let saves = 0;
    const s = svc(FinanceService, {
      budgets: {
        find: ({ where }: { where: { month: string } }) =>
          Promise.resolve(
            where.month === '2026-11'
              ? [
                  { categoryId: 'c1', amount: 10 },
                  { categoryId: 'c2', amount: 20 },
                ]
              : [],
          ),
        create: (x: unknown) => x,
        save: (x: unknown) => {
          try {
            saves += 1;
            if (saves === 1) throw dup23505();
            return Promise.resolve(x);
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
      },
      logExpense: () => Promise.resolve(undefined),
    });
    const out = await s.copyBudgets(user, {
      fromMonth: '2026-11',
      toMonth: '2026-12',
    });
    expect(out).toMatchObject({ copied: 1, skipped: 1 });
  });

  it('ensureDefaultCategories tolerates the seed race', async () => {
    const s = svc(FinanceService, {
      expenseCats: {
        count: () => Promise.resolve(0),
        create: (x: unknown) => x,
        save: () => {
          try {
            throw dup23505();
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
      },
    }) as unknown as Record<string, () => Promise<void>>;
    await expect(s.ensureDefaultCategories()).resolves.toBeUndefined();
  });
});
