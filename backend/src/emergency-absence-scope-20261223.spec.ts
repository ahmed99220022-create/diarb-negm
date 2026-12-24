// P1 (2026-12-23): an emergency delegate scoped to ONE resource
// could POST emergency-absence on a resource outside his scope and
// got 201 + a created absence window. Root cause in
// assertEmergencyActor (commerce.module.ts): the scope guard denied
// only when BOTH bookings.reschedule AND resources.create were
// scoped away from the target (resources.create has no scope entry
// for a delegate, so it never denied), and the final fallback
// employeeMayActOnVendor checks the team grant activity-wide
// (teamMemberHasPerm, no resource scope). Fix: resource-scoped team
// grants first, then a bookings.reschedule scope-deny throws before
// the activity-wide fallback — mirroring assertRescheduleScope.
// Pure-logic precondition + source-order pin here (house pattern);
// HTTP behaviour is asserted in test/emergency-delegation.e2e-spec.ts
// ('never exceeds' — out-of-scope absence 403, no window created).
import { readFileSync } from 'fs';
import { join } from 'path';
import { buildEmergencyDelegation } from './emergency-delegation';
import { effectiveResourceScopes, effectiveTeamPermissions } from './rbac';
import { resourceScopeAllows } from './clinic-scheduling';

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-12-23T10:00:00.000Z');

describe('emergency-absence delegate scope (P1 2026-12-23)', () => {
  it('precondition: delegate holds bookings.reschedule scoped to DOC_A only', () => {
    const row = {
      status: 'active',
      permissions: [] as string[],
      permissionWindows: [],
      resourceScopes: {} as Record<string, string[]>,
      expiresAt: null,
      emergencyDelegation: buildEmergencyDelegation({
        id: 'd1',
        grantedBy: 'owner-1',
        resourceIds: [DOC_A],
        durationHours: 72,
        now,
      }),
    };
    // Activity-wide grant check (the old fallback) passes…
    expect(effectiveTeamPermissions(row, now)).toContain(
      'bookings.reschedule',
    );
    // …but the resource scope allows DOC_A and excludes DOC_B, and
    // resources.create carries no scope entry at all (why the old
    // both-codes-must-deny guard never fired for a delegate).
    const scopes = effectiveResourceScopes(row, now);
    expect(scopes['bookings.reschedule']).toEqual([DOC_A]);
    expect(scopes['resources.create']).toBeUndefined();
    expect(resourceScopeAllows(scopes, 'bookings.reschedule', DOC_A)).toBe(
      true,
    );
    expect(resourceScopeAllows(scopes, 'bookings.reschedule', DOC_B)).toBe(
      false,
    );
  });

  it('assertEmergencyActor denies scoped-out reschedule before the activity-wide fallback', () => {
    const commerce = readFileSync(
      join(__dirname, 'commerce/commerce.module.ts'),
      'utf8',
    );
    const start = commerce.indexOf('private async assertEmergencyActor(');
    expect(start).toBeGreaterThan(-1);
    const body = commerce.slice(
      start,
      commerce.indexOf('async setResourceEmergencyAbsence(', start),
    );
    const scopedGrant = body.indexOf('await this.teamMemberHasPermForResource');
    const scopeDeny = body.indexOf('await this.teamScopeDeniesResource');
    const fallback = body.indexOf('await this.employeeMayActOnVendor');
    expect(scopedGrant).toBeGreaterThan(-1);
    expect(scopeDeny).toBeGreaterThan(scopedGrant);
    expect(fallback).toBeGreaterThan(scopeDeny);
    // The deny is on bookings.reschedule alone — not gated on
    // resources.create also denying (the original hole).
    const denyBlock = body.slice(scopeDeny, fallback);
    expect(denyBlock).toContain("'bookings.reschedule'");
    expect(denyBlock).not.toContain("'resources.create'");
    expect(denyBlock).toContain('throw new ForbiddenException(whatAr)');
    // Both scoped codes still authorize in-scope team members.
    expect(body).toContain("'resources.create'");
  });
});
