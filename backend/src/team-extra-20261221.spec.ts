// Team-extra adversarial fixes (2026-12-21): 4 P1 + 7 P2 from
// diarb-negm-adv-extra-team-2026-12-21.md. Pure-logic proof here;
// service wiring is pinned by source assertions (house pattern),
// HTTP behaviour by the existing e2e suites.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  effectiveTeamPermissions,
  effectiveResourceScopes,
  teamOptionEnabled,
  TEAM_GRANTABLE_PERMISSIONS,
} from './rbac';
import { buildEmergencyDelegation } from './emergency-delegation';
import {
  planPermissionsImport,
  parsePermissionImportDate,
} from './permissions-excel';
import { SENSITIVE_TEAM_PERMISSIONS } from './role-permissions';
import { teamInvitationAcceptExpired } from './people/people.module';

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-12-21T10:00:00.000Z');
const delegation = buildEmergencyDelegation({
  id: 'd1',
  grantedBy: 'owner-1',
  resourceIds: [DOC_A],
  durationHours: 72,
  now,
});
const baseRow = {
  status: 'active',
  permissions: [] as string[],
  permissionWindows: [],
  resourceScopes: {} as Record<string, string[]>,
  expiresAt: null,
};

describe('P1-1 emergency delegation is the grant, nothing planted', () => {
  it('active delegation grants vendor_team.manage + scheduling codes', () => {
    const eff = effectiveTeamPermissions(
      { ...baseRow, emergencyDelegation: delegation },
      now,
    );
    expect(eff).toEqual(
      expect.arrayContaining([
        'vendor_team.manage',
        'bookings.view',
        'bookings.reschedule',
        'bookings.cancel',
      ]),
    );
    expect(
      effectiveResourceScopes(
        { ...baseRow, emergencyDelegation: delegation },
        now,
      )['bookings.cancel'],
    ).toEqual([DOC_A]);
  });

  it('expiry/revoke ends it — even legacy planted codes in the row', () => {
    const planted = {
      ...baseRow,
      permissions: [
        'vendor_team.manage',
        'bookings.view',
        'bookings.reschedule',
        'bookings.cancel',
        'orders.view',
      ],
      resourceScopes: { 'bookings.cancel': [DOC_A] },
    };
    const after = new Date(now.getTime() + 73 * 3600000);
    expect(
      effectiveTeamPermissions(
        { ...planted, emergencyDelegation: delegation },
        after,
      ),
    ).toEqual(['orders.view']);
    expect(
      effectiveTeamPermissions(
        {
          ...planted,
          emergencyDelegation: {
            ...delegation,
            revokedAt: now.toISOString(),
            revokedBy: 'owner-1',
          },
        },
        now,
      ),
    ).toEqual(['orders.view']);
  });

  it('standing grant/scope is never narrowed by a delegation', () => {
    const row = {
      ...baseRow,
      permissions: ['bookings.cancel'],
      resourceScopes: { 'bookings.cancel': [DOC_B] },
      emergencyDelegation: delegation,
    };
    expect(effectiveResourceScopes(row, now)['bookings.cancel']).toEqual(
      expect.arrayContaining([DOC_A, DOC_B]),
    );
    const star = {
      ...baseRow,
      permissions: ['bookings.cancel'],
      resourceScopes: {},
      emergencyDelegation: delegation,
    };
    expect(effectiveResourceScopes(star, now)['bookings.cancel']).toEqual([
      '*',
    ]);
  });

  it('grant path plants nothing and requires an active member (source pin)', () => {
    const ops = readFileSync(join(__dirname, 'ops/ops.module.ts'), 'utf8');
    expect(ops).not.toContain("perms.add('vendor_team.manage')");
    expect(ops).toContain('تفويض الطوارئ لعضو فريق نشط بس');
    expect(ops).toContain('freshDelegation.grantedBy !== teamVendor.ownerId');
  });
});

describe('P1-2/P1-4 option toggles + vendor_team.manage surface', () => {
  const dsWith = (rows: unknown[]) =>
    ({
      getRepository: () => ({ find: () => Promise.resolve(rows) }),
    }) as never;
  const tg = (scope: string, scopeId: string, optionKey: string) => ({
    optionKey,
    scope,
    scopeId,
    vendorId: 'v1',
    userId: 'u1',
    enabled: true,
    revertTo: null,
    expiresAt: null,
  });

  it('vendor-scope enable never grants a sensitive code; employee-scope does', async () => {
    await expect(
      teamOptionEnabled(
        dsWith([tg('vendor', 'v1', 'refunds.execute')]),
        'v1',
        'u1',
        'refunds.execute',
        false,
        now,
      ),
    ).resolves.toBe(false);
    await expect(
      teamOptionEnabled(
        dsWith([tg('employee', 'v1:u1', 'refunds.execute')]),
        'v1',
        'u1',
        'refunds.execute',
        false,
        now,
      ),
    ).resolves.toBe(true);
    // Non-sensitive whole-team enable still works.
    await expect(
      teamOptionEnabled(
        dsWith([tg('vendor', 'v1', 'products.create')]),
        'v1',
        'u1',
        'products.create',
        false,
        now,
      ),
    ).resolves.toBe(true);
  });

  it('removal/acceptance delete employee toggles; vendor sensitive write refused (pins)', () => {
    const ops = readFileSync(join(__dirname, 'ops/ops.module.ts'), 'utf8');
    const people = readFileSync(
      join(__dirname, 'people/people.module.ts'),
      'utf8',
    );
    const store = readFileSync(
      join(__dirname, 'option-toggle-store.ts'),
      'utf8',
    );
    expect(ops).toContain('tx.delete(OptionToggle');
    expect(people).toContain('tx.delete(OptionToggle');
    expect(store).toContain('SENSITIVE_TEAM_PERMISSIONS.has(optionKey)');
    // vendor_team.manage alone opens neither vendorOrAdmin nor invitations.
    expect(ops).toContain('teamPerm?: string');
    expect(ops).toContain("'vendors.update_own'");
    expect(ops).toContain("'ads.create'");
    expect(people).not.toContain(
      "teamRowGrants(teamRow, 'vendor_team.manage')",
    );
  });
});

describe('P1-3 invitation TTL + owner transfer', () => {
  it('pending invitation expires for acceptance after 14 days', () => {
    const created = new Date(now.getTime() - 13 * 24 * 3600000);
    expect(
      teamInvitationAcceptExpired(
        { status: 'pending', createdAt: created },
        now.getTime(),
      ),
    ).toBe(false);
    expect(
      teamInvitationAcceptExpired(
        {
          status: 'pending',
          createdAt: new Date(now.getTime() - 15 * 24 * 3600000),
        },
        now.getTime(),
      ),
    ).toBe(true);
    expect(
      teamInvitationAcceptExpired(
        { status: 'accepted', createdAt: created },
        now.getTime(),
      ),
    ).toBe(false);
  });

  it('transfer freezes team/invites/toggles/scoped roles (pin)', () => {
    const catalog = readFileSync(
      join(__dirname, 'catalog/catalog.module.ts'),
      'utf8',
    );
    expect(catalog).toContain('vendor.owner_repointed_team_frozen');
    expect(catalog).toContain('tx.delete(OptionToggle, { vendorId: id })');
    const people = readFileSync(
      join(__dirname, 'people/people.module.ts'),
      'utf8',
    );
    expect(people).toContain('inv.invitedBy !== lockedVendor.ownerId');
    // P2-7 approved-only invites + acceptance.
    expect(people).toContain("vendor.status !== 'approved'");
    expect(people).toContain("lockedVendor.status !== 'approved'");
  });
});

describe('P2-3 permissions Excel preview == apply', () => {
  const member = {
    id: 'm1',
    userId: 'u1',
    name: 'موظف',
    permissions: ['orders.view'],
    permissionWindows: [] as unknown[],
  };
  const ctx = {
    vendorId: 'v1',
    members: [member],
    grantable: TEAM_GRANTABLE_PERMISSIONS,
    sensitive: SENSITIVE_TEAM_PERMISSIONS,
    resourceIds: new Set<string>(),
    now,
  };
  const grid = (rows: string[][]) => [
    ['رقم العضو', 'كود الصلاحية', 'الإجراء', 'بداية المنع', 'نهاية المنع'],
    ...rows,
  ];

  it('date-only deny dates are Cairo midnight, not UTC', () => {
    // Winter: Cairo = UTC+2.
    expect(
      new Date(parsePermissionImportDate('2026-12-20')).toISOString(),
    ).toBe('2026-12-19T22:00:00.000Z');
    expect(Number.isNaN(parsePermissionImportDate('2026-02-31'))).toBe(true);
  });

  it('preview rejects >366d deny, overlapping deny, and the 51st window', () => {
    expect(() =>
      planPermissionsImport(
        grid([['m1', 'orders.view', 'منع مؤقت', '2026-12-20', '2028-01-01']]),
        ctx,
      ),
    ).toThrow(/٣٦٦/);
    const overlapping = {
      ...ctx,
      members: [
        {
          ...member,
          permissionWindows: [
            {
              id: 'w1',
              code: 'orders.view',
              effect: 'deny',
              startsAt: '2026-12-19T00:00:00.000Z',
              endsAt: '2026-12-25T00:00:00.000Z',
              createdBy: 'owner-1',
              createdAt: '2026-12-18T00:00:00.000Z',
            },
          ],
        },
      ],
    };
    expect(() =>
      planPermissionsImport(
        grid([['m1', 'orders.view', 'منع مؤقت', '2026-12-20', '2026-12-22']]),
        overlapping,
      ),
    ).toThrow(/بتتقاطع/);
    const full = {
      ...ctx,
      members: [
        {
          ...member,
          permissionWindows: Array.from({ length: 50 }, (_, i) => ({
            id: `w${i}`,
            code: 'products.view',
            effect: 'deny',
            startsAt: '2027-01-01T00:00:00.000Z',
            endsAt: '2027-01-02T00:00:00.000Z',
            createdBy: 'owner-1',
            createdAt: '2026-12-18T00:00:00.000Z',
          })),
        },
      ],
    };
    expect(() =>
      planPermissionsImport(
        grid([['m1', 'orders.view', 'منع مؤقت', '2026-12-20', '2026-12-22']]),
        full,
      ),
    ).toThrow(/50/);
  });
});

describe('P2-1/P2-2/P2-4/P2-5/P2-6 wiring pins', () => {
  const ops = readFileSync(join(__dirname, 'ops/ops.module.ts'), 'utf8');
  const people = readFileSync(
    join(__dirname, 'people/people.module.ts'),
    'utf8',
  );
  it('courier reactivation/acceptance clears delegation (P2-1)', () => {
    expect(people).toContain('teamRow.emergencyDelegation = null');
    expect(people).toContain('existing.emergencyDelegation = null');
    expect(people).toContain("existing.role = 'courier'");
  });
  it('delegate + courier-removal races are locked (P2-2)', () => {
    expect(ops).toContain('lockedDelegate');
    expect(people).toContain('lockedCourier');
    expect(people).toContain('delivery_company.courier_removed');
  });
  it('new-account/temp-password issuance is platform-owner only; email clash 409 (P2-4)', () => {
    expect(ops).toContain('assertPlatformOwnerOnly(this.ds, user)');
    expect(ops).toContain('البريد ده مسجّل على حساب تاني');
  });
  it('manager must be active; cycle check under advisory lock (P2-5)', () => {
    expect(ops).toContain('employee-manager-hierarchy');
    expect(ops).toContain("m.accountStatus !== 'active'");
    const rbac = readFileSync(join(__dirname, 'rbac.ts'), 'utf8');
    expect(rbac).toContain("mgr.accountStatus === 'active'");
  });
  it('listEmployees loads only employee users; catalogue delegate-only (P2-6)', () => {
    expect(ops).toContain('where: list.map((e) => ({ id: e.userId }))');
    expect(ops).not.toContain('const users = await this.users.find();');
  });
  it('migration chained in run-all + verify + README', () => {
    for (const f of ['run-all.sh', 'verify-chain.sh', 'README.md']) {
      const chain = readFileSync(
        join(__dirname, '..', 'migrations', f),
        'utf8',
      );
      expect(chain).toContain('team-extra-20261221.sql');
      expect(chain).toContain('money-adv3-courier-cash-settled.sql');
    }
  });
});
