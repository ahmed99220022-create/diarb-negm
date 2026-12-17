// MoneyWF audit (2026-12-14, candidate 73b813e + e992a51 + a44089f
// merged locally) — regression pins for defects found by synthetic
// concurrency probes against a throwaway Postgres + API:
//  1) Recurring salary: delete+recreate an identical rule generated
//     the same month TWICE (generation marks were deleted with the
//     rule). Marks are now tombstones and generation refuses an
//     orphan-mark duplicate; twin live rules still both generate.
//  2) Recurring generation used a stale pre-transaction snapshot —
//     a rule deactivated/repriced meanwhile generated at the old
//     amount. Now re-read FOR UPDATE inside the tx, fresh row only.
//  3) Finance update/delete were plain save/remove: update racing
//     delete could resurrect a deleted expense/budget/rule. Now
//     conditional update/delete with affected checks (404 loser).
//  4) Booking idempotency: a concurrent same-key replay lost on
//     the slot-clash ConflictException and was told «slot taken»
//     about its OWN booking (sequential replay worked). The catch
//     now returns the winner on conflict too (source pin; the full
//     race is proven against Postgres, not mocks).
//  5) Direct admin refund (order + booking) silently rounded a
//     raw-body 10.005 to a 10.01 wallet credit. Piastre-exact or
//     rejected, same policy as commission cash-paid (source pin).
//  6) approveRefund 500'd on a legacy request with no parent id
//     (TypeORM null where). No parent = no heal, approval proceeds.
import * as fs from 'fs';
import * as path from 'path';
import { FinanceService } from './finance/finance.module';

const SRC = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const CAT = '11111111-1111-4111-8111-111111111111';
const RULE = '22222222-2222-4222-8222-222222222222';
const DEAD_RULE = '33333333-3333-4333-8333-333333333333';
const COST = '44444444-4444-4444-8444-444444444444';
const USER = {
  id: '55555555-5555-4555-8555-555555555555',
  role: 'admin',
} as never;

type FinanceApi = {
  ensureDefaultCategories: () => Promise<undefined>;
  categoryMap: () => Promise<Map<string, { id: string; name: string }>>;
  logExpense: () => Promise<void>;
  recurringGeneratedIds: () => Promise<Set<string>>;
  generateRecurringExpenses: (
    user: unknown,
    opts: unknown,
  ) => Promise<{ counts: { generated: number } }>;
  updateExpense: (user: unknown, id: string, body: unknown) => Promise<unknown>;
  updateBudget: (user: unknown, id: string, body: unknown) => Promise<unknown>;
  deleteBudget: (user: unknown, id: string) => Promise<unknown>;
};

function financeSvc(over: Record<string, unknown>): FinanceApi {
  const s = Object.create(FinanceService.prototype) as FinanceApi;
  s.ensureDefaultCategories = () => Promise.resolve(undefined);
  s.categoryMap = () =>
    Promise.resolve(new Map([[CAT, { id: CAT, name: 'رواتب الموظفين' }]]));
  s.logExpense = () => Promise.resolve();
  s.recurringGeneratedIds = () => Promise.resolve(new Set<string>());
  Object.assign(s, over);
  return s;
}

describe('MoneyWF recurring generation — fresh rule + orphan guard', () => {
  function build(opts: {
    freshActive: boolean;
    freshAmount: number;
    orphan: boolean;
  }) {
    const savedCosts: Array<Record<string, unknown> & { amount?: number }> = [];
    const ruleRow = {
      id: RULE,
      categoryId: CAT,
      label: 'راتب صناعي',
      amount: 1000,
      dayOfMonth: 1,
      isActive: true,
      createdById: null,
    };
    const s = financeSvc({
      recRules: { find: () => Promise.resolve([ruleRow]) },
      ds: {
        transaction: (fn: (em: unknown) => unknown) =>
          Promise.resolve(
            fn({
              query: () => Promise.resolve([]),
              findOne: (
                entity: { name: string },
                q: { where: { id: string } },
              ) => {
                if (entity.name === 'RecurringExpenseRule') {
                  if (q.where.id === RULE) {
                    return Promise.resolve({
                      ...ruleRow,
                      isActive: opts.freshActive,
                      amount: opts.freshAmount,
                    });
                  }
                  return Promise.resolve(null); // orphan owner is dead
                }
                if (entity.name === 'PlatformCost') {
                  return Promise.resolve(
                    opts.orphan
                      ? {
                          id: COST,
                          label: 'راتب صناعي — 2026-11',
                          categoryId: CAT,
                        }
                      : null,
                  );
                }
                return Promise.resolve(null);
              },
              getRepository: (entity: { name: string }) =>
                entity.name === 'RecurringExpenseGeneration'
                  ? {
                      findOne: () => Promise.resolve(null),
                      find: () =>
                        Promise.resolve(
                          opts.orphan
                            ? [
                                {
                                  ruleId: DEAD_RULE,
                                  month: '2026-11',
                                  costId: COST,
                                },
                              ]
                            : [],
                        ),
                      create: (x: Record<string, unknown>) => x,
                      save: (x: Record<string, unknown>) => Promise.resolve(x),
                    }
                  : {
                      findOne: () =>
                        Promise.resolve(
                          opts.orphan
                            ? {
                                id: COST,
                                label: 'راتب صناعي — 2026-11',
                                categoryId: CAT,
                              }
                            : null,
                        ),
                      create: (x: Record<string, unknown>) => x,
                      save: (
                        x: Record<string, unknown> & { amount?: number },
                      ) => {
                        savedCosts.push(x);
                        return Promise.resolve({ ...x, id: 'new-cost' });
                      },
                    },
            }),
          ),
      },
    });
    return { s, savedCosts };
  }

  it('generates from the FRESH amount, not the stale plan snapshot', async () => {
    const { s, savedCosts } = build({
      freshActive: true,
      freshAmount: 2500.5,
      orphan: false,
    });
    const out = await s.generateRecurringExpenses(USER, { month: '2026-11' });
    expect(out.counts.generated).toBe(1);
    expect(savedCosts[0].amount).toBe(2500.5);
  });

  it('a rule deactivated meanwhile does not generate', async () => {
    const { s, savedCosts } = build({
      freshActive: false,
      freshAmount: 1000,
      orphan: false,
    });
    const out = await s.generateRecurringExpenses(USER, { month: '2026-11' });
    expect(out.counts.generated).toBe(0);
    expect(savedCosts).toHaveLength(0);
  });

  it('delete+recreate identical rule does not pay the month twice (orphan mark)', async () => {
    const { s, savedCosts } = build({
      freshActive: true,
      freshAmount: 1000,
      orphan: true,
    });
    const out = await s.generateRecurringExpenses(USER, { month: '2026-11' });
    expect(out.counts.generated).toBe(0);
    expect(savedCosts).toHaveLength(0);
  });

  it('deleteRecurringRule keeps generation marks (tombstone, source pin)', () => {
    const src = SRC('finance/finance.module.ts');
    expect(src).not.toContain('await this.recGens.delete({ ruleId: id })');
    expect(src).toContain('generation marks are KEPT as');
  });
});

describe('MoneyWF finance conditional update/delete', () => {
  it('updateExpense loser (deleted meanwhile) is 404, never resurrects', async () => {
    const s = financeSvc({
      costs: {
        findOne: () =>
          Promise.resolve({
            id: COST,
            date: '2026-11-05',
            label: 'راتب',
            amount: 100,
            categoryId: CAT,
            receiptUrl: null,
            createdById: null,
          }),
        update: () => Promise.resolve({ affected: 0 }),
        save: () => Promise.reject(new Error('plain save must not be used')),
      },
      expenseCats: { findOne: () => Promise.resolve({ id: CAT }) },
      users: { findOne: () => Promise.resolve(null) },
    });
    await expect(s.updateExpense(USER, COST, { amount: 200 })).rejects.toThrow(
      /المصروف غير موجود/,
    );
  });

  it('updateBudget loser is 404', async () => {
    const s = financeSvc({
      budgets: {
        findOne: () =>
          Promise.resolve({
            id: COST,
            categoryId: CAT,
            month: '2026-11',
            amount: 100,
          }),
        update: () => Promise.resolve({ affected: 0 }),
        save: () => Promise.reject(new Error('plain save must not be used')),
      },
    });
    await expect(s.updateBudget(USER, COST, { amount: 200 })).rejects.toThrow(
      /الميزانية غير موجودة/,
    );
  });

  it('deleteBudget double-delete loser is 404 (one audit row only)', async () => {
    let audits = 0;
    const s = financeSvc({
      budgets: {
        findOne: () =>
          Promise.resolve({
            id: COST,
            categoryId: CAT,
            month: '2026-11',
            amount: 100,
          }),
        delete: () => Promise.resolve({ affected: 0 }),
      },
      expenseCats: {
        findOne: () => Promise.resolve({ id: CAT, name: 'رواتب' }),
      },
    });
    s.logExpense = () => {
      audits += 1;
      return Promise.resolve();
    };
    await expect(s.deleteBudget(USER, COST)).rejects.toThrow(
      /الميزانية غير موجودة/,
    );
    expect(audits).toBe(0);
  });
});

describe('MoneyWF commerce wiring pins', () => {
  const src = SRC('commerce/commerce.module.ts');
  it('booking + service-booking idem catch returns winner on ConflictException', () => {
    // Whitespace-insensitive: prettier may wrap after &&.
    expect(src).toMatch(/bkIdemKey &&\s+\(e instanceof ConflictException/);
    expect(src).toMatch(/svcIdemKey &&\s+\(e instanceof ConflictException/);
  });
  it('direct refund amount piastre-exact in both order and booking paths', () => {
    const hits = src.split('مبلغ الاسترداد لازم يكون بالقرش').length - 1;
    expect(hits).toBe(2);
  });
  it('approveRefund tolerates a missing parent id (no null where)', () => {
    expect(src).toContain(
      "const parentId = r.kind === 'order' ? r.orderId : r.bookingId;",
    );
    expect(src).not.toContain('orderId: r.orderId!');
    expect(src).not.toContain('bookingId: r.bookingId!');
  });
});
