// Emergency delegation (R6): pure gates — self/never-exceeds scope,
// 72h cap on delegation AND on recovery proposals, frontend delegate
// UI wiring, migration chain. Real HTTP proof is in
// test/emergency-delegation.e2e-spec.ts.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  buildEmergencyDelegation,
  emergencyDelegationState,
  normalizeEmergencyDelegation,
  delegatedSchedulingGrantError,
  EMERGENCY_DELEGATION_TTL_MS,
} from './emergency-delegation';
import {
  buildRecoveryState,
  isRecoveryProposalExpired,
  RECOVERY_PROPOSAL_TTL_MS,
} from './emergency-recovery';

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-12-17T10:00:00.000Z');

describe('emergency delegation record (72h)', () => {
  it('grants at most 72h; longer is refused, never honoured', () => {
    const d = buildEmergencyDelegation({
      id: 'd1',
      grantedBy: 'owner',
      resourceIds: [DOC_A],
      now,
    });
    expect(Date.parse(d.expiresAt) - Date.parse(d.grantedAt)).toBe(
      EMERGENCY_DELEGATION_TTL_MS,
    );
    expect(() =>
      buildEmergencyDelegation({
        id: 'd2',
        grantedBy: 'owner',
        resourceIds: [DOC_A],
        durationHours: 73,
        now,
      }),
    ).toThrow(/72/);
    expect(() =>
      buildEmergencyDelegation({
        id: 'd3',
        grantedBy: 'owner',
        resourceIds: ['*'],
        now,
      }),
    ).toThrow();
    expect(() =>
      buildEmergencyDelegation({
        id: 'd4',
        grantedBy: 'owner',
        resourceIds: [],
        now,
      }),
    ).toThrow();
  });

  it('state: active -> expired at exactly 72h; revoked wins; stored >72h capped', () => {
    const d = buildEmergencyDelegation({
      id: 'd1',
      grantedBy: 'owner',
      resourceIds: [DOC_A],
      now,
    });
    expect(emergencyDelegationState(d, now)).toBe('active');
    expect(
      emergencyDelegationState(
        d,
        new Date(now.getTime() + EMERGENCY_DELEGATION_TTL_MS - 1),
      ),
    ).toBe('active');
    expect(
      emergencyDelegationState(
        d,
        new Date(now.getTime() + EMERGENCY_DELEGATION_TTL_MS),
      ),
    ).toBe('expired');
    expect(
      emergencyDelegationState({ ...d, revokedAt: now.toISOString() }, now),
    ).toBe('revoked');
    const forged = {
      ...d,
      expiresAt: new Date(now.getTime() + 30 * 86400000).toISOString(),
    };
    expect(normalizeEmergencyDelegation(forged)!.expiresAt).toBe(d.expiresAt);
    expect(
      emergencyDelegationState(
        forged,
        new Date(now.getTime() + EMERGENCY_DELEGATION_TTL_MS),
      ),
    ).toBe('expired');
    expect(emergencyDelegationState(null, now)).toBe('none');
    expect(emergencyDelegationState({ junk: true }, now)).toBe('none');
  });
});

describe('delegated grant never exceeds the delegator', () => {
  const base = {
    actorPermissions: [
      'bookings.view',
      'bookings.reschedule',
      'vendor_team.manage',
    ],
    actorScopes: { 'bookings.view': [DOC_A], 'bookings.reschedule': [DOC_A] },
    delegationResourceIds: [DOC_A],
    existingTargetPermissions: [] as string[],
    existingTargetScopes: {},
  };
  it('inside scope passes', () => {
    expect(
      delegatedSchedulingGrantError({
        ...base,
        targetPermissions: ['bookings.view'],
        targetScopes: { 'bookings.view': [DOC_A] },
      }),
    ).toBeNull();
  });
  it('code the delegate does not hold is refused', () => {
    expect(
      delegatedSchedulingGrantError({
        ...base,
        targetPermissions: ['bookings.cancel'],
        targetScopes: { 'bookings.cancel': [DOC_A] },
      }),
    ).toBeTruthy();
  });
  it('resource outside delegation / actor scope is refused', () => {
    expect(
      delegatedSchedulingGrantError({
        ...base,
        targetPermissions: ['bookings.view'],
        targetScopes: { 'bookings.view': [DOC_B] },
      }),
    ).toBeTruthy();
  });
  it('activity-wide (*) or absent scope is refused for a delegate', () => {
    expect(
      delegatedSchedulingGrantError({
        ...base,
        targetPermissions: ['bookings.view'],
        targetScopes: { 'bookings.view': ['*'] },
      }),
    ).toBeTruthy();
    expect(
      delegatedSchedulingGrantError({
        ...base,
        targetPermissions: ['bookings.view'],
        targetScopes: {},
      }),
    ).toBeTruthy();
  });
  it('money/admin and vendor_team.manage itself are never delegable', () => {
    for (const code of [
      'payments.view',
      'vendor_team.manage',
      'refunds.create',
    ]) {
      expect(
        delegatedSchedulingGrantError({
          ...base,
          targetPermissions: [code],
          targetScopes: {},
        }),
      ).toBeTruthy();
    }
  });
  it('owner-set non-scheduling grants pass through unchanged only', () => {
    const existing = {
      ...base,
      existingTargetPermissions: ['payments.view'],
      existingTargetScopes: { 'payments.view': [DOC_B] },
    };
    expect(
      delegatedSchedulingGrantError({
        ...existing,
        targetPermissions: ['payments.view', 'bookings.view'],
        targetScopes: { 'payments.view': [DOC_B], 'bookings.view': [DOC_A] },
      }),
    ).toBeNull();
    // Widening the money scope or wiping the code is refused.
    expect(
      delegatedSchedulingGrantError({
        ...existing,
        targetPermissions: ['payments.view', 'bookings.view'],
        targetScopes: { 'payments.view': ['*'], 'bookings.view': [DOC_A] },
      }),
    ).toBeTruthy();
    expect(
      delegatedSchedulingGrantError({
        ...existing,
        targetPermissions: ['bookings.view'],
        targetScopes: { 'payments.view': [DOC_B], 'bookings.view': [DOC_A] },
      }),
    ).toBeTruthy();
  });
});

describe('recovery proposal expiry (72h)', () => {
  it('buildRecoveryState stamps expiresAt = created + 72h', () => {
    const st = buildRecoveryState({
      windowId: 'w',
      vendorId: 'v',
      resourceId: DOC_A,
      resourceNameAr: 'د',
      originalDate: '2026-12-20',
      originalStartTime: '11:00',
      substitutes: [],
      earliest: null,
      extraSlots: [],
      refundAmount: 100,
      now,
    });
    expect(Date.parse(st.expiresAt!) - now.getTime()).toBe(
      RECOVERY_PROPOSAL_TTL_MS,
    );
    expect(isRecoveryProposalExpired(st, now)).toBe(false);
    expect(
      isRecoveryProposalExpired(
        st,
        new Date(now.getTime() + RECOVERY_PROPOSAL_TTL_MS),
      ),
    ).toBe(true);
    expect(
      isRecoveryProposalExpired(
        { ...st, expiresAt: null },
        new Date(now.getTime() + 999 * 86400000),
      ),
    ).toBe(false);
  });
});

describe('wiring: service gates, audit, UI, migration', () => {
  const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
  const ops = read('ops', 'ops.module.ts');
  const commerce = read('commerce', 'commerce.module.ts');
  const fe = readFileSync(
    join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf8',
  );

  it('delegate path: self-edit, role/status/windows/expiry/delegation edits refused', () => {
    expect(ops).toContain('التفويض الذاتي ممنوع');
    expect(ops).toContain('activeEmergencyDelegate');
    expect(ops).toContain('delegatedSchedulingGrantError');
    expect(ops).toContain(
      "emergencyDelegationState(fresh.emergencyDelegation) !== 'active'",
    );
  });
  it('audit: granted / revoked / applied / expired + proposal expired/rejected/choice', () => {
    for (const a of [
      'emergency_delegation.granted',
      'emergency_delegation.revoked',
      'emergency_delegation.applied',
      'emergency_delegation.expired',
    ]) {
      expect(ops).toContain(a);
    }
    for (const a of [
      'booking.emergency_proposal_expired',
      'booking.emergency_rejected',
      'booking.emergency_choice',
      'booking.emergency_waitlisted',
    ]) {
      expect(commerce).toContain(a);
    }
  });
  it('delegate UI: scope-only panel, owner grant/revoke controls', () => {
    expect(fe).toContain('dnDelegatePanelHTML');
    expect(fe).toContain('dnIsEmergencyDelegate');
    expect(fe).toContain('dnOwnerGrantDelegation');
    expect(fe).toContain('dnOwnerRevokeDelegation');
    expect(fe).toContain('تفويض إدارة جدولة الطوارئ');
  });
  it('migration chained in run-all + verify-chain, RLS re-asserted in-file', () => {
    const mig = read('..', 'migrations', 'emergency-delegation.sql');
    expect(mig).toContain(
      'ADD COLUMN IF NOT EXISTS "emergencyDelegation" jsonb',
    );
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    expect(read('..', 'migrations', 'run-all.sh')).toContain(
      'emergency-delegation.sql',
    );
    expect(read('..', 'migrations', 'verify-chain.sh')).toContain(
      'emergency-delegation.sql',
    );
  });
});
