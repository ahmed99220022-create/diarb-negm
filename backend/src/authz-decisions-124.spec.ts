// Authz decisions 1+2+4 (2026-12-22) — pure ceiling/implication
// rules behind the e2e matrix (authz-decisions-124.e2e-spec.ts).
import {
  TEAM_GRANTABLE_PERMISSIONS,
  delegatedTeamGrantError,
  effectiveTeamPermissions,
  permissionsSatisfy,
} from './rbac';
import {
  SENSITIVE_TEAM_PERMISSIONS,
  isGrantablePermission,
} from './role-permissions';

describe('authz decisions 124 — codes + implications', () => {
  it('new codes are team-grantable, sensitive, and role-grantable', () => {
    expect(TEAM_GRANTABLE_PERMISSIONS.has('vendor_team.view')).toBe(true);
    expect(TEAM_GRANTABLE_PERMISSIONS.has('vendor_team.grant')).toBe(true);
    expect(SENSITIVE_TEAM_PERMISSIONS.has('vendor_team.view')).toBe(true);
    expect(SENSITIVE_TEAM_PERMISSIONS.has('vendor_team.grant')).toBe(true);
    expect(isGrantablePermission('vendor_team.view')).toBe(true);
    expect(isGrantablePermission('vendor_team.grant')).toBe(true);
    expect(isGrantablePermission('employee_commissions.view_all')).toBe(true);
    // view_all is platform scope, never a team grant.
    expect(
      TEAM_GRANTABLE_PERMISSIONS.has('employee_commissions.view_all'),
    ).toBe(false);
  });

  it('manage implies view; view_all implies view; nothing implies grant', () => {
    expect(
      permissionsSatisfy(['vendor_team.manage'], ['vendor_team.view']),
    ).toBe(true);
    expect(
      permissionsSatisfy(['vendor_team.view'], ['vendor_team.manage']),
    ).toBe(false);
    expect(
      permissionsSatisfy(['vendor_team.manage'], ['vendor_team.grant']),
    ).toBe(false);
    expect(
      permissionsSatisfy(
        ['employee_commissions.view_all'],
        ['employee_commissions.view'],
      ),
    ).toBe(true);
    expect(
      permissionsSatisfy(
        ['employee_commissions.view'],
        ['employee_commissions.view_all'],
      ),
    ).toBe(false);
  });

  it('effective team permissions: manage carries implied view, deny kills it', () => {
    const row = {
      status: 'active',
      permissions: ['vendor_team.manage'],
      permissionWindows: [] as unknown[],
    };
    expect(effectiveTeamPermissions(row)).toContain('vendor_team.view');
    const denied = {
      ...row,
      permissionWindows: [
        {
          id: 'w1',
          code: 'vendor_team.view',
          effect: 'deny',
          startsAt: new Date(Date.now() - 3600000).toISOString(),
          endsAt: new Date(Date.now() + 3600000).toISOString(),
          createdBy: 'owner',
          createdAt: new Date().toISOString(),
        },
      ],
    };
    expect(effectiveTeamPermissions(denied)).not.toContain(
      'vendor_team.view',
    );
    expect(effectiveTeamPermissions(denied)).toContain('vendor_team.manage');
  });
});

describe('authz decision 4 — delegated grant ceiling', () => {
  const granter = [
    'vendor_team.manage',
    'vendor_team.grant',
    'vendor_team.view',
    'products.create',
    'orders.view',
  ];
  it('no change is always allowed (manager role/status edits)', () => {
    expect(delegatedTeamGrantError(['vendor_team.manage'], [])).toBeNull();
  });
  it('manager without grant code cannot change permissions', () => {
    expect(
      delegatedTeamGrantError(['vendor_team.manage', 'products.create'], [
        'products.create',
      ]),
    ).toBeTruthy();
  });
  it('granter inside his own codes passes', () => {
    expect(delegatedTeamGrantError(granter, ['products.create'])).toBeNull();
    expect(delegatedTeamGrantError(granter, ['orders.view'])).toBeNull();
  });
  it('above ceiling and team-authority propagation are refused', () => {
    expect(delegatedTeamGrantError(granter, ['payments.view'])).toBeTruthy();
    for (const code of [
      'vendor_team.manage',
      'vendor_team.view',
      'vendor_team.grant',
    ]) {
      expect(delegatedTeamGrantError(granter, [code])).toBeTruthy();
    }
  });
});
