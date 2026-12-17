// مدة منح الصلاحيات (أولوية أحمد 2026-12-15): تفعيل/إيقاف أو
// تفعيل لمدة — دور مخصص، عضوية فريق نشاط، إيقاف حساب.
import {
  parseGrantExpiry,
  isGrantExpired,
  teamGrantActive,
  effectiveAccountStatus,
  grantExpiryLabelAr,
} from './grant-duration';

const NOW = Date.parse('2026-12-15T12:00:00Z');

describe('parseGrantExpiry', () => {
  it('فاضي = منح دائم (null) — سلوك الصفوف القديمة زي ما هو', () => {
    expect(parseGrantExpiry(undefined, NOW)).toBeNull();
    expect(parseGrantExpiry(null, NOW)).toBeNull();
    expect(parseGrantExpiry('', NOW)).toBeNull();
  });
  it('تاريخ مستقبلي يتحول Date', () => {
    expect(parseGrantExpiry('2026-12-22T12:00:00Z', NOW)?.toISOString()).toBe(
      '2026-12-22T12:00:00.000Z',
    );
  });
  it('الماضي والآن مرفوضان بعربي — المنح ما يتولدش منتهيًا بصمت', () => {
    expect(() => parseGrantExpiry('2026-12-15T11:59:59Z', NOW)).toThrow(
      /المستقبل/,
    );
    expect(() => parseGrantExpiry('2026-12-15T12:00:00Z', NOW)).toThrow(
      /المستقبل/,
    );
  });
  it('المدخل الغلط مرفوض بعربي لا صمت ولا 500', () => {
    expect(() => parseGrantExpiry('مش تاريخ', NOW)).toThrow(/مش صحيح/);
    expect(() => parseGrantExpiry(12345, NOW)).toThrow(/مش صحيح/);
    expect(() => parseGrantExpiry({ days: 7 }, NOW)).toThrow(/مش صحيح/);
  });
  it('أبعد من 10 سنين مرفوض (غلطة كتابة) والدائم متاح بلا تاريخ', () => {
    expect(() => parseGrantExpiry('9999-01-01T00:00:00Z', NOW)).toThrow(
      /10 سنين/,
    );
    expect(parseGrantExpiry('2036-12-14T12:00:00Z', NOW)).not.toBeNull();
  });
});

describe('isGrantExpired / teamGrantActive', () => {
  it('بلا تاريخ = دائم، مستقبلي = شغال، ماضي = منتهي', () => {
    expect(isGrantExpired(null, NOW)).toBe(false);
    expect(isGrantExpired(undefined, NOW)).toBe(false);
    expect(isGrantExpired('2026-12-16T00:00:00Z', NOW)).toBe(false);
    expect(isGrantExpired('2026-12-15T12:00:00Z', NOW)).toBe(true);
    expect(isGrantExpired(new Date(NOW - 1), NOW)).toBe(true);
  });
  it('تاريخ مخزّن غير مقروء = منتهي (فشل مغلق)', () => {
    expect(isGrantExpired('garbage', NOW)).toBe(true);
  });
  it('صف الفريق: نشط ولسه في المدة بس اللي يمنح', () => {
    expect(teamGrantActive({ status: 'active', expiresAt: null }, NOW)).toBe(
      true,
    );
    expect(
      teamGrantActive(
        { status: 'active', expiresAt: '2027-01-01T00:00:00Z' },
        NOW,
      ),
    ).toBe(true);
    expect(
      teamGrantActive(
        { status: 'active', expiresAt: '2026-12-01T00:00:00Z' },
        NOW,
      ),
    ).toBe(false);
    expect(teamGrantActive({ status: 'inactive', expiresAt: null }, NOW)).toBe(
      false,
    );
    expect(teamGrantActive(null, NOW)).toBe(false);
    expect(teamGrantActive(undefined, NOW)).toBe(false);
  });
});

describe('effectiveAccountStatus — إيقاف لمدة', () => {
  it('إيقاف بلا تاريخ يفضل موقوفًا، وبمدة خلصت يرجع نشطًا', () => {
    expect(effectiveAccountStatus('suspended', null, NOW)).toBe('suspended');
    expect(
      effectiveAccountStatus('suspended', '2026-12-20T00:00:00Z', NOW),
    ).toBe('suspended');
    expect(
      effectiveAccountStatus('suspended', '2026-12-15T12:00:00Z', NOW),
    ).toBe('active');
    expect(
      effectiveAccountStatus('suspended', '2026-12-01T00:00:00Z', NOW),
    ).toBe('active');
  });
  it('الحظر ما بينتهيش أبدًا من نفسه حتى لو له تاريخ عدى', () => {
    expect(effectiveAccountStatus('banned', '2020-01-01T00:00:00Z', NOW)).toBe(
      'banned',
    );
  });
  it('النشط يفضل نشطًا، وتاريخ غير مقروء ما يفكّش إيقافًا', () => {
    expect(effectiveAccountStatus('active', null, NOW)).toBe('active');
    expect(effectiveAccountStatus('suspended', 'garbage', NOW)).toBe(
      'suspended',
    );
  });
});

describe('grantExpiryLabelAr', () => {
  it('دائم بلا تاريخ، وتاريخ القاهرة مع التاريخ', () => {
    expect(grantExpiryLabelAr(null)).toBe('دائمًا');
    expect(grantExpiryLabelAr('2026-12-22T12:00:00Z')).toBe('حتى 2026-12-22');
  });
});

describe('userToggleAllowed — إيقاف خيار لمدة', () => {
  it('مفعّل دايمًا مسموح، وموقوف دائمًا ممنوع، وموقوف لمدة خلصت يرجع', async () => {
    const { userToggleAllowed } = await import('./grant-duration.js');
    expect(userToggleAllowed(true, null, NOW)).toBe(true);
    expect(userToggleAllowed(undefined, null, NOW)).toBe(true);
    expect(userToggleAllowed(false, null, NOW)).toBe(false);
    expect(userToggleAllowed(false, '2026-12-20T00:00:00Z', NOW)).toBe(false);
    expect(userToggleAllowed(false, '2026-12-01T00:00:00Z', NOW)).toBe(true);
  });
});
