// قاعدة أحمد 2026-12-11 — الإعلانان المجانيان: عدّاد مشترك مرتين
// للعقارات + السيارات المستعملة للعميل غير التاجر.
import {
  FREE_LISTINGS_LIMIT,
  FREE_LISTINGS_LIMIT_MESSAGE_AR,
  FREE_LISTINGS_LIMIT_STEPS_AR,
  isFreeTwoScope,
  countFreeListingsUsed,
} from './free-listings';
import * as fs from 'fs';
import * as path from 'path';

const EST = 'estate-cat-id';
const CARS = 'cars-cat-id';

describe('free-listings two rule (Ahmed 2026-12-11)', () => {
  it('limit is exactly two, shared across estate + used cars', () => {
    expect(FREE_LISTINGS_LIMIT).toBe(2);
    const used = countFreeListingsUsed(
      [
        { kind: 'listing', adType: 'شقة للبيع', status: 'approved' },
        {
          kind: 'listing',
          adType: 'سيارات ومركبات',
          targetSectionId: CARS,
          status: 'pending',
        },
      ],
      EST,
      CARS,
    );
    expect(used).toBe(2);
  });

  it('estate types and estate section are in scope (شقة/أرض/عقار)', () => {
    for (const t of [
      'شقة للبيع',
      'شقة للإيجار',
      'أرض للبيع',
      'عقارات',
      'أراضي',
    ]) {
      expect(isFreeTwoScope({ kind: 'listing', adType: t }, EST, CARS)).toBe(
        true,
      );
    }
    expect(
      isFreeTwoScope(
        { kind: 'listing', adType: 'بيع', targetSectionId: EST },
        EST,
        CARS,
      ),
    ).toBe(true);
  });

  it('used car in scope; new car and other categories out of scope', () => {
    expect(
      isFreeTwoScope({ kind: 'listing', adType: 'سيارات ومركبات' }, EST, CARS),
    ).toBe(true);
    expect(
      isFreeTwoScope({ kind: 'listing', targetSectionId: CARS }, EST, CARS),
    ).toBe(true);
    expect(
      isFreeTwoScope(
        { kind: 'listing', adType: 'سيارات جديدة', targetSectionId: CARS },
        EST,
        CARS,
      ),
    ).toBe(false);
    expect(
      isFreeTwoScope({ kind: 'listing', adType: 'أثاث مستعمل' }, EST, CARS),
    ).toBe(false);
    expect(
      isFreeTwoScope({ kind: 'listing', adType: 'موبايلات' }, EST, CARS),
    ).toBe(false);
    expect(
      isFreeTwoScope({ kind: 'campaign', adType: 'شقة للبيع' }, EST, CARS),
    ).toBe(false);
  });

  it('rejected/banned do not consume a slot; pending/approved/stopped do', () => {
    const used = countFreeListingsUsed(
      [
        { kind: 'listing', adType: 'شقة للبيع', status: 'rejected' },
        { kind: 'listing', adType: 'أرض للبيع', status: 'banned' },
        { kind: 'listing', adType: 'سيارات ومركبات', status: 'stopped' },
      ],
      EST,
      CARS,
    );
    expect(used).toBe(1);
  });

  it('limit message explains vendor-request steps in Arabic step by step', () => {
    expect(FREE_LISTINGS_LIMIT_MESSAGE_AR).toContain(
      'خلصت مرتين النشر المجاني',
    );
    expect(FREE_LISTINGS_LIMIT_MESSAGE_AR).toContain('ابعت طلب إنك تكون تاجر');
    expect(FREE_LISTINGS_LIMIT_STEPS_AR.length).toBeGreaterThanOrEqual(4);
    for (const step of FREE_LISTINGS_LIMIT_STEPS_AR) {
      expect(FREE_LISTINGS_LIMIT_MESSAGE_AR).toContain(step);
    }
  });

  it('frontend carries the same steps screen + vendor-request button + reply', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(html).toContain('FREE_LISTINGS_LIMIT');
    expect(html).toContain('ابعت طلب إنك تكون تاجر');
    expect(html).toContain('openFreeListingsLimit');
    expect(html).toContain('openAdvertise()');
    expect(html).toContain('/reply');
    expect(html).toContain('رد على الإعلان');
    for (const step of FREE_LISTINGS_LIMIT_STEPS_AR) {
      expect(html).toContain(step);
    }
  });
});
