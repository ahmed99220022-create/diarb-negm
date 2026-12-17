// R64 (D0) — unit spec for the shared protected-identities guard.
// Pure helper, no DB boot (house rule for unit specs).
import {
  isProtectedUser,
  isNamedProtectedIdentity,
  PROTECTED_ACCOUNT_MESSAGE,
} from './common';

describe('isProtectedUser (R64 D0)', () => {
  const ordinary = {
    id: 'u-1',
    role: 'customer',
    phone: '01012345679',
    email: 'someone@example.com',
  };

  it('returns false for an ordinary user', () => {
    expect(isProtectedUser(ordinary, 'owner-id')).toBe(false);
    expect(isProtectedUser(ordinary)).toBe(false);
  });

  it('returns false for null / undefined', () => {
    expect(isProtectedUser(null, 'owner-id')).toBe(false);
    expect(isProtectedUser(undefined, 'owner-id')).toBe(false);
  });

  it('protects the owner account (role admin)', () => {
    expect(
      isProtectedUser({ ...ordinary, role: 'admin' }, 'someone-else'),
    ).toBe(true);
  });

  it('protects self-delete (target id === actor id)', () => {
    expect(isProtectedUser({ ...ordinary, id: 'owner-id' }, 'owner-id')).toBe(
      true,
    );
    expect(isProtectedUser({ ...ordinary, id: 'owner-id' }, 'other-id')).toBe(
      false,
    );
  });

  it("protects Ahmed's own courier account 01000000004", () => {
    expect(
      isProtectedUser({ ...ordinary, phone: '01000000004' }, 'owner-id'),
    ).toBe(true);
    // Spaces/dashes are normalised before the comparison.
    expect(
      isProtectedUser({ ...ordinary, phone: '0100 000 0004' }, 'owner-id'),
    ).toBe(true);
  });

  it("protects Ahmed's aaa@aaa.com account", () => {
    expect(
      isProtectedUser({ ...ordinary, email: 'aaa@aaa.com' }, 'owner-id'),
    ).toBe(true);
    expect(
      isProtectedUser({ ...ordinary, email: 'AAA@AAA.COM' }, 'owner-id'),
    ).toBe(true);
  });

  // R64-followup W1: 01000000007 never existed as a live account —
  // the number is NOT protected and an account on it CAN be deleted.
  it('does NOT protect 01000000007 (never a live account — R64-followup W1)', () => {
    expect(
      isProtectedUser({ ...ordinary, phone: '01000000007' }, 'owner-id'),
    ).toBe(false);
  });

  it('exposes the Arabic protected message', () => {
    expect(PROTECTED_ACCOUNT_MESSAGE).toBe('الحساب ده محمي وماينفعش يتمسح');
  });
});

describe('isNamedProtectedIdentity (R64-followup W1 — vendor-delete guard)', () => {
  it('matches only the named identities: courier phone 01000000004 / email aaa@aaa.com', () => {
    expect(
      isNamedProtectedIdentity({ phone: '01000000004', email: null }),
    ).toBe(true);
    expect(
      isNamedProtectedIdentity({ phone: '0100 000 0004', email: null }),
    ).toBe(true);
    expect(
      isNamedProtectedIdentity({ phone: null, email: 'aaa@aaa.com' }),
    ).toBe(true);
    expect(
      isNamedProtectedIdentity({ phone: null, email: 'AAA@AAA.COM' }),
    ).toBe(true);
  });

  it('does NOT match admin role, self, or any other phone/email', () => {
    // Role/self are deliberately NOT part of this helper: blocking them
    // would re-break R11 (admin-owned scratch vendors).
    expect(
      isNamedProtectedIdentity({ phone: '01000000000', email: null }),
    ).toBe(false);
    expect(
      isNamedProtectedIdentity({ phone: '01000000007', email: null }),
    ).toBe(false);
    expect(
      isNamedProtectedIdentity({
        phone: '01012345679',
        email: 'someone@example.com',
      }),
    ).toBe(false);
    expect(isNamedProtectedIdentity(null)).toBe(false);
    expect(isNamedProtectedIdentity(undefined)).toBe(false);
  });
});
