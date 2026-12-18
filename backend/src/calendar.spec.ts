// R46 (grace-date) — dayStrInTz: the calendar day of an instant in a
// NAMED IANA timezone, and the regression for the 2026-12-04 00:41 +03
// mass reactivation (37 activities stored graceUntil 2026-12-10 while
// the owner granted on Dec 4 and expected 2026-12-11).
//
// The grant instant 2026-12-04 00:41 Asia/Kuwait is 2026-12-03
// 21:41 UTC = 2026-12-03 23:41 Africa/Cairo. The server counts
// «today» in Cairo (main.ts pins TZ=Africa/Cairo; dayStr uses local
// getters), so a Cairo «today» is Dec 3 and today+7 is Dec 10 —
// while the grantor's (Kuwait) calendar already says Dec 4, so his
// week ends Dec 11. UTC gives Dec 3 too: the prime hypothesis (a UTC
// date) predicts the same stored value but for the wrong reason —
// the code never uses UTC dates; the real cause is the 1h
// Cairo/Kuwait calendar gap in the 00:00–01:00 Kuwait hour.
//
// These tests use Intl with an explicit zone, so they hold whatever
// the process TZ is; the fallback assertions are relational (they
// compare against the process-local day via Intl with no zone).
import { dayStrInTz } from './calendar';

// The live grant instant: 2026-12-04 00:41 +03 (Asia/Kuwait).
const GRANT = new Date('2026-12-04T00:41:00+03:00');
// The process-local calendar day of an instant (what dayStr() in
// common.ts returns — local getters in the app's pinned TZ).
const localDay = (d: Date) => new Intl.DateTimeFormat('en-CA').format(d);

describe('R46 dayStrInTz (grace grantor calendar)', () => {
  it('the grant instant is Dec 3 in Cairo and in UTC, Dec 4 in Kuwait', () => {
    expect(GRANT.toISOString()).toBe('2026-12-03T21:41:00.000Z');
    expect(dayStrInTz(GRANT, 'Africa/Cairo')).toBe('2026-12-03');
    expect(dayStrInTz(GRANT, 'UTC')).toBe('2026-12-03');
    expect(dayStrInTz(GRANT, 'Asia/Kuwait')).toBe('2026-12-04');
  });

  it('today+7 from the grant instant is Dec 10 (Cairo) vs Dec 11 (Kuwait)', () => {
    // The reactivateVendor shape: today + 7 calendar days.
    const plus7 = (today: string) => {
      const g = new Date(today + 'T00:00:00');
      g.setDate(g.getDate() + 7);
      const p = (n: number) => String(n).padStart(2, '0');
      return `${g.getFullYear()}-${p(g.getMonth() + 1)}-${p(g.getDate())}`;
    };
    expect(plus7(dayStrInTz(GRANT, 'Africa/Cairo')!)).toBe('2026-12-10');
    expect(plus7(dayStrInTz(GRANT, 'Asia/Kuwait')!)).toBe('2026-12-11');
  });

  it('7x24h from the grant instant lands on Dec 11 in the grantor calendar', () => {
    const end = new Date(GRANT.getTime() + 7 * 86400000);
    expect(dayStrInTz(end, 'Asia/Kuwait')).toBe('2026-12-11');
  });

  it('an unknown zone falls back to the local day (never throws, never breaks the grant)', () => {
    expect(dayStrInTz(GRANT, 'Not/AZone')).toBe(localDay(GRANT));
    expect(dayStrInTz(GRANT, '')).toBe(localDay(GRANT));
    expect(dayStrInTz(GRANT, null)).toBe(localDay(GRANT));
    expect(dayStrInTz(GRANT, undefined)).toBe(localDay(GRANT));
  });

  it('accepts ISO strings and returns null for null input like dayStr', () => {
    expect(dayStrInTz('2026-12-04T00:41:00+03:00', 'Asia/Kuwait')).toBe(
      '2026-12-04',
    );
    expect(dayStrInTz(null, 'Asia/Kuwait')).toBeNull();
    expect(dayStrInTz('garbage', 'Asia/Kuwait')).toBe('garbage');
  });

  it('outside the midnight hour Cairo and Kuwait agree (no off-by-one)', () => {
    const noon = new Date('2026-12-04T12:00:00+03:00');
    expect(dayStrInTz(noon, 'Africa/Cairo')).toBe('2026-12-04');
    expect(dayStrInTz(noon, 'Asia/Kuwait')).toBe('2026-12-04');
  });
});
