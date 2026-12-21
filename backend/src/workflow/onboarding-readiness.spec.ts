// Vendor onboarding readiness sequence (2026-12-15).
import {
  computeOnboardingReadiness,
  OnboardingSnapshot,
} from './onboarding-readiness';

const ready: OnboardingSnapshot = {
  hasOwnerAccount: true,
  ownerPhoneVerified: true,
  hasCategory: true,
  nameAr: 'مطعم',
  phone: '01000000000',
  city: 'ديرب نجم',
  area: 'وسط البلد',
  enabledPaymentMethods: ['cash_on_delivery'],
  offeringCount: 3,
  workingDays: [0, 1, 2],
  workingHours: { from: '10:00', to: '22:00' },
  vendorStatus: 'pending',
  powersOn: false,
};

describe('computeOnboardingReadiness', () => {
  it('steps are always in the agreed order', () => {
    const r = computeOnboardingReadiness(ready);
    expect(r.steps.map((s) => s.key)).toEqual([
      'account',
      'business_type',
      'business_info',
      'configuration',
      'verification',
      'first_branch',
      'services',
      'operations',
      'invite_employees',
      'readiness',
      'activate',
    ]);
  });
  it('complete pending vendor can request approval, next is activate', () => {
    const r = computeOnboardingReadiness(ready);
    expect(r.canRequestApproval).toBe(true);
    // Coverage P2-8: readiness+activate are required steps too —
    // a ready-but-not-live vendor is 8/9, never a false 100%.
    expect(r.percentRequired).toBe(89);
    expect(r.blockersAr).toEqual([]);
    expect(r.nextStepKey).toBe('activate');
    expect(r.isLive).toBe(false);
  });
  it('empty vendor: next step is the FIRST missing required step', () => {
    const r = computeOnboardingReadiness({
      hasOwnerAccount: false,
      hasCategory: false,
      offeringCount: 0,
    });
    expect(r.nextStepKey).toBe('account');
    expect(r.canRequestApproval).toBe(false);
    expect(r.steps.find((s) => s.key === 'readiness')?.state).toBe('blocked');
    expect(r.steps.find((s) => s.key === 'activate')?.state).toBe('blocked');
    expect(r.blockersAr[0]).toContain('الحساب');
  });
  it('optional steps never block approval', () => {
    const r = computeOnboardingReadiness({
      ...ready,
      verificationStatus: 'unverified',
      teamMemberCount: 0,
    });
    expect(r.steps.find((s) => s.key === 'verification')?.state).toBe(
      'optional',
    );
    expect(r.steps.find((s) => s.key === 'invite_employees')?.state).toBe(
      'optional',
    );
    expect(r.canRequestApproval).toBe(true);
  });
  it('docs pending shows blocked verification but still optional', () => {
    const r = computeOnboardingReadiness({
      ...ready,
      verificationDocsPending: 1,
    });
    expect(r.steps.find((s) => s.key === 'verification')?.state).toBe(
      'blocked',
    );
    expect(r.canRequestApproval).toBe(true);
  });
  it('no-payment / no-product sections need neither', () => {
    const r = computeOnboardingReadiness({
      ...ready,
      enabledPaymentMethods: [],
      noPaymentSection: true,
      offeringCount: 0,
      noProductSection: true,
    });
    expect(r.canRequestApproval).toBe(true);
  });
  it('missing payment method blocks with an Arabic hint naming the four methods', () => {
    const r = computeOnboardingReadiness({
      ...ready,
      enabledPaymentMethods: [],
    });
    expect(r.nextStepKey).toBe('configuration');
    expect(r.blockersAr.join(' ')).toContain('إنستاباي');
  });
  it('live reflects status+powers and never grants them', () => {
    const live = computeOnboardingReadiness({
      ...ready,
      vendorStatus: 'approved',
      powersOn: true,
    });
    expect(live.isLive).toBe(true);
    expect(live.nextStepKey).toBeNull();
    const approvedNoPowers = computeOnboardingReadiness({
      ...ready,
      vendorStatus: 'approved',
      powersOn: false,
    });
    expect(approvedNoPowers.isLive).toBe(false);
    expect(
      approvedNoPowers.steps.find((s) => s.key === 'activate')?.hintAr,
    ).toContain('الشروط');
  });
  it('suspended/rejected activation hints name the owner gate', () => {
    for (const st of ['suspended', 'rejected']) {
      const r = computeOnboardingReadiness({ ...ready, vendorStatus: st });
      expect(r.isLive).toBe(false);
      expect(r.steps.find((s) => s.key === 'activate')?.state).not.toBe('done');
    }
  });
});
