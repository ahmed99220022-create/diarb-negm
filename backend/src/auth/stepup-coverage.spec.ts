// auth/stepup-coverage — alternate-route step-up audit negatives.
//
// Every sensitive write that previously relied on permission+audit
// only is now tier-1 at the SERVICE layer, so no alternate
// controller/mobile path can reach it without a fresh password
// proof: backup create/download/delete (+ role-edit grant),
// owner payment details (incl. the /admin/config alternate key),
// vendor bank details, vendor approval (approve/status/active/
// create-by-owner/grant), fees/subscription setters + money
// recording, employee reset/disable (the ops alternate to admin
// reset/disable), identity rewrite, hosting payment, seed-demo.
//
// Harness: services are built via Object.create with a fake
// DataSource whose auth_sessions rows we control (stale / fresh /
// risky / absent). A stale or sid-less (impersonation/legacy)
// actor must get STEP_UP_REQUIRED before any mutation; a fresh
// actor must pass the gate (and then hit the next check, e.g. a
// 404 for a missing row — proving the gate, not the route, moved).
import { AdminService } from '../admin/admin.module';
import { CatalogService } from '../catalog/catalog.module';
import { PeopleService } from '../people/people.module';
import { OpsService } from '../ops/ops.module';
import { HostingService } from '../hosting/hosting.module';
import { BackupController } from '../backup/backup.module';
import { ResetService } from '../reset/reset.module';
import { User } from '../entities';
import { STEP_UP_TIER1_ACTIONS } from './session-policy';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from '../common';

type UserRow = {
  id: string;
  role: string;
  status: string;
  fullName: string;
  email?: string | null;
};
type GenericRepo = {
  findOne: () => Promise<null>;
  find: () => Promise<never[]>;
  count: () => Promise<number>;
  create: (x: Record<string, unknown>) => Record<string, unknown>;
  save: (x: unknown) => Promise<unknown>;
  remove: (x: unknown) => Promise<unknown>;
  update: () => Promise<{ affected: number }>;
  manager: { getRepository: () => GenericRepo };
};
type UserRepo = Omit<GenericRepo, 'findOne'> & {
  findOne: (o: { where?: { id?: string } }) => Promise<UserRow | null>;
};
type FakeDs = {
  getRepository: (e: unknown) => UserRepo | GenericRepo;
  query: (sql: string, params: unknown[]) => Promise<unknown[]>;
  transaction: (
    fn: (em: {
      getRepository: FakeDs['getRepository'];
      query: FakeDs['query'];
    }) => Promise<unknown>,
  ) => Promise<unknown>;
};

const ADMIN = '11111111-1111-4111-8111-111111111111';
const VENDOR_OWNER = '22222222-2222-4222-8222-222222222222';
const TARGET = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const STALE = new Date(Date.now() - 60 * 60 * 1000);
const FRESH = new Date();

function makeWorld(
  authTimeAt: Date | null,
  opts: { stepUpRequired?: boolean } = {},
) {
  const users = new Map<string, UserRow>([
    [
      ADMIN,
      {
        id: ADMIN,
        role: 'admin',
        status: 'active',
        fullName: 'Owner',
        // Platform Owner identity: destructive owner-only routes
        // (deleteVendor) must reach the step-up check for him.
        email: 'ahmed99220022@gmail.com',
      },
    ],
    [
      VENDOR_OWNER,
      {
        id: VENDOR_OWNER,
        role: 'vendor',
        status: 'active',
        fullName: 'Vendor',
      },
    ],
    [
      TARGET,
      { id: TARGET, role: 'customer', status: 'active', fullName: 'Target' },
    ],
  ]);
  const session =
    authTimeAt === null
      ? null
      : {
          id: SID,
          userId: ADMIN,
          authTimeAt,
          stepUpRequired: !!opts.stepUpRequired,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 3600_000),
        };
  const vendorSession =
    authTimeAt === null ? null : { ...session!, userId: VENDOR_OWNER };
  const genericRepo: GenericRepo = {
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
    count: () => Promise.resolve(0),
    create: (x: Record<string, unknown>) => ({ ...x }),
    save: (x: unknown) => Promise.resolve(x),
    remove: (x: unknown) => Promise.resolve(x),
    update: () => Promise.resolve({ affected: 1 }),
    manager: { getRepository: () => genericRepo },
  };
  const userRepo: UserRepo = {
    ...genericRepo,
    findOne: (o: { where?: { id?: string } }) =>
      Promise.resolve(users.get(o?.where?.id ?? '') ?? null),
  };
  const ds: FakeDs = {
    getRepository: (e: unknown) => (e === User ? userRepo : genericRepo),
    query: (sql: string, params: unknown[]) => {
      if (sql.includes('FROM auth_sessions')) {
        const s = [session, vendorSession].find(
          (r) => r && r.id === params[0] && r.userId === params[1],
        );
        return Promise.resolve(
          s
            ? [
                {
                  authTimeAt: s.authTimeAt,
                  stepUpRequired: s.stepUpRequired,
                  revokedAt: s.revokedAt,
                  expiresAt: s.expiresAt,
                },
              ]
            : [],
        );
      }
      return Promise.resolve([]);
    },
    transaction: (
      fn: (em: {
        getRepository: FakeDs['getRepository'];
        query: FakeDs['query'];
      }) => Promise<unknown>,
    ) =>
      Promise.resolve(fn({ getRepository: ds.getRepository, query: ds.query })),
  };
  const mk = <T extends object>(
    cls: (abstract new (...args: never[]) => T) & { prototype: object },
    fields: Record<string, unknown> = {},
  ): T =>
    Object.assign(Object.create(cls.prototype) as unknown as T, {
      ds,
      users: userRepo,
      ...fields,
    });
  const vendorRow = {
    id: TARGET,
    ownerId: VENDOR_OWNER,
    status: 'pending',
    paymentDetails: {},
    enabledPaymentMethods: null,
    categoryId: null,
  };
  const vendorRepo = {
    ...genericRepo,
    findOne: () => Promise.resolve(vendorRow),
  };
  return {
    ds: ds as unknown as DataSource,
    users,
    admin: mk(AdminService, {
      roles: genericRepo,
      fees: genericRepo,
      config: genericRepo,
      audit: genericRepo,
    }),
    catalog: mk(CatalogService, {
      vendors: vendorRepo,
      cats: genericRepo,
      audit: genericRepo,
    }),
    people: mk(PeopleService, {
      vendors: vendorRepo,
      plans: genericRepo,
      subs: genericRepo,
      appConfig: genericRepo,
      config: genericRepo,
      audit: genericRepo,
    }),
    ops: mk(OpsService, { employees: genericRepo, audit: genericRepo }),
    hosting: mk(HostingService, { config: genericRepo, audit: genericRepo }),
    reset: mk(ResetService),
    staleAdmin: { id: ADMIN, role: 'admin', sid: SID } as AuthedUser,
    noSidAdmin: { id: ADMIN, role: 'admin' } as AuthedUser, // impersonation-shaped
    staleVendor: {
      id: VENDOR_OWNER,
      role: 'vendor',
      sid: SID,
    } as AuthedUser,
  };
}

const deny = (p: Promise<unknown>) =>
  expect(p).rejects.toThrow('STEP_UP_REQUIRED');

describe('stepup-coverage: stale session cannot reach sensitive writes', () => {
  const w = makeWorld(STALE);
  const a = w.staleAdmin;

  it('backup grant via role edit / capability grant (assign-role alternate)', async () => {
    await deny(
      w.admin.createRole({ name: 'x', permissions: ['admin.backup'] }, a),
    );
    await deny(
      w.admin.updateRole(TARGET, { permissions: ['admin.backup'] }, a),
    );
    await deny(w.admin.deleteRole(TARGET, a));
    await deny(w.admin.grantUser(TARGET, { kind: 'sell' }, a));
    await deny(w.admin.revokeUser(TARGET, { kind: 'sell' }, a));
  });

  it('owner payment settings + /admin/config alternate key + fees config', async () => {
    await deny(w.people.setOwnerPaymentDetails(a, { bankAccount: 'EG00' }));
    await deny(
      w.admin.setConfig(
        { key: 'owner_payment_details', value: { bankAccount: 'EG00' } },
        a,
      ),
    );
    await deny(
      w.admin.setConfig(
        { key: 'commission_global', value: { percent: 50 } },
        a,
      ),
    );
    await deny(w.admin.createFee({ placeName: 'x', fee: 10 } as never, a));
    await deny(w.admin.deleteFee(TARGET, a));
    await deny(
      w.admin.setMatrixCell(
        { originZoneId: 'a', destinationZoneId: 'b', fee: 1 },
        a,
      ),
    );
  });

  it('vendor bank-details change (owner of the vendor, stale session)', async () => {
    await deny(
      w.catalog.updatePaymentDetails(TARGET, w.staleVendor, {
        paymentDetails: { bankAccount: 'EG99' },
      }),
    );
  });

  it('vendor approval via every alternate route', async () => {
    await deny(w.catalog.approveVendorJoin(TARGET, {}, a));
    await deny(
      w.catalog.setVendorStatus(
        TARGET,
        'approved',
        ADMIN,
        undefined,
        undefined,
        { sid: SID },
      ),
    );
    await deny(w.catalog.setVendorStatus(TARGET, 'approved', ADMIN)); // no sid at all
    await deny(w.catalog.setVendorActive(TARGET, true, a));
    await deny(
      w.catalog.createVendorByOwner(a, {
        nameAr: 'نشاط',
        categoryId: TARGET,
        ownerId: TARGET,
      } as never),
    );
    await deny(w.catalog.deleteVendor(TARGET, a));
  });

  it('fees / subscription setters and money recording', async () => {
    await deny(w.catalog.setVendorTerms(TARGET, { amountMonthly: 1 }, a));
    await deny(w.people.changeVendorFees(a, TARGET, { amountMonthly: 1 }));
    await deny(w.people.grantVendorTrial(a, TARGET, { days: 30 }));
    await deny(w.people.setCategoryTiers([], a));
    await deny(w.people.createPlan({ nameAr: 'p', priceMonthly: 1 }, a));
    await deny(w.people.deletePlan(TARGET, a));
    await deny(w.people.deleteSubscription(TARGET, a));
    await deny(w.people.createSubscription(TARGET, TARGET, a));
    await deny(w.people.suspendVendor(TARGET, a));
    await deny(w.people.cancelVendorSubscription(TARGET, a));
    await deny(w.people.reactivateVendor(TARGET, a));
    await deny(w.people.setVendorActivityFrozen(a, TARGET, { frozen: true }));
    await deny(w.people.extendGrace(TARGET, a, 7));
    await deny(w.people.confirmSubscriptionReceipt(a, TARGET));
    await deny(w.people.rejectSubscriptionReceipt(a, TARGET));
    await deny(w.people.markCashPaid(TARGET, a, {}));
    await deny(w.people.recordSubscriptionPayment(TARGET, a, {}));
    await deny(w.people.markCommissionCashPaid(TARGET, a, 100));
    await deny(w.people.setCommissionEscalationDelegate(a, { userId: TARGET }));
  });

  it('admin reset/disable alternates in ops + identity rewrite + reactivation', async () => {
    await deny(w.ops.resetEmployeePassword(TARGET, a, 'NewPass2026!'));
    await deny(w.ops.tempPasswordForEmployee(TARGET, a));
    await deny(w.ops.createEmployee(a, { userId: TARGET } as never));
    await deny(w.ops.createEmployeeWithUser(a, {} as never));
    await deny(w.ops.updateEmployee(TARGET, a, { accountStatus: 'suspended' }));
    await deny(w.ops.deleteEmployee(TARGET, a));
    await deny(
      w.admin.updateUserProfile(TARGET, { email: 'evil@example.test' }, a),
    );
    await deny(w.admin.updateUserProfile(TARGET, { phone: '01000000009' }, a));
    await deny(w.admin.setUserStatus(TARGET, 'active', a)); // reactivation too
    await deny(w.admin.activateUser(TARGET, a));
  });

  it('courier approval/suspend/delete + vendor team permission grant', async () => {
    await deny(w.people.setCourierStatus(TARGET, 'approved', ADMIN, SID));
    await deny(w.people.setCourierStatus(TARGET, 'approved', ADMIN)); // no sid
    await deny(w.people.deleteCourier(TARGET, a));
    await deny(
      w.people.inviteTeamMember(TARGET, w.staleVendor, {
        name: 'x',
        phone: '01000000001',
        permissions: ['receipts.confirm'],
      }),
    );
  });

  it('hosting payment/switch + seed-demo', async () => {
    await deny(w.hosting.initiatePayment(a));
    await deny(
      w.hosting.requestSwitch(a, {
        provider: 'x',
        newBaseUrl: 'https://x.test',
      }),
    );
    await deny(w.reset.demoSeed(a));
  });

  it('backup create/download/delete never reach the backup service', async () => {
    const svc = {
      createManual: jest.fn(),
      download: jest.fn(),
      remove: jest.fn(),
      getRow: jest.fn(() => Promise.resolve(null)),
      enabled: () => true,
      list: jest.fn(),
    };
    const restoreSvc = {
      execute: jest.fn(),
      preview: jest.fn(),
      history: jest.fn(),
    };
    const ctrl = new BackupController(svc as never, restoreSvc as never, w.ds);
    const req = { ip: '1.2.3.4', headers: {} } as Parameters<
      BackupController['create']
    >[1];
    await deny(ctrl.create(a, req));
    await deny(ctrl.remove(a, TARGET, req));
    const res = {
      setHeader: jest.fn(),
      removeHeader: jest.fn(),
    } as unknown as Parameters<BackupController['download']>[3];
    await deny(ctrl.download(a, TARGET, req, res));
    // backup.restore step-up is enforced by the action-registry
    // executor (action-registry.spec.ts) since phase 1 removed the
    // legacy restore route.
    expect(restoreSvc.execute).not.toHaveBeenCalled();
    expect(svc.createManual).not.toHaveBeenCalled();
    expect(svc.download).not.toHaveBeenCalled();
    expect(svc.remove).not.toHaveBeenCalled();
  });
});

describe('stepup-coverage: sid-less (impersonation-shaped) actor fails closed', () => {
  const w = makeWorld(FRESH); // fresh row exists, but actor carries no sid
  const a = w.noSidAdmin;
  it('no-sid cannot approve, change fees, reset employee, or download backup', async () => {
    await deny(w.catalog.approveVendorJoin(TARGET, {}, a));
    await deny(w.people.changeVendorFees(a, TARGET, { amountMonthly: 1 }));
    await deny(w.people.setOwnerPaymentDetails(a, {}));
    await deny(w.ops.tempPasswordForEmployee(TARGET, a));
    await deny(w.admin.createRole({ name: 'x', permissions: [] }, a));
    const svc = {
      createManual: jest.fn(),
      download: jest.fn(),
      remove: jest.fn(),
      getRow: jest.fn(),
    };
    const restoreSvc = {
      execute: jest.fn(),
      preview: jest.fn(),
      history: jest.fn(),
    };
    const ctrl = new BackupController(svc as never, restoreSvc as never, w.ds);
    await deny(ctrl.create(a, { ip: null, headers: {} } as never));
    expect(svc.createManual).not.toHaveBeenCalled();
  });

  it('risky-flagged session (fingerprint change) is refused even if recent', async () => {
    const r = makeWorld(FRESH, { stepUpRequired: true });
    await deny(r.catalog.approveVendorJoin(TARGET, {}, r.staleAdmin));
    await deny(r.people.setOwnerPaymentDetails(r.staleAdmin, {}));
  });
});

describe('stepup-coverage: fresh proof passes the gate (next check decides)', () => {
  const w = makeWorld(FRESH);
  const a = w.staleAdmin; // same actor shape, session now fresh
  it('fresh actor is NOT refused with STEP_UP_REQUIRED', async () => {
    // Missing rows -> 404s after the gate; config write succeeds.
    await expect(
      w.catalog.approveVendorJoin(TARGET, {}, a),
    ).rejects.not.toThrow('STEP_UP_REQUIRED');
    await expect(w.people.deletePlan(TARGET, a)).rejects.not.toThrow(
      'STEP_UP_REQUIRED',
    );
    await expect(w.ops.tempPasswordForEmployee(TARGET, a)).rejects.not.toThrow(
      'STEP_UP_REQUIRED',
    );
    await expect(
      w.admin.setConfig(
        { key: 'owner_payment_details', value: { bankAccount: 'EG00' } },
        a,
      ),
    ).resolves.toBeTruthy();
    const svc = {
      createManual: jest.fn(() =>
        Promise.resolve({
          id: TARGET,
          kind: 'manual',
          status: 'ready',
          fileName: 'b.gz',
          sizeBytes: 1,
          sha256: 'x',
          tablesCount: 1,
          rowsTotal: 1,
        }),
      ),
      download: jest.fn(),
      remove: jest.fn(() => Promise.resolve({ deleted: true })),
      getRow: jest.fn(() => Promise.resolve(null)),
    };
    const restoreSvc = {
      execute: jest.fn(),
      preview: jest.fn(),
      history: jest.fn(),
    };
    const ctrl = new BackupController(svc as never, restoreSvc as never, w.ds);
    await expect(
      ctrl.create(a, { ip: null, headers: {} } as never),
    ).resolves.toMatchObject({ id: TARGET });
    await expect(
      ctrl.remove(a, TARGET, { ip: null, headers: {} } as never),
    ).resolves.toEqual({ deleted: true });
  });

  it('tier registry documents the newly gated actions', () => {
    for (const action of [
      'backup.download',
      'owner.payment-details.change',
      'vendor.bank-details.change',
      'vendor.approve',
      'fees.change-fees',
      'admin.employee.reset-password',
    ] as const) {
      expect(STEP_UP_TIER1_ACTIONS).toContain(action);
    }
  });
});
