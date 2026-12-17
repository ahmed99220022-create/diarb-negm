// R48 unit tests — account activation helpers (pure functions — no
// Nest, no DB). The endpoint/service behaviour itself is covered over
// HTTP by the jest e2e spec + test-e2e.py (owner activate + reset
// parity), because AdminService needs a dozen repositories.
import { userActivationStatus, ownerActivationFlags } from './activation';

describe('R48 activation status derivation', () => {
  it('pending iff NEITHER path completed', () => {
    expect(
      userActivationStatus({ emailVerified: false, phoneVerified: false }),
    ).toBe('pending');
    expect(userActivationStatus({})).toBe('pending');
    expect(
      userActivationStatus({ emailVerified: null, phoneVerified: null }),
    ).toBe('pending');
  });
  it('active when either path completed', () => {
    expect(
      userActivationStatus({ emailVerified: true, phoneVerified: false }),
    ).toBe('active');
    expect(
      userActivationStatus({ emailVerified: false, phoneVerified: true }),
    ).toBe('active');
    expect(
      userActivationStatus({ emailVerified: true, phoneVerified: true }),
    ).toBe('active');
  });
  it('status is independent of activation — a pending row is still pending', () => {
    // The live defect: the full profile showed «الحالة: active» while
    // «التفعيل: بانتظار التفعيل» — the derivation must not consult status.
    expect(
      userActivationStatus({ emailVerified: false, phoneVerified: false }),
    ).toBe('pending');
  });
});

describe('R48 owner activation flags', () => {
  it('email-only account gets emailVerified only', () => {
    expect(ownerActivationFlags({ email: 'a@b.c', phone: null })).toEqual({
      emailVerified: true,
      phoneVerified: false,
    });
  });
  it('phone-only account gets phoneVerified only (R41 behaviour kept)', () => {
    expect(ownerActivationFlags({ email: null, phone: '01000000001' })).toEqual(
      { emailVerified: false, phoneVerified: true },
    );
  });
  it('account with both contacts gets both flags', () => {
    expect(
      ownerActivationFlags({ email: 'a@b.c', phone: '01000000001' }),
    ).toEqual({ emailVerified: true, phoneVerified: true });
  });
  it('contact-less account gets no flag (nothing to verify against)', () => {
    expect(ownerActivationFlags({ email: null, phone: null })).toEqual({
      emailVerified: false,
      phoneVerified: false,
    });
    expect(ownerActivationFlags({})).toEqual({
      emailVerified: false,
      phoneVerified: false,
    });
  });
  it('empty-string contacts count as absent', () => {
    expect(ownerActivationFlags({ email: '', phone: '' })).toEqual({
      emailVerified: false,
      phoneVerified: false,
    });
  });
});
