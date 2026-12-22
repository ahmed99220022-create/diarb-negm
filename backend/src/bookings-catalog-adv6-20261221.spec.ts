// adv6 bookings/catalog fix (2026-12-21): 2 P1 + 7 P2 new, on top of
// merged adv5 bookings/catalog + sections fixes. Behavioural tests
// for the pure parts; source-contract tests for DB-bound paths
// (no DB in unit runs — e2e NOT RUN here).
import * as fs from 'fs';
import * as path from 'path';
import {
  WAITLIST_HOLD_MINUTES,
  waitlistHoldActive,
  intervalsOverlapMin,
  packageCapLimit,
} from './salon-booking';
import { normalizeProductExtras } from './catalog/catalog.module';
import { bilingualPair } from './content-i18n';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');
const catalog = () => read('catalog/catalog.module.ts');

describe('ADV6 P1-8 course package 11-12', () => {
  it('cap rises to package size, never above', () => {
    expect(packageCapLimit(10, 12)).toBe(12);
    expect(packageCapLimit(10, 11)).toBe(11);
    expect(packageCapLimit(10, 1)).toBe(10);
    expect(packageCapLimit(30, 12)).toBe(30);
  });
  it('preflight refuses horizon/caps before creating, silent rollback', () => {
    const src = commerce();
    expect(src).toContain('ADV6 P1-8 preflight');
    expect(src).toContain('lastSessionDate');
    expect(src).toContain('rollbackPackageSession');
    expect(src).toContain('booking.package_rollback');
    expect(src).toContain('packageSessions: sessions');
  });
});

describe('ADV6 P1-9/P2-22 general waitlist gates + seat hold', () => {
  it('hold window is 30 minutes from notifiedAt', () => {
    const now = Date.now();
    expect(WAITLIST_HOLD_MINUTES).toBe(30);
    expect(waitlistHoldActive(new Date(now - 29 * 60000), now)).toBe(true);
    expect(waitlistHoldActive(new Date(now - 31 * 60000), now)).toBe(false);
    expect(waitlistHoldActive(null, now)).toBe(false);
  });
  it('true interval overlap, not |diff| < max(duration)', () => {
    // waiter 10:00/30m, freed 10:45/60m: no overlap (old rule notified)
    expect(intervalsOverlapMin(600, 30, 645, 60)).toBe(false);
    expect(intervalsOverlapMin(600, 60, 645, 60)).toBe(true);
    expect(intervalsOverlapMin(600, 30, 630, 30)).toBe(false);
  });
  it('join carries booking gates; offer holds + escalates', () => {
    const src = commerce();
    const join = src.slice(src.indexOf('async joinBookingWaitlist'));
    expect(join.slice(0, 3000)).toContain('assertVendorCategoryActive');
    expect(join.slice(0, 3000)).toContain('isNoPaymentCategorySlug');
    expect(join.slice(0, 3000)).toContain('isActivityFrozen');
    expect(src).toContain('generalWaitlistHoldIntervals');
    expect(src).toContain('waitlistEscalated');
    expect(src).toContain('booking-waitlist:${user.id}');
  });
  it('offered on expiry, delete and reschedule too', () => {
    const src = commerce();
    // ADV8 P1-2 superseded the direct calls with ONE coordinated
    // funnel: emergency waitlist first, general ONLY when no
    // emergency offer was made (one freed seat, one offer — the
    // old unconditional dual offer is gone, a stricter contract).
    const funnel = src.slice(
      src.indexOf('private async offerFreedBookingCoordinated'),
      src.indexOf('private async offerSlotToWaitlist'),
    );
    expect(funnel).toContain('offerFreedSlotToWaitlist(b)');
    expect(funnel).toContain('offerSlotToWaitlist(');
    // both funnel arms short-circuit before the general offer
    expect(funnel.split('if (emergency) return true;').length - 1).toBe(2);
    expect(funnel.indexOf('if (emergency) return true;')).toBeLessThan(
      funnel.indexOf('offerFreedSlotToGeneralWaitlist(b)'),
    );
    // every seat-freeing door goes through the funnel: regroup,
    // cancel-waitlist, reminder expiry, reschedule, cancel,
    // stale-expiry, refund, delete = 8 coordinated call sites
    const coordinated =
      src.split('this.offerFreedBookingCoordinated(').length -
      1 +
      (src.split('this.offerFreedSlotCoordinated(').length - 1);
    expect(coordinated).toBeGreaterThanOrEqual(8);
    for (const door of [
      'regroupEmergencyPatients',
      'cancelBookingWaitlist',
      'remindUpcomingBookings',
      'afterReschedule',
      'cancelBookingLocked',
      'expireStaleAwaitingBookings',
      'refundBooking',
      'deleteBookingLocked',
    ]) {
      const at = src.indexOf(`async ${door}`);
      expect(at).toBeGreaterThan(-1);
      expect(src.slice(at, at + 30000)).toContain('Coordinated(');
    }
    // no bypass: direct general offers exist ONLY inside the two
    // funnel arms + escalation fallback + the definition itself
    expect(src.split('offerFreedSlotToGeneralWaitlist').length - 1).toBe(4);
    const esc = src.slice(src.indexOf('async escalateExpiredWaitlistOffers'));
    expect(esc.slice(0, 12000)).toContain(
      'await this.offerFreedSlotToGeneralWaitlist({',
    );
  });
});

describe('ADV6 P2-20/23/24/25/28 salon + service', () => {
  it('salon product attach gate includes salon, own price', () => {
    const src = commerce();
    expect(src).toContain(
      "if (!['field', 'outings', 'salon', 'lesson'].includes(r.type))",
    );
    expect(src).not.toContain('سعر الخدمة المرفقة مش مطابق لتعريفة الصالون');
  });
  it('chair vs pool model + ordered chair locks + slot 30', () => {
    const src = commerce();
    expect(src).toContain('salonPoolCap');
    expect(src).toContain("order: { id: 'ASC' }");
    expect(src).toContain("r.type === 'salon' ? 30 : 60");
    expect(src).not.toContain(
      'live.filter((b) => !b.resourceId || b.resourceId === chosenSalon.id)',
    );
  });
  it('legacy non-multiple duration refused, extra deposits summed', () => {
    const src = commerce();
    expect(src).toContain('ADV6 P2-25');
    expect(src).toContain('عرابين الخدمات الإضافية تُجمع');
  });
});

describe('ADV6 P2-21 updateQuote gate', () => {
  it('re-pricing checks category active + frozen', () => {
    const src = read('service-requests/service-requests.module.ts');
    const upd = src.slice(src.indexOf('async updateQuote'));
    expect(upd.slice(0, 2500)).toContain('ADV6 P2-21');
    expect(upd.slice(0, 2500)).toContain('assertActivityNotFrozen');
    expect(upd.slice(0, 2500)).toContain('cat.isActive');
  });
});

describe('ADV6 P2-26 extras/menuSection EN', () => {
  it('extras keep entered nameEn and generate the twin otherwise', () => {
    const out = normalizeProductExtras([
      { code: 'x1', nameAr: 'جبنة إضافية', nameEn: 'My cheese', price: 5 },
      { code: 'x2', nameAr: 'جبنة إضافية', price: 5 },
    ]);
    expect(out?.[0].nameEn).toBe('My cheese');
    expect(out?.[1].nameEn).toBe(bilingualPair('جبنة إضافية', null).en ?? '');
    expect(out?.[1].nameEn).not.toBe('جبنة إضافية');
  });
  it('menuSectionEn column, DTO, migration chain', () => {
    expect(catalog()).toContain('menuSectionEn');
    expect(read('entities.ts')).toContain('menuSectionEn');
    const mig = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        'migrations',
        'bookings-catalog-adv6-20261221.sql',
      ),
      'utf8',
    );
    expect(mig).toContain('menuSectionEn');
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    for (const sh of ['run-all.sh', 'verify-chain.sh']) {
      const chain = fs.readFileSync(
        path.join(__dirname, '..', 'migrations', sh),
        'utf8',
      );
      expect(chain).toContain('bookings-catalog-adv6-20261221.sql');
    }
  });
});

describe('ADV6 P2-27 bounded reminder sweep', () => {
  it('every sweep read is bounded', () => {
    const src = commerce();
    const sweep = src.slice(src.indexOf('async remindUpcomingBookings'));
    const body = sweep.slice(0, sweep.indexOf('async listBookings'));
    expect(body).toContain('take: 500');
    expect(body).not.toContain("where: { status: 'waiting' }");
    expect(body).toContain('bookings.view');
  });
});
