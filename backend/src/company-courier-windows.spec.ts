// Company-courier permission windows + step-up (gap audit 2026-12-15).
//
// Before: PATCH /vendors/:id/delivery-company/couriers/:id/permissions
// accepted permissionWindows and silently ignored them, and neither
// it nor courier removal required a fresh password proof — unlike
// inviteTeamMember / updateTeamMember / createTeamWindow, which gate
// the same sensitive grant at Tier-1. The windows themselves reuse
// the one rbac engine (deny wins, [startsAt,endsAt), auto-revert at
// read time); this spec pins the company-courier wiring around it:
// activity/company-owner only, step-up before any mutation, audit
// before/after, undefined-windows preserves, [] clears.
import { PeopleService } from './people/people.module';
import { effectiveTeamPermissions, teamRowGrants } from './rbac';

const OWNER = '11111111-1111-4111-8111-111111111111';
const COURIER_USER = '22222222-2222-4222-8222-222222222222';
const COURIER_ID = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

function world(opts: { fresh?: boolean; existingWindows?: unknown[] } = {}) {
  const fresh = opts.fresh !== false;
  const audits: Record<string, unknown>[] = [];
  const notifies: unknown[][] = [];
  const closeUser = jest.fn();
  const teamRow: Record<string, unknown> = {
    id: 'team-1',
    vendorId: 'v-1',
    userId: COURIER_USER,
    role: 'courier',
    permissions: ['orders.view'],
    permissionWindows: opts.existingWindows ?? [],
    status: 'active',
    expiresAt: null,
  };
  const courier: Record<string, unknown> = {
    id: COURIER_ID,
    userId: COURIER_USER,
    companyId: 'co-1',
    company: 'شركة',
    affiliationSource: 'company',
    status: 'approved',
  };
  const deleted: unknown[] = [];
  type PermOut = {
    permissionWindows: Array<Record<string, unknown>>;
    permissions: string[];
    effectivePermissions: string[];
    effectiveStatus: string;
    removed?: boolean;
  };
  type Proto = {
    cleanTeamPermissions: unknown;
    cleanTeamWindows: unknown;
    setCompanyCourierPermissions: (
      this: Record<string, unknown>,
      vendorId: string,
      user: unknown,
      courierId: string,
      permissions: unknown,
      windows?: unknown,
      expiresAt?: unknown,
    ) => Promise<PermOut>;
    removeCompanyCourier: (
      this: Record<string, unknown>,
      vendorId: string,
      user: unknown,
      courierId: string,
    ) => Promise<PermOut>;
  };
  const proto = PeopleService.prototype as never as Proto;
  const fakeThis: Record<string, unknown> = {
    vendorCompanyOrThrow: () =>
      Promise.resolve({
        vendor: {
          id: 'v-1',
          ownerId: OWNER,
          activityFrozen: false,
          nameAr: 'شركة النقل',
        },
        company: { id: 'co-1', name: 'شركة', ownerUserId: OWNER },
      }),
    couriers: {
      findOne: () => Promise.resolve(courier),
      save: (c: unknown) => Promise.resolve(c),
    },
    team: {
      findOne: () => Promise.resolve(teamRow),
      delete: (w: unknown) => {
        deleted.push(w);
        return Promise.resolve({ affected: 1 });
      },
    },
    cleanTeamPermissions: proto.cleanTeamPermissions,
    cleanTeamWindows: proto.cleanTeamWindows,
    ds: {
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(Date.now() - (fresh ? 0 : 2 * H)),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: new Date(Date.now() + 24 * H),
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'vendor',
          },
        ]),
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        Promise.resolve(
          fn({
            query: () => Promise.resolve([]),
            // Team-extra P2-2: locked Courier row rechecked in tx.
            findOne: (e: { name?: string }) =>
              Promise.resolve(e?.name === 'Courier' ? courier : teamRow),
            create: (_e: unknown, dto: Record<string, unknown>) => ({ ...dto }),
            delete: (_e: unknown, w: unknown) => {
              deleted.push(w);
              return Promise.resolve({ affected: 1 });
            },
            save: (r: Record<string, unknown>) => {
              if (r.action) audits.push(r);
              return Promise.resolve(r);
            },
          }),
        ),
    },
    notify: (...args: unknown[]) => {
      notifies.push(args);
      return Promise.resolve();
    },
    audit: {
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => {
        audits.push(x);
        return Promise.resolve(x);
      },
    },
    auditActorName: () => Promise.resolve('صاحب الشركة'),
    courierView: (c: unknown) => c,
    realtime: { closeUser },
  };
  const setPerms = (
    user: unknown,
    permissions: unknown,
    windows?: unknown,
    expiresAt?: unknown,
  ): Promise<PermOut> =>
    Reflect.apply<Record<string, unknown>, unknown[], Promise<PermOut>>(
      proto.setCompanyCourierPermissions,
      fakeThis,
      ['v-1', user, COURIER_ID, permissions, windows, expiresAt],
    );
  const remove = (user: unknown): Promise<PermOut> =>
    Reflect.apply<Record<string, unknown>, unknown[], Promise<PermOut>>(
      proto.removeCompanyCourier,
      fakeThis,
      ['v-1', user, COURIER_ID],
    );
  return {
    setPerms,
    remove,
    teamRow,
    courier,
    audits,
    notifies,
    closeUser,
    deleted,
    owner: { id: OWNER, role: 'vendor', sid: SID },
  };
}

describe('company-courier windows: timed allow/deny via the rbac engine', () => {
  it('deny window removes a base permission now and auto-reverts at endsAt', async () => {
    const w = world();
    const endsAt = iso(Date.now() + 2 * H);
    const out = await w.setPerms(
      w.owner,
      ['orders.view', 'deliveries.view'],
      [{ code: 'deliveries.view', effect: 'deny', endsAt }],
    );
    expect(out.permissionWindows).toHaveLength(1);
    expect(out.permissionWindows[0]).toMatchObject({
      code: 'deliveries.view',
      effect: 'deny',
      endsAt,
      createdBy: OWNER,
    });
    expect(out.effectivePermissions).toEqual(['orders.view']);
    expect(out.effectiveStatus).toBe('active');
    // Auto-revert is read-time: after endsAt the base grant is back.
    const rowLike = {
      status: 'active',
      permissions: out.permissions,
      permissionWindows: out.permissionWindows,
    };
    expect(
      teamRowGrants(rowLike, 'deliveries.view', new Date(Date.now() + 3 * H)),
    ).toBe(true);
    expect(
      effectiveTeamPermissions(rowLike, new Date(Date.now() + 3 * H)),
    ).toEqual(['deliveries.view', 'orders.view']);
    // Audit carries before/after windows; courier notified; stream resynced.
    expect(w.audits).toHaveLength(1);
    const details = w.audits[0].details as {
      before: { permissionWindows: unknown[] };
      after: {
        permissionWindows: unknown[];
        effectivePermissions: string[];
      };
    };
    expect(w.audits[0].action).toBe('delivery_company.courier_permissions_set');
    expect(details.before.permissionWindows).toEqual([]);
    expect(details.after.permissionWindows).toHaveLength(1);
    expect(details.after.effectivePermissions).toEqual(['orders.view']);
    expect(String(w.notifies[0][3])).toContain('تعطيل مؤقت');
    expect(w.closeUser.mock.calls).toEqual([
      [COURIER_USER, 'permissions-changed'],
    ]);
  });

  it('allow window grants temporarily; whole-member deny beats it', async () => {
    const w = world();
    const out = await w.setPerms(
      w.owner,
      ['orders.view'],
      [
        {
          code: 'deliveries.assign',
          effect: 'allow',
          endsAt: iso(Date.now() + H),
        },
        { code: null, effect: 'deny', endsAt: iso(Date.now() + H) },
      ],
    );
    expect(out.effectiveStatus).toBe('inactive');
    expect(out.effectivePermissions).toEqual([]);
    const later = new Date(Date.now() + 2 * H);
    expect(
      effectiveTeamPermissions(
        {
          status: 'active',
          permissions: out.permissions,
          permissionWindows: out.permissionWindows,
        },
        later,
      ),
    ).toEqual(['orders.view']);
  });

  it('undefined windows preserve an existing deny; explicit [] clears it', async () => {
    const existing = [
      {
        id: 'w-old',
        code: 'orders.view',
        effect: 'deny',
        startsAt: iso(Date.now() - H),
        endsAt: iso(Date.now() + H),
        createdBy: OWNER,
        createdAt: iso(Date.now() - H),
      },
    ];
    const w = world({ existingWindows: existing });
    // Company-card PATCH shape: permissions only.
    const kept = await w.setPerms(w.owner, ['orders.view']);
    expect(kept.permissionWindows).toHaveLength(1);
    expect(kept.effectivePermissions).toEqual([]);
    const cleared = await w.setPerms(w.owner, ['orders.view'], []);
    expect(cleared.permissionWindows).toEqual([]);
    expect(cleared.effectivePermissions).toEqual(['orders.view']);
    expect(String(w.notifies[1][3])).toContain('اتشالت أي مدد مؤقتة');
  });

  it('invalid windows are 400 and mutate nothing', async () => {
    const w = world();
    await expect(
      w.setPerms(
        w.owner,
        ['orders.view'],
        [
          {
            code: 'admin.config',
            effect: 'allow',
            endsAt: iso(Date.now() + H),
          },
        ],
      ),
    ).rejects.toThrow();
    await expect(
      w.setPerms(
        w.owner,
        ['orders.view'],
        [{ code: 'orders.view', effect: 'deny' }],
      ),
    ).rejects.toThrow();
    await expect(
      w.setPerms(
        w.owner,
        ['orders.view'],
        [
          { code: 'orders.view', effect: 'allow', endsAt: iso(Date.now() + H) },
          { code: 'orders.view', effect: 'deny', endsAt: iso(Date.now() + H) },
        ],
      ),
    ).rejects.toThrow();
    expect(w.teamRow.permissions).toEqual(['orders.view']);
    expect(w.teamRow.permissionWindows).toEqual([]);
    expect(w.audits).toEqual([]);
  });
});

describe('company-courier step-up + activity-owner only', () => {
  it('stale or sid-less owner session cannot set permissions/windows', async () => {
    const stale = world({ fresh: false });
    await expect(
      stale.setPerms(
        stale.owner,
        ['orders.view'],
        [{ code: null, effect: 'deny', endsAt: iso(Date.now() + H) }],
      ),
    ).rejects.toThrow('STEP_UP_REQUIRED');
    expect(stale.teamRow.permissionWindows).toEqual([]);
    expect(stale.audits).toEqual([]);

    const noSid = world();
    await expect(
      noSid.setPerms({ id: OWNER, role: 'vendor' }, ['orders.view']),
    ).rejects.toThrow('STEP_UP_REQUIRED');
    expect(noSid.audits).toEqual([]);
  });

  it('employee / platform admin (not the activity owner) is refused even fresh', async () => {
    const w = world();
    await expect(
      w.setPerms({ id: COURIER_USER, role: 'courier', sid: SID }, [
        'orders.view',
      ]),
    ).rejects.toThrow();
    await expect(
      w.setPerms(
        { id: '99999999-9999-4999-8999-999999999999', role: 'admin', sid: SID },
        ['orders.view'],
      ),
    ).rejects.toThrow();
    await expect(
      w.remove({ id: COURIER_USER, role: 'courier', sid: SID }),
    ).rejects.toThrow();
    expect(w.audits).toEqual([]);
    expect(w.deleted).toEqual([]);
  });

  it('removal needs step-up; fresh removal audits what it revoked', async () => {
    const stale = world({ fresh: false });
    await expect(stale.remove(stale.owner)).rejects.toThrow('STEP_UP_REQUIRED');
    expect(stale.courier.companyId).toBe('co-1');
    expect(stale.deleted).toEqual([]);

    const existing = [
      {
        id: 'w-old',
        code: 'orders.view',
        effect: 'deny',
        startsAt: iso(Date.now() - H),
        endsAt: iso(Date.now() + H),
        createdBy: OWNER,
        createdAt: iso(Date.now() - H),
      },
    ];
    const w = world({ existingWindows: existing });
    const out = await w.remove(w.owner);
    expect(out.removed).toBe(true);
    expect(w.courier.companyId).toBeNull();
    // Atomic removal: team row + employee option toggles.
    expect(w.deleted).toHaveLength(2);
    expect(w.deleted[1]).toMatchObject({ scope: 'employee' });
    const audit = w.audits.find(
      (a) => a.action === 'delivery_company.courier_removed',
    );
    expect(audit).toBeTruthy();
    const details = audit!.details as {
      before: { permissions: string[]; permissionWindows: unknown[] };
      after: unknown;
    };
    expect(details.before.permissions).toEqual(['orders.view']);
    expect(details.before.permissionWindows).toHaveLength(1);
    expect(details.after).toBeNull();
    expect(w.closeUser.mock.calls).toEqual([
      [COURIER_USER, 'permissions-changed'],
    ]);
  });
});
