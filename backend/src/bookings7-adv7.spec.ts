// ADV7 bookings/catalog/delivery fix (2026-12-21): P1=1, P2=12.
// Behavioural tests for pure parts; source-contract tests for the
// DB-bound paths. Race closure is NOT proven by this file — the
// live PG race proof is separate evidence (see fix report); per
// Hassan's closure list NOT RUN is never counted as success.
import * as fs from 'fs';
import * as path from 'path';
import { awaitingBookingDeadlineMs } from './booking-capacity';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');
const catalog = () => read('catalog/catalog.module.ts');
const ops = () => read('ops/ops.module.ts');
const people = () => read('people/people.module.ts');

describe('ADV7 P2-8 awaiting payment deadline', () => {
  const created = new Date('2026-12-21T10:00:00');
  it('24h hold for a far appointment', () => {
    expect(
      awaitingBookingDeadlineMs({
        status: 'awaiting_payment_confirmation',
        createdAt: created,
        date: '2026-12-25',
        startTime: '10:00',
      }),
    ).toBe(created.getTime() + 24 * 3600000);
  });
  it('capped at appointment-1h, at least 30min', () => {
    expect(
      awaitingBookingDeadlineMs({
        status: 'awaiting_payment_confirmation',
        createdAt: created,
        date: '2026-12-21',
        startTime: '12:00',
      }),
    ).toBe(Date.parse('2026-12-21T11:00:00'));
    expect(
      awaitingBookingDeadlineMs({
        status: 'awaiting_payment_confirmation',
        createdAt: created,
        date: '2026-12-21',
        startTime: '10:20',
      }),
    ).toBe(created.getTime() + 30 * 60000);
  });
  it('no reminder for receipt-pending or confirmed', () => {
    expect(
      awaitingBookingDeadlineMs({
        status: 'awaiting_payment_confirmation',
        createdAt: created,
        receiptStatus: 'pending',
      }),
    ).toBeNull();
    expect(
      awaitingBookingDeadlineMs({ status: 'confirmed', createdAt: created }),
    ).toBeNull();
  });
  it('reminder uses its own CAS stamp, never reminderSentAt', () => {
    const s = commerce();
    expect(s).toContain('paymentReminderSentAt: IsNull()');
    expect(s).toContain('booking_payment_reminder');
  });
});

describe('ADV7 P1-1 no cancel after courier receipt (source contract)', () => {
  it('unified lock helpers exist and detach runs in-tx', () => {
    const s = commerce();
    expect(s).toContain('lockOrdersSortedTx');
    expect(s).toContain('lockDeliveriesForOrderTx');
    expect(s).toContain('detachFromGroupDeliveryTx');
    expect(s).toContain('assertDeliveryMembershipLocked');
  });
  it('deleteOrder rejects picked_up/on_way under lock', () => {
    const s = commerce();
    const i = s.indexOf('async deleteOrder(');
    const seg = s.slice(i, i + 9000);
    expect(seg).toContain("['picked_up', 'on_way']");
    expect(seg).toContain('المندوب استلم الطلب خلاص');
    expect(seg).toContain('reverseWalletSpendTx');
  });
  it('no post-commit detach remains in cancel/PATCH', () => {
    const s = commerce();
    // The legacy non-tx detach may still exist as a helper, but the
    // cancel/PATCH paths must not call it after commit.
    const cancelSeg = s.slice(s.indexOf('private async doCancelOrder('));
    expect(cancelSeg.slice(0, 12000)).not.toContain(
      'await this.detachFromGroupDelivery(d, o.id)',
    );
  });
  it('setDeliveryStatus claim is conditional on live orders in-tx', () => {
    const s = commerce();
    const i = s.indexOf('async setDeliveryStatus(');
    const seg = s.slice(i, i + 14000);
    expect(seg).toContain('lockOrdersSortedTx');
    expect(seg).toContain('الطلب اتلغى أو اتسلّم');
  });
});

describe('ADV7 P2-1..P2-4 bookings (source contract)', () => {
  it('advisory keys sorted in one helper; salon pool mutex = lesson key', () => {
    const s = commerce();
    expect(s).toContain('lockAdvisoryKeys');
    expect(s).toContain('[...new Set(keys)].sort()');
    expect(s).toContain("r.type === 'lesson' || r.type === 'salon'");
  });
  it('no-resource reschedule counts salon pool + general holds', () => {
    const s = commerce();
    const i = s.indexOf('ADV7 P2-1: no-resource reschedule');
    const seg = s.slice(i, i + 6000);
    expect(seg).toContain('generalWaitlistHoldIntervals');
    expect(seg).toContain('salonActive');
    expect(seg).toContain('serviceBookingCapacity');
  });
  it('regroup: horizon, source-hour ids, freed-slot offers', () => {
    const s = commerce();
    const i = s.indexOf('async regroupEmergencyPatients(');
    const seg = s.slice(i, i + 16000);
    expect(seg).toContain('bookingHorizonError(targetDate');
    expect(seg).toContain('برّه ساعة التجميع المعلنة');
    // ADV8 P1-2 superseded the double offer with one coordinated
    // offer (emergency first, general only if no emergency offer).
    expect(seg).toContain('offerFreedSlotCoordinated({');
  });
});

describe('ADV7 P2-5/P2-6/P2-7 catalog+lists (source contract)', () => {
  it('import selection fingerprint + all-invalid reject', () => {
    const s = catalog();
    expect(s).toContain('importSelectionFingerprint');
    expect(s).toContain('assertSelectionMatch');
    expect(s).toContain('كل صفوف الملف فيها أخطاء');
  });
  it('payments/stale paginated via listPage + expanding window', () => {
    const s = commerce();
    expect(s).toContain('ADV7 P2-6: paginated array');
    expect(s).toContain('ADV7 P2-6: paginated (default 200');
    expect(s).toContain("COALESCE(b.\"paidAt\", b.\"updatedAt\")");
  });
  it('extra productIds stored and matched', () => {
    const s = commerce();
    expect(s).toContain('extraProductIds: extraProducts.map');
    expect(s).toContain('wantExtras');
    expect(read('entities.ts')).toContain('extraProductIds');
  });
});

describe('ADV7 P2-10/P2-11/P2-12 (source contract)', () => {
  it('accuracy required on every fix', () => {
    const s = people();
    expect(s).toContain('accuracy == null || !Number.isFinite(accuracy)');
    expect(s).toContain('دقة GPS مطلوبة مع كل موقع');
  });
  it('pending delivery delete recreates immediately', () => {
    const s = commerce();
    const i = s.indexOf('async deleteDelivery(');
    const seg = s.slice(i, i + 7000);
    expect(seg).toContain('recreatedDeliveryId');
    expect(seg).toContain('createDeliveryForOrder(anchor, vendor)');
  });
  it('activeAds has no silent 10000 cap', () => {
    const s = ops();
    expect(s).not.toContain('Math.min(10000');
    // Stage5 union: classifieds collectAll batching (bounded
    // 500x40 superset scan) supersedes bookings rawServing loop;
    // finishActiveAds honours both flags.
    expect(s).toContain('collectAll: true');
    expect(s).toContain('ctx.collectAll || rawServing');
  });
  it('migration chained in both files at same position', () => {
    const runAll = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    const verify = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'verify-chain.sh'),
      'utf8',
    );
    for (const s of [runAll, verify]) {
      const i = s.indexOf('bookings-adv7-columns.sql');
      expect(i).toBeGreaterThan(s.indexOf('coverage-seed-demo-flag.sql'));
      expect(i).toBeLessThan(s.indexOf('rls-deny-all-tables.sql', i));
    }
  });
});
