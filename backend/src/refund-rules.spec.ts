// Unit tests for the refund rules engine (fix round 14, notes 7/15).
// Pure functions — no Nest, no DB, no HTTP.
import {
  computeBookingRefund,
  computeOrderRefund,
  hoursUntil,
  round2,
  REFUND_POLICY,
  parseHallDepositBands,
  cairoAppointmentInstant,
} from './refund-rules';

const now = new Date('2026-11-29T12:00:00Z');
const at = (hoursFromNow: number) =>
  new Date(now.getTime() + hoursFromNow * 3600000).toISOString();

describe('refund rules — bookings (general 24h rule, note 7)', () => {
  it('cancel >24h before a doctor appointment = full refund', () => {
    const r = computeBookingRefund({
      paidAmount: 150,
      resourceType: 'doctor',
      appointmentAt: at(25),
      now,
    });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('booking_full_24h');
  });
  it('cancel at exactly 24h = NO refund (strictly more than 24h is required)', () => {
    const r = computeBookingRefund({
      paidAmount: 150,
      resourceType: 'doctor',
      appointmentAt: at(24),
      now,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('booking_none_24h');
  });
  it('cancel <24h before = no refund', () => {
    const r = computeBookingRefund({
      paidAmount: 150,
      resourceType: 'hall',
      appointmentAt: at(5),
      now,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('booking_none_24h');
  });
  it('service booking (no resource type) uses the general rule', () => {
    const r = computeBookingRefund({
      paidAmount: 200,
      resourceType: null,
      appointmentAt: at(30),
      now,
    });
    expect(r.amount).toBe(200);
    expect(r.rule).toBe('booking_full_24h');
  });
});

describe('refund rules — fields (48h / 50% bands, note 15)', () => {
  it('field cancel >48h = 100%', () => {
    const r = computeBookingRefund({
      paidAmount: 300,
      resourceType: 'field',
      appointmentAt: at(49),
      now,
    });
    expect(r.amount).toBe(300);
    expect(r.rule).toBe('field_full_48h');
  });
  it('field cancel at exactly 48h = 50% (not "more than 48h")', () => {
    const r = computeBookingRefund({
      paidAmount: 300,
      resourceType: 'field',
      appointmentAt: at(48),
      now,
    });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('field_half_48_24h');
  });
  it('field cancel 24–48h = 50%', () => {
    const r = computeBookingRefund({
      paidAmount: 300,
      resourceType: 'field',
      appointmentAt: at(30),
      now,
    });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('field_half_48_24h');
  });
  it('field cancel at exactly 24h = 0', () => {
    const r = computeBookingRefund({
      paidAmount: 300,
      resourceType: 'field',
      appointmentAt: at(24),
      now,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('field_none_24h');
  });
  it('field cancel <24h = 0', () => {
    const r = computeBookingRefund({
      paidAmount: 300,
      resourceType: 'field',
      appointmentAt: at(2),
      now,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('field_none_24h');
  });
});

describe('refund rules — outings venues (same 48h / 50% bands as fields, 2026-12-09)', () => {
  it('outings cancel >48h = 100%', () => {
    const r = computeBookingRefund({
      paidAmount: 240,
      resourceType: 'outings',
      appointmentAt: at(49),
      now,
    });
    expect(r.amount).toBe(240);
    expect(r.rule).toBe('outings_full_48h');
  });
  it('outings cancel 24–48h = 50%', () => {
    const r = computeBookingRefund({
      paidAmount: 240,
      resourceType: 'outings',
      appointmentAt: at(30),
      now,
    });
    expect(r.amount).toBe(120);
    expect(r.rule).toBe('outings_half_48_24h');
  });
  it('outings cancel <24h = 0', () => {
    const r = computeBookingRefund({
      paidAmount: 240,
      resourceType: 'outings',
      appointmentAt: at(2),
      now,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('outings_none_24h');
  });
});

describe('refund rules — halls (deposit 7d/3d bands + balance 24h rule, R35 D-18)', () => {
  // Deposit 3000 of a 10000 total; balance paid 7000 (paidAmount 10000).
  const hallDep = { depositPaid: 3000, balancePaid: 7000 };
  it('hall cancel >7d = deposit full + balance full (10000)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(8 * 24 + 1),
      now,
      hallDeposit: hallDep,
    });
    expect(r.amount).toBe(10000);
    expect(r.rule).toBe('hall_full_7d');
  });
  it('hall cancel at exactly 7d = deposit 50% + balance full (8500)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(7 * 24),
      now,
      hallDeposit: hallDep,
    });
    expect(r.amount).toBe(8500);
    expect(r.rule).toBe('hall_deposit_half_3d');
  });
  it('hall cancel 3–7d = deposit 50% + balance full (8500)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(5 * 24),
      now,
      hallDeposit: hallDep,
    });
    expect(r.amount).toBe(8500);
    expect(r.rule).toBe('hall_deposit_half_3d');
  });
  it('hall cancel at exactly 3d = deposit 0 + balance full (7000)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(3 * 24),
      now,
      hallDeposit: hallDep,
    });
    expect(r.amount).toBe(7000);
    expect(r.rule).toBe('hall_balance_only');
  });
  it('hall cancel 24h–3d = deposit 0 + balance full (7000)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(2 * 24),
      now,
      hallDeposit: hallDep,
    });
    expect(r.amount).toBe(7000);
    expect(r.rule).toBe('hall_balance_only');
  });
  it('hall cancel <24h = nothing (0)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(5),
      now,
      hallDeposit: hallDep,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('hall_none');
  });
  it('hall deposit-only (no balance paid yet), cancel >7d = deposit full (3000)', () => {
    const r = computeBookingRefund({
      paidAmount: 3000,
      resourceType: 'hall',
      appointmentAt: at(8 * 24),
      now,
      hallDeposit: { depositPaid: 3000, balancePaid: 0 },
    });
    expect(r.amount).toBe(3000);
    expect(r.rule).toBe('hall_full_7d');
  });
  it('hall deposit-only, cancel 3–7d = deposit 50% (1500)', () => {
    const r = computeBookingRefund({
      paidAmount: 3000,
      resourceType: 'hall',
      appointmentAt: at(5 * 24),
      now,
      hallDeposit: { depositPaid: 3000, balancePaid: 0 },
    });
    expect(r.amount).toBe(1500);
    expect(r.rule).toBe('hall_deposit_half_3d');
  });
  it('hall deposit-only, cancel <3d = deposit 0', () => {
    const r = computeBookingRefund({
      paidAmount: 3000,
      resourceType: 'hall',
      appointmentAt: at(2 * 24),
      now,
      hallDeposit: { depositPaid: 3000, balancePaid: 0 },
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('hall_balance_only');
  });
  it('hall without a deposit split (legacy row) falls back to the general 24h rule', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: at(8 * 24),
      now,
    });
    expect(r.amount).toBe(10000);
    expect(r.rule).toBe('booking_full_24h');
  });
  it('policy text carries the hall deposit bands', () => {
    const hall = REFUND_POLICY.find((p) => p.scope === 'bookings_hall');
    expect(hall).toBeTruthy();
    expect(hall!.ruleAr).toContain('7 أيام');
    expect(hall!.ruleAr).toContain('50%');
  });
});
describe('refund rules — hall deposit bands (D-18)', () => {
  const appt = new Date('2026-12-20T12:00:00Z');
  it('hall deposit: cancel >7d before = deposit full + balance full', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      depositAmount: 3000,
      resourceType: 'hall',
      appointmentAt: appt,
      now: new Date('2026-12-10T12:00:00Z'),
      depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 },
    });
    expect(r.amount).toBe(10000);
  });
  it('hall deposit: cancel 5d before = deposit 50% + balance full (balance is >24h)', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      depositAmount: 3000,
      resourceType: 'hall',
      appointmentAt: appt,
      now: new Date('2026-12-15T12:00:00Z'),
      depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 },
    });
    expect(r.amount).toBe(1500 + 7000);
  });
  it('hall deposit: cancel 12h before = deposit 0 + balance 0', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      depositAmount: 3000,
      resourceType: 'hall',
      appointmentAt: appt,
      now: new Date('2026-12-20T00:00:00Z'),
      depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 },
    });
    expect(r.amount).toBe(0);
  });
  it('hall without deposit bands uses the general 24h rule for the whole amount', () => {
    const r = computeBookingRefund({
      paidAmount: 10000,
      resourceType: 'hall',
      appointmentAt: appt,
      now: new Date('2026-12-15T12:00:00Z'),
    });
    expect(r.amount).toBe(10000);
  });
  it('parseHallDepositBands reads the seed policy text (7d full / 3d half)', () => {
    expect(
      parseHallDepositBands(
        'عربون حجز القاعة 3000 جنيه من إجمالي 10000 جنيه — يُخصم من إجمالي الحجز؛ يُسترد كاملًا عند الإلغاء قبل 7 أيام، ويُسترد 50% عند الإلغاء قبل 3 أيام، ولا يُسترد عند الإلغاء بعد ذلك.',
      ),
    ).toEqual({ fullBeforeHours: 168, halfBeforeHours: 72 });
  });
  it('parseHallDepositBands falls back to 7d/3d on missing or unparseable text', () => {
    expect(parseHallDepositBands(null)).toEqual({
      fullBeforeHours: 168,
      halfBeforeHours: 72,
    });
    expect(parseHallDepositBands('لا يوجد استرداد')).toEqual({
      fullBeforeHours: 168,
      halfBeforeHours: 72,
    });
    expect(parseHallDepositBands('قبل 3 أيام، قبل 7 أيام')).toEqual({
      fullBeforeHours: 168,
      halfBeforeHours: 72,
    });
  });
});

describe('refund rules — product orders', () => {
  it('paid order still preparing, legacy shape (fee was inside the online total) = full refund including delivery fee', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 312,
      deliveryFeePaidOnline: 15,
      orderStatus: 'preparing',
    });
    expect(r.amount).toBe(327);
    expect(r.rule).toBe('order_preparing_full');
    expect(r.deliveryFeeIncluded).toBe(true);
  });
  it('paid order still preparing, new shape (fee is cash on delivery, never paid online) = online amount only', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 240,
      deliveryFeePaidOnline: 0,
      orderStatus: 'preparing',
    });
    expect(r.amount).toBe(240);
    expect(r.rule).toBe('order_preparing_full');
    expect(r.deliveryFeeIncluded).toBe(false);
  });
  it('paid order confirmed (not yet dispatched) = full refund', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 255,
      orderStatus: 'confirmed',
    });
    expect(r.amount).toBe(255);
    expect(r.rule).toBe('order_preparing_full');
  });
  it('unpaid order = nothing refundable', () => {
    const r = computeOrderRefund({
      paid: false,
      paidAmount: 255,
      orderStatus: 'awaiting_payment_confirmation',
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('not_paid');
  });
  it('dispatched order = no refund', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 255,
      orderStatus: 'on_way',
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('order_dispatched_none');
  });
  it('delivered order, defective product = replacement, no money', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 255,
      orderStatus: 'delivered',
      defective: true,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('defective_replacement');
  });
  it('delivered order, not defective = no refund', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 255,
      orderStatus: 'delivered',
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('order_dispatched_none');
  });
  it('vendor-refused paid order, legacy shape = full refund including delivery fee', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 312,
      deliveryFeePaidOnline: 15,
      orderStatus: 'confirmed',
      vendorRefused: true,
    });
    expect(r.amount).toBe(327);
    expect(r.rule).toBe('vendor_refused_full');
    expect(r.deliveryFeeIncluded).toBe(true);
  });
  it('vendor-refused paid order, new shape = online amount only', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 240,
      deliveryFeePaidOnline: 0,
      orderStatus: 'confirmed',
      vendorRefused: true,
    });
    expect(r.amount).toBe(240);
    expect(r.rule).toBe('vendor_refused_full');
    expect(r.deliveryFeeIncluded).toBe(false);
  });
  it('already-cancelled order with no dispatch signal = full refund', () => {
    const r = computeOrderRefund({
      paid: true,
      paidAmount: 312,
      deliveryFeePaidOnline: 15,
      orderStatus: 'cancelled',
      dispatched: false,
    });
    expect(r.amount).toBe(327);
    expect(r.rule).toBe('order_preparing_full');
  });
});

describe('refund rules — helpers', () => {
  it('round2 rounds to piasters', () => {
    expect(round2(100.006)).toBe(100.01);
    expect(round2(100.004)).toBe(100);
    expect(round2(150)).toBe(150);
  });
  it('hoursUntil parses ISO dates', () => {
    expect(hoursUntil(at(30), now)).toBeCloseTo(30, 6);
    expect(hoursUntil(null, now)).toBeNull();
    expect(hoursUntil('not-a-date', now)).toBeNull();
  });
  // F32-bookings — the appointment is Cairo wall time: the naive ISO
  // string `${date}T${startTime}:00` parses as UTC and used to inflate
  // hours-until by the Cairo offset (2h winter / 3h summer).
  it('cairoAppointmentInstant resolves winter wall time at UTC+2', () => {
    // 2026-12-09 09:00 Cairo (winter, UTC+2) = 07:00 UTC.
    expect(cairoAppointmentInstant('2026-12-09', '09:00').toISOString()).toBe(
      '2026-12-09T07:00:00.000Z',
    );
  });
  it('cairoAppointmentInstant resolves summer wall time at UTC+3', () => {
    // 2026-07-09 09:00 Cairo (summer DST, UTC+3) = 06:00 UTC.
    expect(cairoAppointmentInstant('2026-07-09', '09:00').toISOString()).toBe(
      '2026-07-09T06:00:00.000Z',
    );
  });
  it('D11 boundary: tomorrow 09:00 cancelled at 09:30 Cairo today is 23.5h away — NO refund', () => {
    // now = 2026-12-08 09:30 Cairo = 07:30 UTC; appointment 2026-12-09
    // 09:00 Cairo = 07:00 UTC next day -> 23.5h. The old naive-ISO
    // parse read 25.5h and refunded in full.
    const nowCairo = new Date('2026-12-08T07:30:00Z');
    const appt = cairoAppointmentInstant('2026-12-09', '09:00');
    expect(hoursUntil(appt, nowCairo)).toBeCloseTo(23.5, 6);
    const r = computeBookingRefund({
      paidAmount: 200,
      resourceType: null,
      appointmentAt: appt,
      now: nowCairo,
    });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('booking_none_24h');
  });
  it('D11 boundary: tomorrow 09:00 cancelled at 08:30 Cairo today is 24.5h away — FULL refund', () => {
    const nowCairo = new Date('2026-12-08T06:30:00Z');
    const appt = cairoAppointmentInstant('2026-12-09', '09:00');
    expect(hoursUntil(appt, nowCairo)).toBeCloseTo(24.5, 6);
    const r = computeBookingRefund({
      paidAmount: 200,
      resourceType: null,
      appointmentAt: appt,
      now: nowCairo,
    });
    expect(r.amount).toBe(200);
    expect(r.rule).toBe('booking_full_24h');
  });
  it('field band: a booking truly 47h away refunds 50%, not 100%', () => {
    // now = 2026-12-08 10:00 Cairo = 08:00 UTC; appointment 2026-12-10
    // 09:00 Cairo = 07:00 UTC -> 47h. The old parse read 49h (full).
    const nowCairo = new Date('2026-12-08T08:00:00Z');
    const appt = cairoAppointmentInstant('2026-12-10', '09:00');
    expect(hoursUntil(appt, nowCairo)).toBeCloseTo(47, 6);
    const r = computeBookingRefund({
      paidAmount: 300,
      resourceType: 'field',
      appointmentAt: appt,
      now: nowCairo,
    });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('field_half_48_24h');
  });
  it('policy text uses Ahmed’s corrected wording (صاحب النشاط)', () => {
    const refused = REFUND_POLICY.find(
      (p) => p.scope === 'orders_vendor_refused',
    );
    expect(refused).toBeTruthy();
    expect(refused!.ruleAr).toContain('صاحب النشاط');
    expect(refused!.ruleAr).not.toContain('يرفضه النشاط');
  });
});

describe('vendor-caused cancel = full refund (P0-4)', () => {
  it('salon cancels bridal booking same morning: full paid back', () => {
    const r = computeBookingRefund({
      paidAmount: 500,
      resourceType: 'salon',
      appointmentAt: new Date(Date.now() + 2 * 3600000),
      vendorCaused: true,
    });
    expect(r.amount).toBe(500);
    expect(r.rule).toBe('vendor_cancel_full');
  });
  it('customer cancel inside 24h still follows the bands (0)', () => {
    const r = computeBookingRefund({
      paidAmount: 500,
      resourceType: 'salon',
      appointmentAt: new Date(Date.now() + 2 * 3600000),
    });
    expect(r.amount).toBe(0);
  });
  it('salon deposit bands from its written policy (P2-4)', () => {
    const r = computeBookingRefund({
      paidAmount: 500,
      resourceType: 'salon',
      appointmentAt: new Date(Date.now() + 4 * 86400000),
      hallDeposit: { depositPaid: 200, balancePaid: 300 },
      depositAmount: 200,
      depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 },
    });
    // deposit 50% (100) + balance full (>24h) 300
    expect(r.amount).toBe(400);
  });
});
