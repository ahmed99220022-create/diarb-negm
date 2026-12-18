// Part-B item 6 — CORRECTION: real Africa/Cairo clock (IANA, DST).
//
// The first fix (commit 72b6ba2) read the live check wrong and pinned
// a fixed +03 offset. Live check 2026-12-09 04:36 +03: a receipt sent
// 04:29 showed «اتبعت: 03:29» — but the inspector's wall clock was
// +03 (Kuwait) while the app is for Diarb Negm, Egypt, and Egypt in
// December is EET, UTC+2 (DST ends in October). So 03:29 WAS the
// correct Cairo time, and the fixed +03 would have displayed one hour
// AHEAD of real Cairo time all winter. The stored instants were always
// correct UTC; only the display was misjudged.
// Correction: w3FmtCairo / w3FmtCairoDate / w3FmtCairoTime format with
// Intl timeZone 'Africa/Cairo' (DST automatic), and every scattered
// display site (nowStr, nextDueStr, weekly nextRunAt, w5CairoToday,
// «آخر تحديث», courier last-location, mail-diag time, order-chat time,
// courier ready clock w3ClockOf, w4Today) routes through them.
// Booking wall-clock interpretation (cairoOffsetMsAt) uses the real
// Cairo offset for that day, so «فاتت» agrees with the displayed
// clock. The 1-hour receipt deadline is an absolute instant
// (submittedAt + 1h) and is displayed on the same clock.
// Deliberately NOT changed: server «today» bucketing (dayStr, SQL
// AT TIME ZONE 'Africa/Cairo', open-now, recurring) — those are
// business-logic day boundaries, not displayed clock times.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

const TIME_SRC = slice(
  'function w3FmtCairo(',
  '/* الحالة الافتراضية: كل البيانات التجريبية',
);

function makeCtx() {
  const ctx = vm.createContext({ console });
  vm.runInContext(TIME_SRC, ctx);
  return ctx as unknown as {
    w3FmtCairo: (iso: string) => string;
    w3FmtCairoDate: (iso: string) => string;
    w3FmtCairoTime: (iso: string) => string;
  };
}

describe('Part-B item 6 — real Africa/Cairo clock (correction)', () => {
  it('the live case: 01:29 UTC in December displays 03:29 — that IS correct Cairo time (+02)', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('2026-12-09T01:29:00.000Z')).toBe('2026-12-09 03:29');
    expect(api.w3FmtCairoDate('2026-12-09T01:29:00.000Z')).toBe('2026-12-09');
    expect(api.w3FmtCairoTime('2026-12-09T01:29:00.000Z')).toBe('03:29');
  });

  it('midnight Cairo: 22:00 UTC in December is 00:00 the next Cairo day', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('2026-12-09T22:00:00.000Z')).toBe('2026-12-10 00:00');
    expect(api.w3FmtCairoDate('2026-12-09T22:00:00.000Z')).toBe('2026-12-10');
  });

  it('follows Cairo DST: July (+03) and December (+02) do NOT agree', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('2026-07-09T01:29:00.000Z')).toBe('2026-07-09 04:29');
    expect(api.w3FmtCairo('2026-12-09T01:29:00.000Z')).toBe('2026-12-09 03:29');
  });

  it('empty/invalid values fall back to the old slice behaviour', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('')).toBe('');
    expect(api.w3FmtCairo('not-a-date')).toBe('not-a-date'.slice(0, 16));
    expect(api.w3FmtCairoDate('2026-12-09')).toBe('2026-12-09');
    expect(api.w3FmtCairoDate('')).toBe('');
    expect(api.w3FmtCairoTime('')).toBe('');
  });

  it('source pins: no fixed +03 machinery; the clock is IANA Africa/Cairo', () => {
    // No fixed-offset variable, no fixed-shift helper, no fixed return.
    expect(HTML).not.toContain('W3_PLATFORM_TZ_OFFSET_MS');
    expect(HTML).not.toContain('w3ShiftPlus3');
    expect(HTML).not.toContain('return 3 * 3600 * 1000;');
    // The shared clock functions format with real Cairo.
    expect(HTML).toContain("timeZone:'Africa/Cairo'");
    // Display code: w3FmtCairo family + the Arabic-format sites use
    // Africa/Cairo. (cairoToday/cairoDayStr are day-bucketing
    // business logic matching the server rule; w46Tz deliberately
    // reports the browser zone.)
    expect(HTML).toContain('function w3ClockOf(v){');
    expect(HTML).toContain('return w3FmtCairoTime(v);');
    expect(HTML).toContain('return w3FmtCairoDate(new Date());');
    expect(HTML).toContain(
      "timeZone:'Africa/Cairo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'",
    );
    // The receipt «اتبعت» rows and the deadline pill all use the helper.
    expect(HTML).toContain('w3FmtCairo(r.submittedAt)');
    expect(HTML).toContain('w3FmtCairo(r.receiptDeadlineAt)');
  });
});
