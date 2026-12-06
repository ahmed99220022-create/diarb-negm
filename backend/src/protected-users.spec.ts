// R64 (D0) — unit spec for the shared protected-identities guard.
// Pure helper, no DB boot (house rule for unit specs).
import { isProtectedUser, PROTECTED_ACCOUNT_MESSAGE } from './common';

describe('isProtectedUser (R64 D0)', () => {
  const ordinary = { id: 'u-1', role: 'customer', phone: '01012345679', email: 'someone@example.com' };

  it('returns false for an ordinary user', () => {
    expect(isProtectedUser(ordinary, 'owner-id')).toBe(false);
    expect(isProtectedUser(ordinary)).toBe(false);
  });

  it('returns false for null / undefined', () => {
    expect(isProtectedUser(null, 'owner-id')).toBe(false);
    expect(isProtectedUser(undefined, 'owner-id')).toBe(false);
  });

  it('protects the owner account (role admin)', () => {
    expect(isProtectedUser({ ...ordinary, role: 'admin' }, 'someone-else')).toBe(true);
  });

  it('protects self-delete (target id === actor id)', () => {
    expect(isProtectedUser({ ...ordinary, id: 'owner-id' }, 'owner-id')).toBe(true);
    expect(isProtectedUser({ ...ordinary, id: 'owner-id' }, 'other-id')).toBe(false);
  });

  it("protects Ahmed's own courier account 01000000004", () => {
    expect(isProtectedUser({ ...ordinary, phone: '01000000004' }, 'owner-id')).toBe(true);
    // Spaces/dashes are normalised before the comparison.
    expect(isProtectedUser({ ...ordinary, phone: '0100 000 0004' }, 'owner-id')).toBe(true);
  });

  it("protects Ahmed's aaa@aaa.com account", () => {
    expect(isProtectedUser({ ...ordinary, email: 'aaa@aaa.com' }, 'owner-id')).toBe(true);
    expect(isProtectedUser({ ...ordinary, email: 'AAA@AAA.COM' }, 'owner-id')).toBe(true);
  });

  it("protects Ahmed's 01000000007 account", () => {
    expect(isProtectedUser({ ...ordinary, phone: '01000000007' }, 'owner-id')).toBe(true);
  });

  it('exposes the Arabic protected message', () => {
    expect(PROTECTED_ACCOUNT_MESSAGE).toBe('هذا الحساب محمي ولا يمكن حذفه');
  });
});
