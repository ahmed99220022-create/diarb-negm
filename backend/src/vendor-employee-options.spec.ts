/**
 * خيارات التاجر على موظفيه (أحمد 2026-12-15): مدد تفعيل/تعطيل
 * مؤقتة لكل صلاحية أو للعضوية كلها، فوق الوضع الدائم ولكل نشاط
 * لوحده — زائد حرّاس تعارض المصالح (تأكيد كاش الحجز، إلغاء الطلب/
 * الحجز الذاتي بلا اعتماد فوري، تسوية الاسترداد الذاتي).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  effectiveTeamPermissions, teamEffectiveStatus, teamRowHasPerm,
  validateTeamPermissionWindows,
} from './team-permission-windows';
import { TEAM_GRANTABLE_PERMISSIONS } from './rbac';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const H = 3600000;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const win = (code: string | null, effect: 'allow' | 'deny', endsMs: number, startsMs?: number) => ({
  id: `w-${code}-${effect}-${endsMs}`, code, effect,
  startsAt: startsMs === undefined ? null : at(startsMs), endsAt: at(endsMs),
});

describe('team permission windows — effective permissions', () => {
  it('permanent only when no windows (legacy row unchanged)', () => {
    const row = { status: 'active', permissions: ['orders.view'], permissionWindows: [] };
    expect(effectiveTeamPermissions(row, NOW, TEAM_GRANTABLE_PERMISSIONS)).toEqual(['orders.view']);
    expect(teamEffectiveStatus(row, NOW)).toBe('active');
    const legacy = { status: 'active', permissions: ['orders.view'] };
    expect(effectiveTeamPermissions(legacy, NOW)).toEqual(['orders.view']);
  });

  it('temporary allow adds a permission, expiry returns the permanent set', () => {
    const row = {
      status: 'active', permissions: ['orders.view'],
      permissionWindows: [win('payments.view', 'allow', H)],
    };
    expect(teamRowHasPerm(row, 'payments.view', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(true);
    const later = new Date(NOW.getTime() + H + 1);
    expect(teamRowHasPerm(row, 'payments.view', later, TEAM_GRANTABLE_PERMISSIONS)).toBe(false);
    expect(teamRowHasPerm(row, 'orders.view', later, TEAM_GRANTABLE_PERMISSIONS)).toBe(true);
  });

  it('temporary deny removes a permanent permission until it ends', () => {
    const row = {
      status: 'active', permissions: ['orders.view', 'orders.confirm_payment'],
      permissionWindows: [win('orders.confirm_payment', 'deny', 24 * H)],
    };
    expect(teamRowHasPerm(row, 'orders.confirm_payment', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(false);
    expect(teamRowHasPerm(row, 'orders.view', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(true);
    const later = new Date(NOW.getTime() + 25 * H);
    expect(teamRowHasPerm(row, 'orders.confirm_payment', later, TEAM_GRANTABLE_PERMISSIONS)).toBe(true);
  });

  it('deny wins over allow on the same code; future window does not act yet', () => {
    const row = {
      status: 'active', permissions: [],
      permissionWindows: [win('payments.view', 'allow', H), win('payments.view', 'deny', H)],
    };
    expect(teamRowHasPerm(row, 'payments.view', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(false);
    const future = {
      status: 'active', permissions: [],
      permissionWindows: [win('payments.view', 'allow', 48 * H, 24 * H)],
    };
    expect(teamRowHasPerm(future, 'payments.view', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(false);
    expect(teamRowHasPerm(future, 'payments.view', new Date(NOW.getTime() + 25 * H),
      TEAM_GRANTABLE_PERMISSIONS)).toBe(true);
  });

  it('whole-member deny suspends everything; whole allow wakes an inactive member', () => {
    const denied = {
      status: 'active', permissions: ['orders.view'],
      permissionWindows: [win(null, 'deny', H), win('payments.view', 'allow', H)],
    };
    expect(teamEffectiveStatus(denied, NOW)).toBe('inactive');
    expect(effectiveTeamPermissions(denied, NOW, TEAM_GRANTABLE_PERMISSIONS)).toEqual([]);
    const woken = {
      status: 'inactive', permissions: ['orders.view'],
      permissionWindows: [win(null, 'allow', H)],
    };
    expect(teamEffectiveStatus(woken, NOW)).toBe('active');
    expect(effectiveTeamPermissions(woken, NOW, TEAM_GRANTABLE_PERMISSIONS)).toEqual(['orders.view']);
    expect(teamEffectiveStatus(woken, new Date(NOW.getTime() + H + 1))).toBe('inactive');
    const plainInactive = { status: 'inactive', permissions: ['orders.view'], permissionWindows: [] };
    expect(effectiveTeamPermissions(plainInactive, NOW, TEAM_GRANTABLE_PERMISSIONS)).toEqual([]);
  });

  it('per-activity isolation: a window on activity A grants nothing on activity B', () => {
    // Each activity is its own Vendor row + its own team row; the same
    // person at two activities of one vendor holds two independent rows.
    const rowA = {
      status: 'active', permissions: [],
      permissionWindows: [win('payments.view', 'allow', H)],
    };
    const rowB = { status: 'active', permissions: ['orders.view'], permissionWindows: [] };
    expect(teamRowHasPerm(rowA, 'payments.view', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(true);
    expect(teamRowHasPerm(rowB, 'payments.view', NOW, TEAM_GRANTABLE_PERMISSIONS)).toBe(false);
  });

  it('non-grantable codes in a hand-edited row/window never become effective', () => {
    const row = {
      status: 'active', permissions: ['admin.reports', 'refunds.execute'],
      permissionWindows: [win('admin.roles', 'allow', H)],
    };
    expect(effectiveTeamPermissions(row, NOW, TEAM_GRANTABLE_PERMISSIONS)).toEqual([]);
  });
});

describe('team permission windows — validation (owner writes only)', () => {
  it('accepts allow/deny, per-code and whole-member, assigns ids', () => {
    const out = validateTeamPermissionWindows([
      { code: 'payments.view', effect: 'allow', endsAt: at(H) },
      { code: null, effect: 'deny', endsAt: at(2 * H) },
    ], TEAM_GRANTABLE_PERMISSIONS, NOW, () => 'gen-id');
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe('gen-id');
    expect(out[1].code).toBeNull();
  });

  it('rejects admin-only codes, bad effect, missing/past-range ends, >1y', () => {
    const bad = (w: unknown) => () => validateTeamPermissionWindows(
      [w], TEAM_GRANTABLE_PERMISSIONS, NOW);
    expect(bad({ code: 'admin.roles', effect: 'allow', endsAt: at(H) })).toThrow();
    expect(bad({ code: 'refunds.execute', effect: 'allow', endsAt: at(H) })).toThrow();
    expect(bad({ code: 'orders.view', effect: 'maybe', endsAt: at(H) })).toThrow();
    expect(bad({ code: 'orders.view', effect: 'allow' })).toThrow();
    expect(bad({ code: 'orders.view', effect: 'allow', startsAt: at(2 * H), endsAt: at(H) })).toThrow();
    expect(bad({ code: 'orders.view', effect: 'allow', endsAt: at(400 * 24 * H) })).toThrow();
    expect(() => validateTeamPermissionWindows('x', TEAM_GRANTABLE_PERMISSIONS, NOW)).toThrow();
  });

  it('expired windows are dropped on write; empty list clears all', () => {
    expect(validateTeamPermissionWindows(
      [{ code: 'orders.view', effect: 'allow', endsAt: at(-H) }],
      TEAM_GRANTABLE_PERMISSIONS, NOW)).toEqual([]);
    expect(validateTeamPermissionWindows([], TEAM_GRANTABLE_PERMISSIONS, NOW)).toEqual([]);
    expect(validateTeamPermissionWindows(undefined, TEAM_GRANTABLE_PERMISSIONS, NOW)).toEqual([]);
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
      'rbac.ts', 'commerce/commerce.module.ts', 'catalog/catalog.module.ts',
      'ops/ops.module.ts', 'people/people.module.ts', 'finance/finance.module.ts',
      'company-notify.ts', 'auth/auth.module.ts',
    ]) {
      // rbac.ts is the single home of the window semantics now
      // (teamRowGrants/effectiveTeamPermissions); callers use either.
      expect(src(p)).toMatch(/effectiveTeamPermissions|teamRowGrants/);
    }
    // No raw permanent-list membership check on a team row remains.
    for (const p of ['commerce/commerce.module.ts', 'catalog/catalog.module.ts',
      'ops/ops.module.ts', 'people/people.module.ts', 'finance/finance.module.ts']) {
      expect(src(p)).not.toMatch(/(row|team|teamRow)\.permissions\.includes/);
    }
  });

  it('self-dealing guards: cash booking, self-cancel auto-approve, own refund', () => {
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain('مينفعش تأكد استلام كاش حجزك انت');
    expect(commerce).toContain('autoApprove: !(statusActorKind === \'team\' && o.userId === user.id)');
    expect(commerce).toContain('مينفعش تسوّي استردادك انت');
    // Own-receipt confirm was already blocked for orders and bookings.
    expect(commerce).toContain('مينفعش تأكد إيصال دفعك انت');
  });

  it('migration is chained before the RLS sweep and adds both columns', () => {
    const mig = readFileSync(
      join(__dirname, '..', 'migrations', 'vendor-team-permission-windows.sql'), 'utf8');
    expect(mig).toContain('vendor_team_members');
    expect(mig).toContain('vendor_team_invitations');
    expect(mig).toContain('IF NOT EXISTS');
    const runAll = readFileSync(join(__dirname, '..', 'migrations', 'run-all.sh'), 'utf8');
    expect(runAll.indexOf('vendor-team-permission-windows.sql'))
      .toBeLessThan(runAll.indexOf('rls-deny-all-tables.sql'));
  });

  it('frontend team tab exposes timed enable/disable in Arabic', () => {
    const fe = readFileSync(join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
    expect(fe).toContain('مدد مؤقتة');
    expect(fe).toContain('تفعيل مؤقت');
    expect(fe).toContain('تعطيل مؤقت');
    expect(fe).toContain('permissionWindows');
    expect(fe).toContain('tm-temp-perm');
  });
});
