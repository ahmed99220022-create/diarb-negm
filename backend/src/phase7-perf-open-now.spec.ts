// PHASE7-PERF (canonical f1cac0e) — cairoParts constructed two
// Intl.DateTimeFormat objects per call and runs once per vendor on
// every list render; CPU profile under auth GET /vendors?limit=100
// load put it at 34.7% of all API CPU (~155µs/call). Formatters are
// now module-scope constants. These tests pin byte-identical output
// across Egypt DST boundaries and guard the per-call cost so the
// construction cannot creep back into the hot path.
import { cairoParts, formatCairoAr, vendorClosedStatus } from './open-now';

describe('phase7-perf: cairoParts output unchanged (hoisted formatters)', () => {
  it('winter (UTC+2), summer (UTC+3) and DST transition instants', () => {
    // Values captured from the pre-fix implementation on f1cac0e.
    expect(cairoParts(new Date('2026-01-15T22:00:00Z'))).toEqual({
      date: '2026-01-16',
      weekday: 5,
      minutes: 0,
    });
    expect(cairoParts(new Date('2026-04-24T21:30:00Z'))).toEqual({
      date: '2026-04-25',
      weekday: 6,
      minutes: 30,
    });
    expect(cairoParts(new Date('2026-10-29T21:30:00Z'))).toEqual({
      date: '2026-10-29',
      weekday: 4,
      minutes: 1410,
    });
    expect(cairoParts(new Date(Date.UTC(2026, 11, 8, 8, 30)))).toEqual({
      date: '2026-12-08',
      weekday: 2,
      minutes: 630,
    });
  });

  it('formatCairoAr and vendorClosedStatus messages unchanged', () => {
    const at = new Date(Date.UTC(2026, 11, 8, 8, 30)); // Tue 10:30 Cairo
    expect(formatCairoAr(at)).toContain('الساعة');
    const s = vendorClosedStatus(
      { workingHours: { from: '12:00', to: '22:00' } },
      at,
    );
    expect(s.closed).toBe(true);
    expect(s.reason).toBe('outside_hours');
    expect(s.messageAr).toContain('يفتح اليوم الساعة 12:00');
    expect(vendorClosedStatus({}, at).closed).toBe(false);
  });

  it('hot-path cost: 10k cairoParts well under the old ~1.5s', () => {
    const now = new Date();
    cairoParts(now); // warm
    const t0 = Date.now();
    for (let i = 0; i < 10_000; i++) cairoParts(now);
    // Pre-fix: ~1550ms on the reference VM. Hoisted: tens of ms.
    // Bound is deliberately loose for contended CI, still 3x under
    // the old cost so reintroducing per-call construction fails.
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
