/**
 * خيارات التاجر على موظفيه (أحمد 2026-12-15): مدد تفعيل/تعطيل
 * مؤقتة لكل صلاحية أو للعضوية كلها، فوق الوضع الدائم ولكل نشاط
 * لوحده — زائد حرّاس تعارض المصالح (تأكيد كاش الحجز، إلغاء الطلب/
 * الحجز الذاتي بلا اعتماد فوري، تسوية الاسترداد الذاتي).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
// Single timed-windows engine: rbac.ts (3ed0118 line). The parallel
// 89767c3 helper (team-permission-windows.ts) was removed at final
// merge — runtime never imported it; this spec now asserts the one
// engine, incl. the 481bea6 isManagerOf regression tests adapted to
// its window shape (startsAt required, server-stamped identity).
import {
  effectiveTeamPermissions,
  teamRowEffectiveActive,
  teamRowGrants,
  buildTeamPermissionWindows,
  isManagerOf,
} from './rbac';
import { User, Vendor, VendorTeamMember, Employee } from './entities';
import type { DataSource } from 'typeorm';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const H = 3600000;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const win = (
  code: string | null,
  effect: 'allow' | 'deny',
  endsMs: number,
  startsMs?: number,
) => ({
  id: `w-${code}-${effect}-${endsMs}`,
  code,
  effect,
  startsAt: at(startsMs === undefined ? -H : startsMs),
  endsAt: at(endsMs),
  createdBy: 'owner-1',
  createdAt: at(-H),
});

describe('team permission windows — effective permissions', () => {
  it('permanent only when no windows (legacy row unchanged)', () => {
    const row = {
      status: 'active',
      permissions: ['orders.view'],
      permissionWindows: [],
    };
    expect(effectiveTeamPermissions(row, NOW)).toEqual(['orders.view']);
    expect(teamRowEffectiveActive(row, NOW)).toBe(true);
    const legacy = { status: 'active', permissions: ['orders.view'] };
    expect(effectiveTeamPermissions(legacy, NOW)).toEqual(['orders.view']);
  });

  it('temporary allow adds a permission, expiry returns the permanent set', () => {
    const row = {
      status: 'active',
      permissions: ['orders.view'],
      permissionWindows: [win('payments.view', 'allow', H)],
    };
    expect(teamRowGrants(row, 'payments.view', NOW)).toBe(true);
    const later = new Date(NOW.getTime() + H + 1);
    expect(teamRowGrants(row, 'payments.view', later)).toBe(false);
    expect(teamRowGrants(row, 'orders.view', later)).toBe(true);
  });

  it('temporary deny removes a permanent permission until it ends', () => {
    const row = {
      status: 'active',
      permissions: ['orders.view', 'orders.confirm_payment'],
      permissionWindows: [win('orders.confirm_payment', 'deny', 24 * H)],
    };
    expect(teamRowGrants(row, 'orders.confirm_payment', NOW)).toBe(false);
    expect(teamRowGrants(row, 'orders.view', NOW)).toBe(true);
    const later = new Date(NOW.getTime() + 25 * H);
    expect(teamRowGrants(row, 'orders.confirm_payment', later)).toBe(true);
  });

  it('deny wins over allow on the same code; future window does not act yet', () => {
    const row = {
      status: 'active',
      permissions: [],
      permissionWindows: [
        win('payments.view', 'allow', H),
        win('payments.view', 'deny', H),
      ],
    };
    expect(teamRowGrants(row, 'payments.view', NOW)).toBe(false);
    const future = {
      status: 'active',
      permissions: [],
      permissionWindows: [win('payments.view', 'allow', 48 * H, 24 * H)],
    };
    expect(teamRowGrants(future, 'payments.view', NOW)).toBe(false);
    expect(
      teamRowGrants(future, 'payments.view', new Date(NOW.getTime() + 25 * H)),
    ).toBe(true);
  });

  it('whole-member deny suspends everything; whole allow wakes an inactive member', () => {
    const denied = {
      status: 'active',
      permissions: ['orders.view'],
      permissionWindows: [
        win(null, 'deny', H),
        win('payments.view', 'allow', H),
      ],
    };
    expect(teamRowEffectiveActive(denied, NOW)).toBe(false);
    expect(effectiveTeamPermissions(denied, NOW)).toEqual([]);
    const woken = {
      status: 'inactive',
      permissions: ['orders.view'],
      permissionWindows: [win(null, 'allow', H)],
    };
    expect(teamRowEffectiveActive(woken, NOW)).toBe(true);
    expect(effectiveTeamPermissions(woken, NOW)).toEqual(['orders.view']);
    expect(teamRowEffectiveActive(woken, new Date(NOW.getTime() + H + 1))).toBe(
      false,
    );
    const plainInactive = {
      status: 'inactive',
      permissions: ['orders.view'],
      permissionWindows: [],
    };
    expect(effectiveTeamPermissions(plainInactive, NOW)).toEqual([]);
  });

  it('per-activity isolation: a window on activity A grants nothing on activity B', () => {
    // Each activity is its own Vendor row + its own team row; the same
    // person at two activities of one vendor holds two independent rows.
    const rowA = {
      status: 'active',
      permissions: [],
      permissionWindows: [win('payments.view', 'allow', H)],
    };
    const rowB = {
      status: 'active',
      permissions: ['orders.view'],
      permissionWindows: [],
    };
    expect(teamRowGrants(rowA, 'payments.view', NOW)).toBe(true);
    expect(teamRowGrants(rowB, 'payments.view', NOW)).toBe(false);
  });

  it('own-activity codes become effective (Ahmed 2026-12-15); platform codes in a hand-edited row/window never do', () => {
    const row = {
      status: 'active',
      permissions: [
        'admin.reports',
        'subscriptions.manage',
        'vendors.manage',
        'refunds.execute',
        'coupons.manage',
        'ads.manage',
      ],
      permissionWindows: [win('admin.roles', 'allow', H)],
    };
    expect(effectiveTeamPermissions(row, NOW).sort()).toEqual([
      'ads.manage',
      'coupons.manage',
      'refunds.execute',
    ]);
    expect(teamRowGrants(row, 'admin.reports', NOW)).toBe(false);
    expect(teamRowGrants(row, 'subscriptions.manage', NOW)).toBe(false);
    expect(teamRowGrants(row, 'vendors.manage', NOW)).toBe(false);
  });
});

describe('team permission windows — validation (owner writes only)', () => {
  it('accepts allow/deny, per-code and whole-member, assigns ids', () => {
    const out = buildTeamPermissionWindows(
      [
        { code: 'payments.view', effect: 'allow', endsAt: at(H) },
        { code: null, effect: 'deny', endsAt: at(2 * H) },
      ],
      { createdBy: 'owner-1', now: NOW, newId: () => 'gen-id' },
    );
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe('gen-id');
    expect(out[1].code).toBeNull();
  });

  it('rejects platform codes, bad effect, missing/past-range ends, >1y; own-activity codes accepted', () => {
    const bad = (w: unknown) => () =>
      buildTeamPermissionWindows([w], {
        createdBy: 'owner-1',
        now: NOW,
        newId: () => 'gen-id',
      });
    expect(
      bad({ code: 'admin.roles', effect: 'allow', endsAt: at(H) }),
    ).toThrow();
    expect(
      bad({ code: 'subscriptions.manage', effect: 'allow', endsAt: at(H) }),
    ).toThrow();
    expect(
      bad({ code: 'vendors.manage', effect: 'allow', endsAt: at(H) }),
    ).toThrow();
    // Own-activity delegation (Ahmed 2026-12-15), scoped to his activity.
    const own = buildTeamPermissionWindows(
      [
        { code: 'refunds.execute', effect: 'allow', endsAt: at(H) },
        { code: 'coupons.manage', effect: 'allow', endsAt: at(H) },
        { code: 'ads.manage', effect: 'deny', endsAt: at(H) },
        { code: 'ads.delete', effect: 'allow', endsAt: at(H) },
      ],
      { createdBy: 'owner-1', now: NOW, newId: () => 'gen-id' },
    );
    expect(own.map((w) => w.code)).toEqual([
      'refunds.execute',
      'coupons.manage',
      'ads.manage',
      'ads.delete',
    ]);
    expect(
      bad({ code: 'orders.view', effect: 'maybe', endsAt: at(H) }),
    ).toThrow();
    expect(bad({ code: 'orders.view', effect: 'allow' })).toThrow();
    expect(
      bad({
        code: 'orders.view',
        effect: 'allow',
        startsAt: at(2 * H),
        endsAt: at(H),
      }),
    ).toThrow();
    expect(
      bad({ code: 'orders.view', effect: 'allow', endsAt: at(400 * 24 * H) }),
    ).toThrow();
    expect(() =>
      buildTeamPermissionWindows('x', {
        createdBy: 'owner-1',
        now: NOW,
        newId: () => 'gen-id',
      }),
    ).toThrow();
  });

  it('expired windows are dropped on write; empty list clears all', () => {
    const opts = { createdBy: 'owner-1', now: NOW, newId: () => 'gen-id' };
    expect(
      buildTeamPermissionWindows(
        [
          {
            code: 'orders.view',
            effect: 'allow',
            startsAt: at(-2 * H),
            endsAt: at(-H),
          },
        ],
        opts,
      ),
    ).toEqual([]);
    expect(buildTeamPermissionWindows([], opts)).toEqual([]);
    expect(buildTeamPermissionWindows(undefined, opts)).toEqual([]);
  });
});

describe('vendor employee options — wiring contracts', () => {
  const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');

  it('grant/update/remove stay activity-owner-only (employee cannot grant)', () => {
    const ops = src('ops/ops.module.ts');
    expect(ops).toContain('assertActivityOwnerOnly(teamVendor, user)');
    expect(ops).toContain('permissionWindows');
    const people = src('people/people.module.ts');
    expect(people).toContain('vendorGrantOwnerOnly');
    expect(people).toContain('permissionWindows');
  });

  it('every team-permission read goes through effective windows', () => {
    for (const p of [
      'rbac.ts',
      'commerce/commerce.module.ts',
      'catalog/catalog.module.ts',
      'ops/ops.module.ts',
      'people/people.module.ts',
      'finance/finance.module.ts',
      'company-notify.ts',
      'auth/auth.module.ts',
    ]) {
      // rbac.ts is the single home of the window semantics now
      // (teamRowGrants/effectiveTeamPermissions); callers use either.
      expect(src(p)).toMatch(/effectiveTeamPermissions|teamRowGrants/);
    }
    // No raw permanent-list membership check on a team row remains.
    for (const p of [
      'commerce/commerce.module.ts',
      'catalog/catalog.module.ts',
      'ops/ops.module.ts',
      'people/people.module.ts',
      'finance/finance.module.ts',
    ]) {
      expect(src(p)).not.toMatch(/(row|team|teamRow)\.permissions\.includes/);
    }
  });

  it('self-dealing guards: cash booking, self-cancel auto-approve, own refund', () => {
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain('مينفعش تأكد استلام كاش حجزك انت');
    expect(commerce).toContain(
      'autoApprove: !(\n                statusActorKind === \'team\' && o.userId === user.id\n              )',
    );
    expect(commerce).toContain('مينفعش تسوّي استردادك انت');
    // Own-receipt confirm was already blocked for orders and bookings.
    expect(commerce).toContain('مينفعش تأكد إيصال دفعك انت');
  });

  it('migration is chained before the RLS sweep and adds both columns', () => {
    const mig = readFileSync(
      join(__dirname, '..', 'migrations', 'vendor-team-permission-windows.sql'),
      'utf8',
    );
    expect(mig).toContain('vendor_team_members');
    expect(mig).toContain('vendor_team_invitations');
    expect(mig).toContain('IF NOT EXISTS');
    const runAll = readFileSync(
      join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runAll.indexOf('vendor-team-permission-windows.sql')).toBeLessThan(
      runAll.indexOf('rls-deny-all-tables.sql'),
    );
  });

  it('frontend team tab exposes timed enable/disable in Arabic', () => {
    const fe = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(fe).toContain('مدد مؤقتة');
    expect(fe).toContain('تفعيل مؤقت');
    expect(fe).toContain('تعطيل مؤقت');
    expect(fe).toContain('permissionWindows');
    expect(fe).toContain('tm-temp-perm');
  });
});

describe('isManagerOf — hierarchy protection follows permission windows (481bea6)', () => {
  // Regression (2026-12-15 verify B): isManagerOf filtered team rows by
  // permanent status:'active', ignoring windows. A permanently inactive
  // member woken by a whole-member allow window is an effective employee,
  // yet his vendor owner was NOT recognised as his manager — so a
  // delegated admin.users / employees.manage grant could suspend/delete/
  // reset the owner. The rbac engine already resolves this via
  // teamRowEffectiveActive; these tests pin it. Fake honours where.
  const future = () => new Date(Date.now() + 3600000).toISOString();
  const past = () => new Date(Date.now() - 3600000).toISOString();
  const winNow = (code: string | null, effect: string, endsAt: string) => ({
    id: 'w1',
    code,
    effect,
    startsAt: past(),
    endsAt,
    createdBy: 'owner',
    createdAt: past(),
  });
  type TeamRow = {
    userId: string;
    vendorId: string;
    status: string;
    permissions: string[];
    permissionWindows: unknown[];
  };
  function fakeDs(teamRow: TeamRow): DataSource {
    const users: Record<string, unknown> = {
      emp: { id: 'emp', role: 'customer' },
      owner: { id: 'owner', role: 'vendor' },
    };
    return {
      getRepository: (entity: unknown) => {
        if (entity === User)
          return {
            findOne: ({ where }: { where: { id: string } }) =>
              Promise.resolve(users[where.id] ?? null),
          };
        if (entity === VendorTeamMember)
          return {
            find: ({
              where,
            }: {
              where?: { userId?: string; status?: string };
            }) =>
              Promise.resolve(
                [teamRow].filter(
                  (r) =>
                    (!where?.userId || r.userId === where.userId) &&
                    (!where?.status || r.status === where.status),
                ),
              ),
          };
        if (entity === Vendor)
          return {
            find: () => Promise.resolve([{ id: 'v1', ownerId: 'owner' }]),
          };
        if (entity === Employee)
          return { findOne: () => Promise.resolve(null) };
        throw new Error('unexpected entity');
      },
    } as unknown as DataSource;
  }
  const row = (status: string, windows: unknown[]) => ({
    userId: 'emp',
    vendorId: 'v1',
    status,
    permissions: ['orders.view'],
    permissionWindows: windows,
  });

  it('permanently active member: vendor owner is his manager', async () => {
    await expect(
      isManagerOf(fakeDs(row('active', [])), 'emp', 'owner'),
    ).resolves.toBe(true);
  });

  it('inactive member woken by whole-member allow window: owner IS his manager', async () => {
    const ds = fakeDs(row('inactive', [winNow(null, 'allow', future())]));
    await expect(isManagerOf(ds, 'emp', 'owner')).resolves.toBe(true);
  });

  it('expired allow window on inactive member: not a manager relation', async () => {
    const ds = fakeDs(row('inactive', [winNow(null, 'allow', past())]));
    await expect(isManagerOf(ds, 'emp', 'owner')).resolves.toBe(false);
  });

  it('active member under whole-member deny window: membership effectively off', async () => {
    const ds = fakeDs(row('active', [winNow(null, 'deny', future())]));
    await expect(isManagerOf(ds, 'emp', 'owner')).resolves.toBe(false);
  });

  it('per-code deny window does not end membership: owner still manager', async () => {
    const ds = fakeDs(row('active', [winNow('orders.view', 'deny', future())]));
    await expect(isManagerOf(ds, 'emp', 'owner')).resolves.toBe(true);
  });
});
