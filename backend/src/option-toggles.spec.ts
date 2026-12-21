// Timed option toggles (Ahmed 2026-12-15) — enable / disable /
// enable-for-a-duration / disable-for-a-duration with auto-revert,
// hierarchy global > vendor > employee/user (veto), vendor options
// over his own employees scoped to his activity.
// Pure engine + guard behaviour on a fake DataSource + static pins
// for the routes/migration. Live behaviour: test/option-toggles.e2e-spec.ts.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  effectiveToggleValue,
  planToggleWrite,
  presentToggle,
  resolveOptionToggle,
  toggleScopeId,
  MAX_TOGGLE_DURATION_MINUTES,
  type OptionToggleRow,
} from './option-toggles';
import {
  PermissionsGuard,
  TEAM_GRANTABLE_PERMISSIONS,
  KNOWN_OPTION_KEYS,
} from './rbac';
import type { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import type { DataSource } from 'typeorm';

const NOW = new Date('2026-12-15T12:00:00Z');
const row = (p: Partial<OptionToggleRow>): OptionToggleRow => ({
  optionKey: 'orders.view',
  scope: 'global',
  scopeId: '',
  enabled: true,
  ...p,
});

describe('option toggles — duration + auto-revert (pure)', () => {
  it('permanent enable/disable resolve as stored', () => {
    expect(effectiveToggleValue(row({ enabled: true }), NOW)).toBe(true);
    expect(effectiveToggleValue(row({ enabled: false }), NOW)).toBe(false);
    expect(effectiveToggleValue(null, NOW)).toBeNull();
  });
  it('timed disable reverts to the previous value exactly at expiry', () => {
    const r = row({
      enabled: false,
      revertTo: true,
      expiresAt: new Date(NOW.getTime() + 60_000),
    });
    expect(effectiveToggleValue(r, NOW)).toBe(false);
    expect(effectiveToggleValue(r, new Date(NOW.getTime() + 59_999))).toBe(
      false,
    );
    expect(effectiveToggleValue(r, new Date(NOW.getTime() + 60_000))).toBe(
      true,
    );
    expect(presentToggle(r, new Date(NOW.getTime() + 60_000)).expired).toBe(
      true,
    );
  });
  it('timed enable with no previous value reverts to inherit (null)', () => {
    const r = row({
      enabled: true,
      revertTo: null,
      expiresAt: new Date(NOW.getTime() - 1),
    });
    expect(effectiveToggleValue(r, NOW)).toBeNull();
  });
  it('planToggleWrite captures previous effective as revertTo only when timed', () => {
    const timed = planToggleWrite(
      { enabled: false, durationMinutes: 90 },
      true,
      NOW,
    );
    expect(timed).toEqual({
      enabled: false,
      revertTo: true,
      expiresAt: new Date(NOW.getTime() + 90 * 60_000),
    });
    expect(planToggleWrite({ enabled: false }, true, NOW)).toEqual({
      enabled: false,
      revertTo: null,
      expiresAt: null,
    });
    const byExpiry = planToggleWrite(
      { enabled: true, expiresAt: '2026-12-16T12:00:00Z' },
      null,
      NOW,
    );
    expect(byExpiry.expiresAt?.toISOString()).toBe('2026-12-16T12:00:00.000Z');
    expect(byExpiry.revertTo).toBeNull();
  });
  it('planToggleWrite rejects bad shapes', () => {
    expect(() => planToggleWrite({ enabled: 'yes' }, null, NOW)).toThrow();
    expect(() =>
      planToggleWrite({ enabled: true, durationMinutes: 0 }, null, NOW),
    ).toThrow();
    expect(() =>
      planToggleWrite({ enabled: true, durationMinutes: 1.5 }, null, NOW),
    ).toThrow();
    expect(() =>
      planToggleWrite(
        { enabled: true, durationMinutes: MAX_TOGGLE_DURATION_MINUTES + 1 },
        null,
        NOW,
      ),
    ).toThrow();
    expect(() =>
      planToggleWrite(
        {
          enabled: true,
          durationMinutes: 5,
          expiresAt: '2026-12-16T12:00:00Z',
        },
        null,
        NOW,
      ),
    ).toThrow();
    expect(() =>
      planToggleWrite(
        { enabled: true, expiresAt: '2026-12-15T11:00:00Z' },
        null,
        NOW,
      ),
    ).toThrow();
    expect(() =>
      planToggleWrite({ enabled: true, expiresAt: 'junk' }, null, NOW),
    ).toThrow();
  });
  it('scope ids are canonical', () => {
    expect(toggleScopeId('global')).toBe('');
    expect(toggleScopeId('vendor', { vendorId: 'v1' })).toBe('v1');
    expect(toggleScopeId('user', { userId: 'u1' })).toBe('u1');
    expect(toggleScopeId('employee', { vendorId: 'v1', userId: 'u1' })).toBe(
      'v1:u1',
    );
  });
});

describe('option toggles — hierarchy global > vendor > employee/user (veto)', () => {
  const g = (enabled: boolean) =>
    row({ scope: 'global', scopeId: '', enabled });
  const v = (enabled: boolean) =>
    row({ scope: 'vendor', scopeId: 'v1', enabled });
  const e = (enabled: boolean) =>
    row({ scope: 'employee', scopeId: 'v1:u1', enabled });
  const u = (enabled: boolean) =>
    row({ scope: 'user', scopeId: 'u1', enabled });

  it('no rows -> caller default', () => {
    expect(resolveOptionToggle([], true, NOW)).toEqual({
      enabled: true,
      source: 'default',
      vetoed: false,
    });
    expect(resolveOptionToggle([], false, NOW).enabled).toBe(false);
  });
  it('global disable vetoes vendor + employee enable', () => {
    expect(
      resolveOptionToggle([g(false), v(true), e(true)], true, NOW),
    ).toEqual({ enabled: false, source: 'global', vetoed: true });
  });
  it('vendor disable vetoes employee enable (vendor > employee)', () => {
    expect(resolveOptionToggle([v(false), e(true)], false, NOW)).toEqual({
      enabled: false,
      source: 'vendor',
      vetoed: true,
    });
  });
  it('employee disable still applies under vendor enable-all', () => {
    expect(resolveOptionToggle([v(true), e(false)], false, NOW)).toEqual({
      enabled: false,
      source: 'employee',
      vetoed: true,
    });
  });
  it('user disable vetoes, reported after higher scopes', () => {
    expect(resolveOptionToggle([u(false)], true, NOW).source).toBe('user');
    expect(resolveOptionToggle([u(false), v(false)], true, NOW).source).toBe(
      'vendor',
    );
  });
  it('enable attribution is the most specific enabling scope', () => {
    expect(
      resolveOptionToggle([g(true), v(true), e(true)], false, NOW).source,
    ).toBe('employee');
    expect(resolveOptionToggle([g(true)], false, NOW)).toEqual({
      enabled: true,
      source: 'global',
      vetoed: false,
    });
  });
  it('expired timed global disable stops vetoing (auto-revert in hierarchy)', () => {
    const expired = row({
      scope: 'global',
      enabled: false,
      revertTo: null,
      expiresAt: new Date(NOW.getTime() - 1000),
    });
    expect(resolveOptionToggle([expired, e(true)], false, NOW)).toEqual({
      enabled: true,
      source: 'employee',
      vetoed: false,
    });
  });
});

// ---- guard behaviour on a fake DataSource ----
const VENDOR = '11111111-1111-4111-8111-111111111111';
function mockDs(opts: {
  role?: string;
  teamPerms?: string[] | null;
  toggles?: OptionToggleRow[];
}): DataSource {
  const userRow = {
    id: 'u1',
    status: 'active',
    role: opts.role ?? 'customer',
    // Platform Owner identity (admin + owner email) — a second
    // admin's '*' is still kill-switch vetoed (2026-12-21).
    email: opts.role === 'admin' ? 'ahmed99220022@gmail.com' : 'u1@example.com',
    customRoleId: null,
    scopeVendorId: null,
  };
  type RepoStub = {
    findOne?: () => Promise<unknown>;
    find?: (q?: ToggleQuery) => Promise<unknown>;
    count?: () => Promise<number>;
  };
  type ToggleClause = {
    scope?: string;
    scopeId?: string;
    optionKey?: { value?: string[] };
  };
  type ToggleQuery = { where?: ToggleClause | ToggleClause[] };
  const repos: Record<string, RepoStub> = {
    User: { findOne: () => Promise.resolve(userRow) },
    Employee: { findOne: () => Promise.resolve(null) },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve({ id: VENDOR, ownerId: 'owner1' }),
      find: () => Promise.resolve([]),
    },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(null),
    },
    VendorTeamMember: {
      findOne: () =>
        Promise.resolve(
          opts.teamPerms === null || opts.teamPerms === undefined
            ? null
            : {
                userId: 'u1',
                vendorId: VENDOR,
                status: 'active',
                permissions: opts.teamPerms,
              },
        ),
      find: () => Promise.resolve([]),
    },
    OptionToggle: {
      find: (q?: ToggleQuery) => {
        const clauses = Array.isArray(q?.where) ? q.where : [q?.where];
        return Promise.resolve(
          (opts.toggles ?? []).filter((t) =>
            clauses.some(
              (c) =>
                c &&
                c.scope === t.scope &&
                c.scopeId === t.scopeId &&
                (c.optionKey?.value ?? []).includes(t.optionKey),
            ),
          ),
        );
      },
    },
  };
  return {
    getRepository: (e: { name: string }) =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
    query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
  } as unknown as DataSource;
}
function runGuard(
  ds: DataSource,
  required: string[],
  params: Record<string, string> = { vendorId: VENDOR },
) {
  const reflector = {
    getAllAndOverride: () => required,
  } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: { id: 'u1', role: 'customer' },
        params,
        query: {},
        body: {},
      }),
    }),
  } as unknown as ExecutionContext;
  return new PermissionsGuard(reflector, ds).canActivate(ctx);
}
const tg = (p: Partial<OptionToggleRow>): OptionToggleRow => ({
  optionKey: 'products.update',
  scope: 'global',
  scopeId: '',
  enabled: true,
  ...p,
});

describe('option toggles — PermissionsGuard enforcement', () => {
  it('global disable vetoes a team grant', async () => {
    const ds = mockDs({
      teamPerms: ['products.update'],
      toggles: [tg({ enabled: false })],
    });
    await expect(runGuard(ds, ['products.update'])).rejects.toThrow(/معطّل/);
  });
  it('user disable vetoes a base permission', async () => {
    const ds = mockDs({
      toggles: [
        tg({
          optionKey: 'orders.create',
          scope: 'user',
          scopeId: 'u1',
          enabled: false,
        }),
      ],
    });
    await expect(runGuard(ds, ['orders.create'], {})).rejects.toThrow(/معطّل/);
  });
  it('platform owner (admin + owner email) is exempt from a global kill-switch', async () => {
    const ds = mockDs({ role: 'admin', toggles: [tg({ enabled: false })] });
    await expect(runGuard(ds, ['products.update'], {})).resolves.toBe(true);
  });
  it('vendor disable vetoes his employee team grant; employee enable cannot re-open', async () => {
    const ds = mockDs({
      teamPerms: ['products.update'],
      toggles: [
        tg({ scope: 'vendor', scopeId: VENDOR, enabled: false }),
        tg({ scope: 'employee', scopeId: `${VENDOR}:u1`, enabled: true }),
      ],
    });
    await expect(runGuard(ds, ['products.update'])).rejects.toThrow();
  });
  it('employee timed enable grants a team option the row lacks; expiry closes it', async () => {
    const live = mockDs({
      teamPerms: [],
      toggles: [
        tg({
          scope: 'employee',
          scopeId: `${VENDOR}:u1`,
          enabled: true,
          revertTo: null,
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      ],
    });
    await expect(runGuard(live, ['products.update'])).resolves.toBe(true);
    const expired = mockDs({
      teamPerms: [],
      toggles: [
        tg({
          scope: 'employee',
          scopeId: `${VENDOR}:u1`,
          enabled: true,
          revertTo: null,
          expiresAt: new Date(Date.now() - 1000),
        }),
      ],
    });
    await expect(runGuard(expired, ['products.update'])).rejects.toThrow();
  });
  it('vendor enable-all grants his team; employee disable carves one out', async () => {
    const all = mockDs({
      teamPerms: [],
      toggles: [tg({ scope: 'vendor', scopeId: VENDOR, enabled: true })],
    });
    await expect(runGuard(all, ['products.update'])).resolves.toBe(true);
    const carved = mockDs({
      teamPerms: [],
      toggles: [
        tg({ scope: 'vendor', scopeId: VENDOR, enabled: true }),
        tg({ scope: 'employee', scopeId: `${VENDOR}:u1`, enabled: false }),
      ],
    });
    await expect(runGuard(carved, ['products.update'])).rejects.toThrow();
  });
  it('global enable never manufactures a permission', async () => {
    const ds = mockDs({ teamPerms: [], toggles: [tg({ enabled: true })] });
    await expect(runGuard(ds, ['products.update'])).rejects.toThrow();
  });
  it('no toggles -> unchanged behaviour (team grant passes, missing perm 403)', async () => {
    await expect(
      runGuard(mockDs({ teamPerms: ['products.update'] }), ['products.update']),
    ).resolves.toBe(true);
    await expect(
      runGuard(mockDs({ teamPerms: [] }), ['products.update']),
    ).rejects.toThrow();
  });
});

describe('option toggles — key allowlists', () => {
  it('vendor/employee scope is team-grantable only; own-activity grantable, platform never (Ahmed 2026-12-15)', () => {
    expect(TEAM_GRANTABLE_PERMISSIONS.has('orders.view')).toBe(true);
    // Own-activity codes are team-grantable (scoped to his activity).
    for (const p of [
      'coupons.manage',
      'refunds.execute',
      'ads.manage',
      'ads.delete',
    ]) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(true);
    }
    // Platform codes stay withheld from vendor/employee scope.
    for (const p of [
      'admin.config',
      'admin.reports',
      'subscriptions.manage',
      'vendors.manage',
    ]) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(false);
    }
    expect(KNOWN_OPTION_KEYS.has('admin.config')).toBe(true);
    expect(KNOWN_OPTION_KEYS.has('*')).toBe(false);
  });
});

describe('option toggles — wiring pins', () => {
  const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
  it('owner + vendor routes exist with their guards', () => {
    const admin = read('admin', 'admin.module.ts');
    expect(admin).toContain("@Get('option-toggles')");
    expect(admin).toContain("@Put('option-toggles')");
    expect(admin).toContain("@Delete('option-toggles')");
    const ops = read('ops', 'ops.module.ts');
    expect(ops).toContain("@Controller('vendors/:vendorId/employee-options')");
    expect(ops).toContain('assertActivityOwnerOnly(vendor, user)');
  });
  it('migration creates the table with RLS in the same file, chained before the deny-all sweep', () => {
    const sql = read('..', 'migrations', 'option-toggles.sql');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.option_toggles/);
    expect(sql).toMatch(
      /ALTER TABLE public\.option_toggles ENABLE ROW LEVEL SECURITY/,
    );
    expect(sql).not.toMatch(/FORCE ROW LEVEL SECURITY/);
    const chain = read('..', 'migrations', 'run-all.sh');
    expect(chain.indexOf('option-toggles.sql')).toBeLessThan(
      chain.indexOf('rls-deny-all-tables.sql'),
    );
    expect(chain.indexOf('option-toggles.sql')).toBeGreaterThan(
      chain.indexOf('fix-d-session-revocation.sql'),
    );
  });
  it('entity is registered and session policy is untouched (cap UNSET, idle OFF)', () => {
    const entities = read('entities.ts');
    expect(entities).toContain("@Entity('option_toggles')");
    // Registered in ALL_ENTITIES — position-independent: later entities
    // (PointsLedgerEntry, AiProductImageVariant) were appended after it.
    const allEntities = entities.slice(
      entities.indexOf('export const ALL_ENTITIES'),
    );
    expect(allEntities).toMatch(/\bOptionToggle,/);
    const policy = read('auth', 'session-policy.ts');
    expect(policy).not.toContain('option_toggle');
  });
});
