// Roles/permissions/delegation gap audit (2026-12-15, local only):
// dead-end delegations and deny-bypasses found against b10a941
// (owner-control 1263580 + zone) — fda2723 lacks 1263580 entirely.
//  - viewing.delete: route said viewing.manage, service said
//    viewing.delete, team could not be granted it at all.
//  - list-all viewing/service-requests/jobs-applications were
//    DB-admin only: an explicit custom-role grant did nothing.
//  - stale_orders.manage was grantable in the backend but absent
//    from the role-editor catalogue (owner could not tick it).
//  - bare teamRowGrants sites ignored timed option-toggle vetoes
//    (money reads + work notifications leaked past a disable).
import * as fs from 'fs';
import * as path from 'path';
import {
  KNOWN_OPTION_KEYS,
  TEAM_GRANTABLE_PERMISSIONS,
  TEAM_OWN_ACTIVITY_PERMISSIONS,
  effectiveTeamPermissionsWithToggles,
  isTeamSensitivePermission,
  teamPermissionOptionsForActivity,
  teamRowGrantsWithToggles,
  validateTeamPermissions,
} from './rbac';
import type { TeamRowLike } from './rbac';
import type { DataSource } from 'typeorm';
import {
  employeeTemplatePermissions,
  isGrantablePermission,
} from './role-permissions';

const read = (...p: string[]) =>
  fs.readFileSync(path.join(__dirname, ...p), 'utf8');
const V = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';

type ToggleRow = {
  optionKey: string;
  scope: string;
  scopeId: string;
  enabled: boolean;
  revertTo: boolean | null;
  expiresAt: Date | string | null;
};
type TeamRow = TeamRowLike & { vendorId: string; userId: string };
function fakeDs(toggleRows: ToggleRow[]): DataSource {
  return {
    getRepository: () => ({ find: () => Promise.resolve(toggleRows) }),
  } as unknown as DataSource;
}
const row = (permissions: string[], extra: Partial<TeamRow> = {}): TeamRow => ({
  vendorId: V,
  userId: U,
  status: 'active',
  permissions,
  permissionWindows: [],
  expiresAt: null,
  ...extra,
});

describe('viewing.delete own-activity delegation', () => {
  it('team-grantable, sensitive, explicit-only (no template)', () => {
    expect(TEAM_OWN_ACTIVITY_PERMISSIONS.has('viewing.delete')).toBe(true);
    expect(TEAM_GRANTABLE_PERMISSIONS.has('viewing.delete')).toBe(true);
    expect(validateTeamPermissions(['viewing.delete'])).toEqual([
      'viewing.delete',
    ]);
    expect(isTeamSensitivePermission('viewing.delete')).toBe(true);
    for (const role of [
      'manager',
      'supervisor',
      'sales',
      'receptionist',
      'cashier',
      'accountant',
      'staff',
    ]) {
      expect(employeeTemplatePermissions(role)).not.toContain('viewing.delete');
    }
    expect(isGrantablePermission('viewing.delete')).toBe(true);
  });
  it('catalogue offers it for hall/estate activities', () => {
    const codes = teamPermissionOptionsForActivity('real-estate').map(
      (o) => o.code,
    );
    expect(codes).toContain('viewing.delete');
    const opt = teamPermissionOptionsForActivity('real-estate').find(
      (o) => o.code === 'viewing.delete',
    );
    expect(opt?.moneySensitive).toBe(true);
  });
  it('route code == service code, scoped re-check', () => {
    const commerce = read('commerce', 'commerce.module.ts');
    expect(commerce).toContain("@RequirePermissions('viewing.delete')");
    // Whitespace-insensitive: prettier may wrap the argument list
    // (and add a trailing comma after 'viewing.delete').
    expect(commerce).toMatch(
      /assertOwnerOrGrantedForVendor\(\s*this\.ds,\s*user,\s*vr\?\.vendorId \?\? null,\s*\[\s*'viewing\.delete',?\s*\]\s*\)/,
    );
  });
});

describe('stale_orders.manage delegable + toggleable', () => {
  it('grantable, known toggle key, in the frontend editor', () => {
    expect(isGrantablePermission('stale_orders.manage')).toBe(true);
    expect(KNOWN_OPTION_KEYS.has('stale_orders.manage')).toBe(true);
    expect(KNOWN_OPTION_KEYS.has('stale_orders.cancel')).toBe(true);
    expect(KNOWN_OPTION_KEYS.has('viewing.delete')).toBe(true);
    const fe = read('..', '..', 'frontend', 'index.html');
    expect(fe).toContain("['stale_orders.manage',");
    expect(fe).toContain("'stale_orders.manage':1");
    expect(fe).toContain("['viewing.delete',");
  });
});

describe('list-all delegation wiring (no DB-admin-only dead end)', () => {
  it('viewing + service-requests + jobs applications', () => {
    const commerce = read('commerce', 'commerce.module.ts');
    expect(commerce).toContain("staffMayReadAll(eff, 'viewing.view')");
    const sr = read('service-requests', 'service-requests.module.ts');
    expect(sr).toContain("staffMayReadAll(eff, 'service_requests.view')");
    expect(sr).toContain('scopeVendorId ? { vendorId: scopeVendorId }');
    const jobs = read('jobs', 'jobs.module.ts');
    expect(jobs).toContain("staffMayReadAll(eff, 'jobs.create')");
    expect(jobs).toContain(
      "teamRowGrantsWithToggles(this.ds, row, 'jobs.create')",
    );
  });
});

describe('deny-wins: toggles honoured at team decision sites', () => {
  it('vendor disable vetoes a row grant; employee enable grants', async () => {
    const disable = [
      {
        optionKey: 'payments.view',
        scope: 'vendor',
        scopeId: V,
        enabled: false,
        revertTo: null,
        expiresAt: null,
      },
    ];
    await expect(
      teamRowGrantsWithToggles(
        fakeDs(disable),
        row(['payments.view']),
        'payments.view',
      ),
    ).resolves.toBe(false);
    const enable = [
      {
        optionKey: 'payments.view',
        scope: 'employee',
        scopeId: `${V}:${U}`,
        enabled: true,
        revertTo: null,
        expiresAt: null,
      },
    ];
    await expect(
      teamRowGrantsWithToggles(fakeDs(enable), row([]), 'payments.view'),
    ).resolves.toBe(true);
    // Global veto beats employee enable.
    await expect(
      teamRowGrantsWithToggles(
        fakeDs([
          ...enable,
          {
            optionKey: 'payments.view',
            scope: 'global',
            scopeId: '',
            enabled: false,
            revertTo: null,
            expiresAt: null,
          },
        ]),
        row([]),
        'payments.view',
      ),
    ).resolves.toBe(false);
  });
  it('deny window and expired grant still win over toggle enable', async () => {
    const enable = [
      {
        optionKey: 'orders.view',
        scope: 'vendor',
        scopeId: V,
        enabled: true,
        revertTo: null,
        expiresAt: null,
      },
    ];
    const denied = row(['orders.view'], {
      permissionWindows: [
        {
          id: 'w1',
          code: 'orders.view',
          effect: 'deny',
          startsAt: new Date(Date.now() - 60_000).toISOString(),
          endsAt: new Date(Date.now() + 60_000).toISOString(),
          createdBy: U,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    await expect(
      teamRowGrantsWithToggles(fakeDs(enable), denied, 'orders.view'),
    ).resolves.toBe(false);
    const expired = row(['orders.view'], {
      expiresAt: new Date(Date.now() - 60_000),
    });
    await expect(
      teamRowGrantsWithToggles(fakeDs(enable), expired, 'orders.view'),
    ).resolves.toBe(false);
  });
  it('effective list = row grants minus vetoes plus toggle enables', async () => {
    const rows = [
      {
        optionKey: 'orders.view',
        scope: 'user',
        scopeId: U,
        enabled: false,
        revertTo: null,
        expiresAt: null,
      },
      {
        optionKey: 'products.view',
        scope: 'vendor',
        scopeId: V,
        enabled: true,
        revertTo: null,
        expiresAt: null,
      },
    ];
    const eff = await effectiveTeamPermissionsWithToggles(
      fakeDs(rows),
      row(['orders.view', 'bookings.view']),
    );
    expect(eff).toContain('bookings.view');
    expect(eff).toContain('products.view');
    expect(eff).not.toContain('orders.view');
  });
  it('no bare teamRowGrants authorization/notification sites remain', () => {
    for (const p of [
      ['people', 'people.module.ts'],
      ['commerce', 'commerce.module.ts'],
      ['company-notify.ts'],
      ['finance', 'finance.module.ts'],
    ]) {
      const src = read(...p);
      // teamRowGrants( only as the teamOptionEnabled default arg.
      // Whitespace-insensitive: prettier may put the default arg on
      // its own line inside the teamOptionEnabled(...) call, so look
      // back to the start of the enclosing statement instead of
      // requiring both names on one line.
      const flat = src.replace(/\s+/g, '');
      const bare: string[] = [];
      for (const m of flat.matchAll(/teamRowGrants\(/g)) {
        const stmtStart = flat.lastIndexOf(';', m.index) + 1;
        const before = flat.slice(stmtStart, m.index);
        if (!before.includes('teamOptionEnabled(')) {
          bare.push(flat.slice(m.index, m.index + 60));
        }
      }
      expect(bare).toEqual([]);
    }
  });
});
