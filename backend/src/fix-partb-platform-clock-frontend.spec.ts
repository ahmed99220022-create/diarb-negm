// Part-B item 6 — one platform clock: fixed +03 everywhere.
//
// Live check 2026-12-09 04:36 +03: a receipt sent 04:29 showed
// «اتبعت: 03:29». Root cause: every display formatter used Intl
// with timeZone 'Africa/Cairo' — and Egypt in December is EET,
// UTC+2 (DST ends in October), so the display ran one hour behind
// the +03 wall clock the check (and the owner, in Kuwait) uses.
// The stored instants were always correct UTC; only the display was
// off. Fix: a single fixed +03 offset (no DST) in w3FmtCairo /
// w3FmtCairoDate / w3FmtCairoTime, and every scattered display site
// (nowStr, nextDueStr, weekly nextRunAt, w5CairoToday, «آخر تحديث»,
// courier last-location, mail-diag time, order-chat time, courier
// ready clock w3ClockOf, w4Today, UTC date-only slices) routes
// through it. Booking wall-clock interpretation (cairoOffsetMsAt)
// uses the same fixed +03, so «فاتت» agrees with the displayed
// clock. The 1-hour receipt deadline is an absolute instant
// (submittedAt + 1h) and is displayed on the same clock.
// Deliberately NOT changed: server «today» bucketing (dayStr, SQL
// AT TIME ZONE 'Africa/Cairo', open-now, recurring) — those are
// business-logic day boundaries, not displayed clock times.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

const TIME_SRC = slice('var W3_PLATFORM_TZ_OFFSET_MS', '/* الحالة الافتراضية: كل البيانات التجريبية');

function makeCtx() {
  const ctx = vm.createContext({ console });
  vm.runInContext(TIME_SRC, ctx);
  return ctx as unknown as {
    w3FmtCairo: (iso: string) => string;
    w3FmtCairoDate: (iso: string) => string;
    w3FmtCairoTime: (iso: string) => string;
  };
}

describe('Part-B item 6 — fixed +03 platform clock', () => {
  it('the live case: 01:29 UTC (04:29 +03) displays 04:29, not 03:29', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('2026-12-09T01:29:00.000Z')).toBe('2026-12-09 04:29');
    expect(api.w3FmtCairoDate('2026-12-09T01:29:00.000Z')).toBe('2026-12-09');
    expect(api.w3FmtCairoTime('2026-12-09T01:29:00.000Z')).toBe('04:29');
  });

  it('rolls the day forward across midnight +03', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('2026-12-09T21:30:00.000Z')).toBe('2026-12-10 00:30');
    expect(api.w3FmtCairoDate('2026-12-09T21:30:00.000Z')).toBe('2026-12-10');
  });

  it('is a fixed offset, not Cairo DST: July (+03 in Cairo) and December (+02 in Cairo) agree', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('2026-07-09T01:29:00.000Z')).toBe('2026-07-09 04:29');
    expect(api.w3FmtCairo('2026-12-09T01:29:00.000Z')).toBe('2026-12-09 04:29');
  });

  it('empty/invalid values fall back to the old slice behaviour', () => {
    const api = makeCtx();
    expect(api.w3FmtCairo('')).toBe('');
    expect(api.w3FmtCairo('not-a-date')).toBe('not-a-date'.slice(0, 16));
    expect(api.w3FmtCairoDate('2026-12-09')).toBe('2026-12-09');
    expect(api.w3FmtCairoDate('')).toBe('');
    expect(api.w3FmtCairoTime('')).toBe('');
  });

  it('source pins: no display formatter still uses Africa/Cairo; the stragglers route through the shared clock', () => {
    // Display code: w3FmtCairo family + the Arabic-format sites use
    // the +03 shift with timeZone:'UTC'. (cairoToday/cairoDayStr are
    // day-bucketing business logic matching the server rule — out of
    // scope; w46Tz deliberately reports the browser zone.)
    const displayZones = (HTML.match(/timeZone:'Africa\/Cairo'/g) || []).length;
    expect(displayZones).toBe(2); // cairoToday + cairoDayStr only
    expect(HTML).toContain('function w3ClockOf(v){\n  /* Part-B (بند 6)');
    expect(HTML).toContain('return w3FmtCairoTime(v);');
    expect(HTML).toContain("function w4Today(){ /* Part-B (بند 6)");
    expect(HTML).toContain('return w3FmtCairoDate(new Date());');
    expect(HTML).toContain('function cairoOffsetMsAt(utcMs){\n  /* Part-B (بند 6)');
    expect(HTML).toContain('return 3 * 3600 * 1000;');
    // The receipt «اتبعت» rows and the deadline pill all use the helper.
    expect(HTML).toContain("w3FmtCairo(r.submittedAt)");
    expect(HTML).toContain("w3FmtCairo(r.receiptDeadlineAt)");
  });
});
