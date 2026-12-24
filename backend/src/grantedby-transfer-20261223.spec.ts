// P1 (2026-12-23): grantedBy was checked only in the team path
// (ops activeEmergencyDelegate). After an ownership transfer, a
// delegate of the PREVIOUS owner kept bookings.view/reschedule/
// cancel on the delegation's named resources until the 72h ran
// out, because effectiveTeamPermissions/effectiveResourceScopes
// and every booking decision point ignored who granted it.
// Policy: the delegation dies with the transfer, everywhere.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  effectiveTeamPermissions,
  effectiveResourceScopes,
  teamRowGrants,
  teamRowGrantsWithToggles,
  effectiveTeamPermissionsWithToggles,
} from './rbac';
import {
  buildEmergencyDelegation,
  emergencyDelegationStateForOwner,
} from './emergency-delegation';

const DOC = '11111111-1111-4111-8111-111111111111';
const OLD_OWNER = 'owner-old';
const NEW_OWNER = 'owner-new';
const now = new Date(); // async helpers read the real clock
const delegation = buildEmergencyDelegation({
  id: 'd-transfer',
  grantedBy: OLD_OWNER,
  resourceIds: [DOC],
  durationHours: 72,
  now,
});
const row = {
  vendorId: 'v1',
  userId: 'delegate-1',
  status: 'active',
  permissions: [] as string[],
  permissionWindows: [] as unknown[],
  resourceScopes: {} as Record<string, string[]>,
  expiresAt: null,
  emergencyDelegation: delegation,
};
const SCHEDULING = ['bookings.view', 'bookings.reschedule', 'bookings.cancel'];

describe('grantedBy / ownership transfer (booking path)', () => {
  it('state: active for granting owner, dead for the new owner / no vendor', () => {
    expect(emergencyDelegationStateForOwner(delegation, now, OLD_OWNER)).toBe(
      'active',
    );
    expect(emergencyDelegationStateForOwner(delegation, now, NEW_OWNER)).toBe(
      'revoked',
    );
    expect(emergencyDelegationStateForOwner(delegation, now, null)).toBe(
      'revoked',
    );
    // No vendor context = legacy pure-helper behaviour, unchanged.
    expect(emergencyDelegationStateForOwner(delegation, now, undefined)).toBe(
      'active',
    );
  });

  it('same owner: scheduling codes + named scope still effective', () => {
    const eff = effectiveTeamPermissions(row, now, OLD_OWNER);
    for (const c of [...SCHEDULING, 'vendor_team.manage'])
      expect(eff).toContain(c);
    expect(
      effectiveResourceScopes(row, now, OLD_OWNER)['bookings.cancel'],
    ).toEqual([DOC]);
    for (const c of SCHEDULING)
      expect(teamRowGrants(row, c, now, OLD_OWNER)).toBe(true);
  });

  it('after transfer: no booking codes, no named-resource scope', () => {
    const eff = effectiveTeamPermissions(row, now, NEW_OWNER);
    for (const c of [...SCHEDULING, 'vendor_team.manage'])
      expect(eff).not.toContain(c);
    const scopes = effectiveResourceScopes(row, now, NEW_OWNER);
    for (const c of SCHEDULING) expect(scopes[c] ?? []).not.toContain(DOC);
    for (const c of SCHEDULING)
      expect(teamRowGrants(row, c, now, NEW_OWNER)).toBe(false);
  });

  it('legacy planted codes do not survive the transfer either', () => {
    const planted = {
      ...row,
      permissions: [...SCHEDULING, 'vendor_team.manage', 'orders.view'],
      resourceScopes: { 'bookings.cancel': [DOC] },
    };
    expect(effectiveTeamPermissions(planted, now, NEW_OWNER)).toEqual([
      'orders.view',
    ]);
  });

  it('non-delegation standing grants are untouched by the check', () => {
    const standing = {
      ...row,
      emergencyDelegation: null,
      permissions: ['bookings.view', 'orders.view'],
    };
    expect(effectiveTeamPermissions(standing, now, NEW_OWNER)).toEqual(
      expect.arrayContaining(['bookings.view', 'orders.view']),
    );
  });

  it('async toggle helpers resolve the CURRENT owner themselves', async () => {
    // ds fake: Vendor repo answers the new owner; OptionToggle
    // repo answers no toggles.
    const ds = {
      getRepository: (entity: { name?: string }) => ({
        findOne: () =>
          Promise.resolve(
            entity?.name === 'Vendor' ? { ownerId: NEW_OWNER } : null,
          ),
        find: () => Promise.resolve([]),
      }),
    } as never;
    for (const c of SCHEDULING)
      await expect(teamRowGrantsWithToggles(ds, row, c)).resolves.toBe(false);
    const eff = await effectiveTeamPermissionsWithToggles(ds, row);
    for (const c of [...SCHEDULING, 'vendor_team.manage'])
      expect(eff).not.toContain(c);

    const dsOld = {
      getRepository: (entity: { name?: string }) => ({
        findOne: () =>
          Promise.resolve(
            entity?.name === 'Vendor' ? { ownerId: OLD_OWNER } : null,
          ),
        find: () => Promise.resolve([]),
      }),
    } as never;
    await expect(
      teamRowGrantsWithToggles(dsOld, row, 'bookings.cancel'),
    ).resolves.toBe(true);
  });

  it('decision points pass the current owner (source pins)', () => {
    const commerce = readFileSync(
      join(__dirname, 'commerce/commerce.module.ts'),
      'utf8',
    );
    // teamMemberHasPerm / ForResource / scope-denies / readable ids
    expect(commerce).toContain('await delegationOwnerId(this.ds, row)');
    expect(commerce).toContain(
      'effectiveResourceScopes(row, undefined, vendor.ownerId)',
    );
    const rbac = readFileSync(join(__dirname, 'rbac.ts'), 'utf8');
    // PermissionsGuard team path + scope confinement + own-activity
    expect(rbac).toContain(
      'const ownerId = await delegationOwnerId(this.ds, row);',
    );
    expect(rbac).toContain('target?.ownerId ?? null');
    const ops = readFileSync(join(__dirname, 'ops/ops.module.ts'), 'utf8');
    // New owner re-grant clears the dead previous-owner record.
    expect(ops).toContain('emergencyDelegationStateForOwner(');
    // P1-B regression: vendorOrAdmin's teamPerm gate (listTeam read)
    // must judge the grant against the CURRENT owner, or a former
    // delegate keeps 200 (own row) after ownership transfer.
    expect(ops).toContain(
      'teamRowGrants(team, teamPerm, undefined, v.ownerId)',
    );
  });
});
