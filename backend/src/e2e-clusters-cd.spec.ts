// e2e clusters C/D (2026-12-22): grant-refusal messages carry a
// human English twin (messageEn was empty), and the activity
// grant rule names the owner-only reason.
import { errorMessageEn } from './http-exception-filter';
import {
  assertActivityOwnerOnly,
  PERM_GRANT_ACTIVITY_OWNER_ONLY,
  PERM_GRANT_PLATFORM_OWNER_ONLY,
} from './rbac';
import { PeopleService } from './people/people.module';

describe('e2e-clusters-cd grant messages', () => {
  it('grant refusals have non-empty human messageEn', () => {
    expect(errorMessageEn(PERM_GRANT_ACTIVITY_OWNER_ONLY)).toContain(
      'activity owner only',
    );
    expect(errorMessageEn(PERM_GRANT_PLATFORM_OWNER_ONLY)).toContain(
      'platform owner only',
    );
    expect(errorMessageEn('النشاط ده مش بتاعك')).toBe(
      'This activity is not yours',
    );
  });
  it('activity grant rule: owner passes, employee refused with owner-only reason', () => {
    expect(() =>
      assertActivityOwnerOnly({ ownerId: 'u1' }, { id: 'u1' } as never),
    ).not.toThrow();
    expect(() =>
      assertActivityOwnerOnly({ ownerId: 'u1' }, { id: 'u2' } as never),
    ).toThrow(/صاحب النشاط بس/);
  });
});

// Unfreeze retry (cluster C/D follow-up): losing the frozen-state
// claim must RECOMPUTE open-statement remaining before retrying —
// a statement opened between the first check and the retry must
// keep the activity frozen.
describe('e2e-clusters-cd unfreeze retry remaining recheck', () => {
  type Svc = {
    vendors: unknown;
    commissionStatements: unknown;
    audit: unknown;
    notifyVendorAndTeam: () => Promise<void>;
    maybeUnfreezeAfterCommissionPayment: (id: string) => Promise<boolean>;
  };
  function svc(
    openByCall: Array<Array<{ amount: number; paidAmount: number }>>,
  ) {
    const s = Object.create(PeopleService.prototype) as Svc;
    const vendor = { id: 'v1', nameAr: 'نشاط', activityFrozen: true };
    let finds = 0;
    let updates = 0;
    s.vendors = {
      findOne: () => Promise.resolve({ ...vendor }),
      // First claim lost (affected 0); a retry claim would succeed.
      update: () => Promise.resolve({ affected: ++updates === 1 ? 0 : 1 }),
    };
    s.commissionStatements = {
      find: () =>
        Promise.resolve(openByCall[Math.min(finds++, openByCall.length - 1)]),
    };
    s.audit = { create: (x: unknown) => x, save: () => Promise.resolve() };
    s.notifyVendorAndTeam = () => Promise.resolve();
    return { s, counts: () => ({ finds, updates }) };
  }

  it('new open statement before retry keeps activity frozen', async () => {
    const { s, counts } = svc([[], [{ amount: 100, paidAmount: 0 }]]);
    await expect(s.maybeUnfreezeAfterCommissionPayment('v1')).resolves.toBe(
      false,
    );
    // Remaining recomputed (2 statement reads); retry never applied.
    expect(counts()).toEqual({ finds: 2, updates: 1 });
  });

  it('still nothing owed at retry: unfreeze applies', async () => {
    const { s, counts } = svc([[], []]);
    await expect(s.maybeUnfreezeAfterCommissionPayment('v1')).resolves.toBe(
      true,
    );
    expect(counts()).toEqual({ finds: 2, updates: 2 });
  });

  it('remaining owed at first check: no claim attempted', async () => {
    const { s, counts } = svc([[{ amount: 50, paidAmount: 20 }]]);
    await expect(s.maybeUnfreezeAfterCommissionPayment('v1')).resolves.toBe(
      false,
    );
    expect(counts()).toEqual({ finds: 1, updates: 0 });
  });
});
