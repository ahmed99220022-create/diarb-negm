// Fix round 2 (D10) — login() must look a phone up in the same
// canonical form registration stores. Unit pins for
// canonicalLoginPhone() in common.ts.
import { canonicalLoginPhone, normalizeEgyptianPhone } from './common';

describe('canonicalLoginPhone (fix round 2, D10)', () => {
  it('leaves a canonical 01… number untouched', () => {
    expect(canonicalLoginPhone('01000000004')).toBe('01000000004');
  });

  it('strips spaces, dashes and parens like registration does', () => {
    expect(canonicalLoginPhone('0100 000 0004')).toBe('01000000004');
    expect(canonicalLoginPhone('0100-000-0004')).toBe('01000000004');
    expect(canonicalLoginPhone('(0100) 000-0004')).toBe('01000000004');
  });

  it('folds +20 / 20 prefixes to the stored 01… form', () => {
    expect(canonicalLoginPhone('+201000000004')).toBe('01000000004');
    expect(canonicalLoginPhone('201000000004')).toBe('01000000004');
  });

  it('agrees with normalizeEgyptianPhone on plain inputs', () => {
    expect(canonicalLoginPhone('0100 000 0004')).toBe(
      normalizeEgyptianPhone('0100 000 0004'),
    );
  });

  it('returns empty for non-string input', () => {
    expect(canonicalLoginPhone(undefined)).toBe('');
    expect(canonicalLoginPhone(null)).toBe('');
  });
});
