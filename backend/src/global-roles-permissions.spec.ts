// Global roles & permissions slice (ChatGPT plan, Ahmed approved
// 2026-12-15): principal-role presets, employee templates, timed
// enable/disable via the one option_toggles registry, self-dealing guard.
import {
  STAFF_ROLE_DEFS,
  EMPLOYEE_ROLE_TEMPLATES,
  PRINCIPAL_ROLES,
  employeeTemplatePermissions,
  isGrantablePermission,
  SENSITIVE_TEAM_PERMISSIONS,
  withoutSensitiveTeamPermissions,
} from './role-permissions';
import {
  TEAM_GRANTABLE_PERMISSIONS,
  effectivePermissions,
  assertNotSelfDealing,
  teamPermissionOptionsForActivity,
  validateTeamPermissions,
} from './rbac';
import {
  User,
  Employee,
  RoleEntity,
  Vendor,
  Courier,
  OptionToggle,
} from './entities';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';

const HOUR = 3600_000;

describe('principal roles & platform presets', () => {
  it('names exactly the 8 principal roles', () => {
    expect(PRINCIPAL_ROLES.map((r) => r.key)).toEqual([
      'platform_super_admin',
      'platform_operations_manager',
      'platform_finance_manager',
      'vendor_owner',
      'vendor_manager',
      'employee',
      'customer',
      'courier',
    ]);
  });
  it('operations and finance presets exist and are grantable-only', () => {
    for (const name of ['role-operations-manager', 'role-finance-manager']) {
      const def = STAFF_ROLE_DEFS.find((d) => d.name === name);
      expect(def).toBeTruthy();
      for (const code of def!.permissions) {
        expect(isGrantablePermission(code)).toBe(true);
        expect(code).not.toBe('*');
      }
    }
  });
  it('separation of duties: ops touches no money, finance approves nobody', () => {
    const ops = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-operations-manager',
    )!.permissions;
    const fin = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-finance-manager',
    )!.permissions;
    for (const money of [
      'admin.reports',
      'refunds.execute',
      'budget.manage',
      'expenses.manage',
      'wallet.view',
      'subscriptions.manage',
    ]) {
      expect(ops).not.toContain(money);
    }
    for (const approval of [
      'vendors.approve',
      'couriers.approve',
      'categories.manage',
      'employees.manage',
      'tickets.manage',
    ]) {
      expect(fin).not.toContain(approval);
    }
    // Neither preset can grant permissions or destroy records.
    for (const perms of [ops, fin]) {
      for (const banned of [
        'admin.users',
        'admin.roles',
        'admin.config',
        'admin.reset',
        'admin.backup',
        'vendor_team.manage',
      ]) {
        expect(perms).not.toContain(banned);
      }
      expect(perms.some((c) => c.endsWith('.delete'))).toBe(false);
    }
  });
});

describe('employee role templates', () => {
  it('covers sales/receptionist/supervisor/accountant/cashier/manager/staff', () => {
    expect(Object.keys(EMPLOYEE_ROLE_TEMPLATES).sort()).toEqual([
      'accountant',
      'cashier',
      'manager',
      'receptionist',
      'sales',
      'staff',
      'supervisor',
    ]);
  });
  it('every template code is team-grantable and none grants permissions', () => {
    for (const [role, t] of Object.entries(EMPLOYEE_ROLE_TEMPLATES)) {
      for (const code of t.permissions) {
        expect(TEAM_GRANTABLE_PERMISSIONS.has(code)).toBe(true);
      }
      expect(t.permissions).not.toContain('vendor_team.manage');
      expect(t.permissions).not.toContain('vendors.update_own');
      // Sensitive-off-by-default (OPEN POLICY): the DEFAULT template
      // grant the backend applies on an omitted permissions field
      // never carries a sensitive code, for any role.
      expect(employeeTemplatePermissions(role)).toEqual(
        withoutSensitiveTeamPermissions(t.permissions),
      );
      for (const code of employeeTemplatePermissions(role)!) {
        expect(SENSITIVE_TEAM_PERMISSIONS.has(code)).toBe(false);
      }
    }
    expect(employeeTemplatePermissions('courier')).toBeNull();
  });
  it('cashier confirms receipts, accountant only reads money', () => {
    // Raw templates = full role capability (explicit grant shape)…
    expect(EMPLOYEE_ROLE_TEMPLATES.cashier.permissions).toContain(
      'orders.confirm_payment',
    );
    expect(EMPLOYEE_ROLE_TEMPLATES.accountant.permissions).not.toContain(
      'orders.confirm_payment',
    );
    expect(EMPLOYEE_ROLE_TEMPLATES.accountant.permissions).toContain(
      'payments.view',
    );
    expect(EMPLOYEE_ROLE_TEMPLATES.receptionist.permissions).not.toContain(
      'payments.view',
    );
    // …but the default grant strips sensitive for both: a cashier /
    // accountant / manager invited without an explicit permissions
    // list starts with sensitive OFF (backend, not just UI presets).
    for (const role of ['cashier', 'accountant', 'manager', 'supervisor']) {
      const def = employeeTemplatePermissions(role)!;
      for (const code of [
        'payments.view',
        'orders.confirm_payment',
        'bookings.confirm_payment',
        'refunds.view',
        'refunds.cash_proof',
        'wallet.view',
        'subscriptions.view',
        'orders.cancel',
        'bookings.cancel',
        'products.delete',
        'resources.create',
      ]) {
        expect(def).not.toContain(code);
      }
      expect(def.length).toBeGreaterThan(0); // non-sensitive starter stays
    }
  });
  it('catalogue sensitive flag = canonical set; explicit grant still legal', () => {
    const opts = teamPermissionOptionsForActivity('no-such-section');
    for (const o of opts) {
      if (SENSITIVE_TEAM_PERMISSIONS.has(o.code)) {
        expect(o.moneySensitive).toBe(true);
      }
    }
    const byCode = Object.fromEntries(opts.map((o) => [o.code, o]));
    // Frontend-sensitive codes the backend once labelled safe:
    expect(byCode['products.delete'].moneySensitive).toBe(true);
    expect(byCode['resources.create'].moneySensitive).toBe(true);
    expect(byCode['refunds.view'].moneySensitive).toBe(true);
    // Keep-both: the owner's EXPLICIT sensitive grant is untouched.
    expect(
      validateTeamPermissions(['payments.view', 'orders.confirm_payment']),
    ).toEqual(['payments.view', 'orders.confirm_payment']);
  });
});

describe('effectivePermissions applies option-toggle vetoes (one registry)', () => {
  function mockDs(
    toggleRows: unknown[],
    userRow: Record<string, unknown>,
  ): DataSource {
    const repos: Record<string, unknown> = {
      [User.name]: { findOne: () => Promise.resolve(userRow) },
      [Employee.name]: { findOne: () => Promise.resolve(null) },
      [Vendor.name]: { count: () => Promise.resolve(0) },
      [Courier.name]: { count: () => Promise.resolve(0) },
      [RoleEntity.name]: {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
      },
      [OptionToggle.name]: { find: () => Promise.resolve(toggleRows) },
    };
    return {
      getRepository: (e: { name: string }) => repos[e.name],
    } as unknown as DataSource;
  }
  it('global disable removes a base code; expired disable does not', async () => {
    const user = {
      id: 'u1',
      status: 'active',
      role: 'customer',
      customRoleId: null,
      scopeVendorId: null,
    };
    const active = [
      {
        optionKey: 'orders.create',
        scope: 'global',
        scopeId: '',
        enabled: false,
        revertTo: null,
        expiresAt: null,
      },
    ];
    const eff = await effectivePermissions(mockDs(active, user), {
      id: 'u1',
    } as unknown as AuthedUser);
    expect(eff.permissions).not.toContain('orders.create');
    expect(eff.permissions).toContain('orders.view');
    const expired = [{ ...active[0], expiresAt: new Date(Date.now() - HOUR) }];
    const eff2 = await effectivePermissions(mockDs(expired, user), {
      id: 'u1',
    } as unknown as AuthedUser);
    expect(eff2.permissions).toContain('orders.create');
  });
  it('an enable never revives a suspended user or manufactures a code', async () => {
    const suspended = {
      id: 'u1',
      status: 'suspended',
      role: 'customer',
      customRoleId: null,
      scopeVendorId: null,
    };
    const grant = [
      {
        optionKey: 'orders.view',
        scope: 'user',
        scopeId: 'u1',
        enabled: true,
        revertTo: null,
        expiresAt: null,
      },
    ];
    const eff = await effectivePermissions(mockDs(grant, suspended), {
      id: 'u1',
    } as unknown as AuthedUser);
    expect(eff.permissions).toEqual([]);
    const customer = {
      id: 'u1',
      status: 'active',
      role: 'customer',
      customRoleId: null,
      scopeVendorId: null,
    };
    const eff2 = await effectivePermissions(
      mockDs(
        [
          {
            optionKey: 'admin.reset',
            scope: 'user',
            scopeId: 'u1',
            enabled: true,
            revertTo: null,
            expiresAt: null,
          },
        ],
        customer,
      ),
      { id: 'u1' } as unknown as AuthedUser,
    );
    expect(eff2.permissions).not.toContain('admin.reset');
  });
});

describe('assertNotSelfDealing (self-approval guard)', () => {
  const dsWithRole = (
    role: string,
    email = 'ahmed99220022@gmail.com',
  ): DataSource =>
    ({
      getRepository: () => ({
        findOne: () => Promise.resolve({ id: 'u1', role, email }),
      }),
    }) as unknown as DataSource;
  it('blocks a delegate deciding his own money, exempts the owner', async () => {
    await expect(
      assertNotSelfDealing(
        dsWithRole('customer'),
        { id: 'u1' } as unknown as AuthedUser,
        'u1',
      ),
    ).rejects.toThrow();
    await expect(
      assertNotSelfDealing(
        dsWithRole('admin'),
        { id: 'u1' } as unknown as AuthedUser,
        'u1',
      ),
    ).resolves.toBeUndefined();
    // أدمن تاني بيقرر في فلوسه = تعامل ذاتي مرفوض؛ الإعفاء
    // لمالك المنصة بهويته بس (2026-12-21).
    await expect(
      assertNotSelfDealing(
        dsWithRole('admin', 'other-admin@example.com'),
        { id: 'u1' } as unknown as AuthedUser,
        'u1',
      ),
    ).rejects.toThrow();
    await expect(
      assertNotSelfDealing(
        dsWithRole('customer'),
        { id: 'u1' } as unknown as AuthedUser,
        'u2',
      ),
    ).resolves.toBeUndefined();
  });
});
