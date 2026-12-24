// Delivery OTP snapshot fix2 — synthetic فقط (بلا DB/إنتاج).
// يختبر الوحدة المشتركة الحقيقية + مرآة company-notify بـ ds وهمي،
// ويثبّت توصيل commerce (قبول/وسم/إشعار) على نفس المساعدات.
import { readFileSync } from 'fs';
import { join } from 'path';
import type { DataSource } from 'typeorm';
import {
  cleanId,
  cleanText,
  deliveryAffiliation,
  hasAcceptSnapshot,
  resolveCompanyTarget,
  snapshotCompanyName,
  stripCompanyPrefix,
} from './delivery-snapshot';
import { mirrorOwnersForWorkNotification } from './company-notify';
import { Courier, Delivery, DeliveryCompany } from './entities';

const ZWSP = '\u200B';
const FEFF = '\uFEFF';
const NBSP = '\u00A0';
const B = { companyId: 'B', company: 'شركة باء' }; // الانتماء الحالي

describe('fix2 cleanId/cleanText: قصّ القيمة نفسها وحارس النوع', () => {
  it('id محاط بمسافات/ZWSP يُقصّ كتابةً وقراءةً (N01/N02/N25)', () => {
    expect(cleanId(' A ')).toBe('A');
    expect(cleanId('A\t')).toBe('A');
    expect(cleanId(`${ZWSP} A ${ZWSP}`)).toBe('A');
    expect(cleanId('A B')).toBe('A B'); // الوسط لا يتغير
  });
  it('غير النصي = غير صالح بلا TypeError (N09-N14/N29/N30)', () => {
    for (const v of [0, false, {}, [], 123, null, undefined])
      expect(cleanId(v)).toBe('');
    for (const v of [123, {}, [], false, null]) expect(cleanText(v)).toBe('');
    expect(cleanId('0')).toBe('0'); // N28
  });
  it('ZWSP/NBSP/FEFF في النصوص (N18/N20/N21/N32)', () => {
    expect(cleanText(ZWSP)).toBe('');
    expect(cleanText(NBSP)).toBe('');
    expect(cleanText(`${FEFF}النور${FEFF}`)).toBe('النور');
    expect(cleanId(FEFF)).toBe('');
    expect(cleanId(ZWSP)).toBe('');
  });
  it('بادئة «شركة» متكررة/وحدها/بلا مسافة (N06-N08/N26)', () => {
    expect(stripCompanyPrefix('شركة')).toBe('');
    expect(stripCompanyPrefix('شركة شركة النور')).toBe('النور');
    expect(stripCompanyPrefix('شركة النور')).toBe('النور');
    expect(stripCompanyPrefix('النور')).toBe('النور');
  });
});

describe('fix2 علامة موحّدة واسم-بلا-id = حر (وسم/هدف)', () => {
  it('أي حقل غير null = قُبلت ولو تالف النوع (N15-N17)', () => {
    for (const v of ['', 0, false, {}]) {
      expect(hasAcceptSnapshot({ courierNameSnapshot: v })).toBe(true);
      const d = {
        courierNameSnapshot: v,
        companyIdSnapshot: null,
        companyNameSnapshot: null,
      };
      expect(deliveryAffiliation(d, B)).toEqual({
        courierCompany: null,
        courierAffiliationLabel: 'حر',
      });
      expect(resolveCompanyTarget(d, 'B')).toBeNull();
    }
    expect(hasAcceptSnapshot(null)).toBe(false);
    expect(
      hasAcceptSnapshot({
        courierNameSnapshot: null,
        companyIdSnapshot: null,
        companyNameSnapshot: null,
      }),
    ).toBe(false);
  });
  it('اسم «النور» بلا id صالح = حر رغم الانتماء الحالي (N03-N05/N19/N21)', () => {
    for (const id of ['', '  ', null, FEFF, ZWSP, 123, {}]) {
      const d = {
        courierNameSnapshot: 'مندوب',
        companyIdSnapshot: id,
        companyNameSnapshot: 'النور',
      };
      expect(snapshotCompanyName(d)).toBeNull();
      expect(deliveryAffiliation(d, B).courierAffiliationLabel).toBe('حر');
      expect(resolveCompanyTarget(d, 'B')).toBeNull();
    }
  });
  it('id صالح مقصوص + اسم حدّي (N06/N18/N22/N29)', () => {
    const base = { courierNameSnapshot: 'مندوب', companyIdSnapshot: ' A ' };
    expect(snapshotCompanyName({ ...base, companyNameSnapshot: 'شركة' })).toBe(
      'التوصيل',
    );
    expect(snapshotCompanyName({ ...base, companyNameSnapshot: ZWSP })).toBe(
      'التوصيل',
    );
    expect(snapshotCompanyName({ ...base, companyNameSnapshot: 123 })).toBe(
      'التوصيل',
    );
    expect(snapshotCompanyName({ ...base, companyNameSnapshot: 'حر' })).toBe(
      '«حر»',
    );
    expect(
      deliveryAffiliation({ ...base, companyNameSnapshot: 'شركة النور' }, B),
    ).toEqual({
      courierCompany: 'النور',
      courierAffiliationLabel: 'شركة النور',
    });
    expect(resolveCompanyTarget(base, 'B')).toBe('A');
  });
  it('بلا علامة: الحالي كما هو بعد التنظيف؛ بلا مندوب = null (N31 حدّ)', () => {
    const legacy = {
      courierNameSnapshot: null,
      companyIdSnapshot: null,
      companyNameSnapshot: null,
    };
    expect(deliveryAffiliation(legacy, B).courierAffiliationLabel).toBe(
      'شركة باء',
    );
    expect(resolveCompanyTarget(legacy, ' B ')).toBe('B');
    expect(deliveryAffiliation(legacy, null)).toEqual({
      courierCompany: null,
      courierAffiliationLabel: null,
    });
    expect(
      deliveryAffiliation(legacy, { companyId: null, company: 'شركة' }),
    ).toEqual({ courierCompany: null, courierAffiliationLabel: 'حر' });
  });
  it('تركيبة كتابة القبول: حر يهمل الاسم القديم، و«شركة» وحدها بديل', () => {
    const write = (companyId: unknown, company: unknown, fullName: unknown) => {
      const coId = cleanId(companyId) || null;
      const coName = cleanText(company);
      return {
        companyIdSnapshot: coId,
        companyNameSnapshot: coId
          ? stripCompanyPrefix(coName)
            ? coName
            : 'شركة التوصيل'
          : null,
        courierNameSnapshot: cleanText(fullName) || 'مسؤول التوصيل',
      };
    };
    expect(write(' A ', 'شركة النور', ' مندوب ')).toEqual({
      companyIdSnapshot: 'A',
      companyNameSnapshot: 'شركة النور',
      courierNameSnapshot: 'مندوب',
    });
    expect(write(null, 'النور', NBSP)).toEqual({
      companyIdSnapshot: null,
      companyNameSnapshot: null,
      courierNameSnapshot: 'مسؤول التوصيل',
    });
    expect(write('A', 'شركة', 123).companyNameSnapshot).toBe('شركة التوصيل');
    expect(write(123, 'النور', 'مندوب').companyIdSnapshot).toBeNull();
  });
});

describe('fix2 مرآة company-notify: لا تسرّب B', () => {
  type Row = Record<string, unknown>;
  const fakeDs = (delivery: Row, courierCompanyId: unknown) =>
    ({
      getRepository(entity: unknown) {
        const rows: Row[] =
          entity === Courier
            ? [{ id: 'c1', userId: 'u1', companyId: courierCompanyId }]
            : entity === Delivery
              ? [delivery]
              : entity === DeliveryCompany
                ? [
                    { id: 'A', ownerUserId: 'owner-a' },
                    { id: 'B', ownerUserId: 'owner-b' },
                  ]
                : [];
        const match = (r: Row, where: unknown) =>
          Object.entries((where ?? {}) as Row).every(
            ([k, v]) => String(r[k]) === String(v),
          );
        return {
          findOne: ({ where }: { where?: unknown }) =>
            Promise.resolve(rows.find((r) => match(r, where)) ?? null),
          find: ({ where }: { where?: unknown }) =>
            Promise.resolve(rows.filter((r) => match(r, where))),
        };
      },
    }) as unknown as DataSource;
  const mirror = (delivery: Row, current: unknown = 'B') =>
    mirrorOwnersForWorkNotification(
      fakeDs(delivery, current),
      'u1',
      'delivery',
      {
        deliveryId: 'd1',
        courierId: 'c1',
      },
    );

  it('قُبل عند A ثم انتقل B: المرآة لـA وحدها، id مقصوص', async () => {
    await expect(
      mirror({
        id: 'd1',
        courierId: 'c1',
        courierNameSnapshot: 'مندوب',
        companyIdSnapshot: ' A ',
        companyNameSnapshot: 'النور',
      }),
    ).resolves.toEqual(['owner-a']);
  });
  it('اسم-بلا-id/حر عند القبول ثم انضم B: بلا مرآة', async () => {
    for (const id of ['', '  ', null, ZWSP]) {
      await expect(
        mirror({
          id: 'd1',
          courierId: 'c1',
          courierNameSnapshot: 'مندوب',
          companyIdSnapshot: id,
          companyNameSnapshot: 'النور',
        }),
      ).resolves.toEqual([]);
    }
  });
  it('علامة تالفة النوع (0/false/{}) تمنع fallback B', async () => {
    for (const v of [0, false, {}]) {
      await expect(
        mirror({
          id: 'd1',
          courierId: 'c1',
          courierNameSnapshot: v,
          companyIdSnapshot: null,
          companyNameSnapshot: null,
        }),
      ).resolves.toEqual([]);
    }
  });
  it('بلا علامة (قبل القبول): مرآة الشركة الحالية B كما كانت', async () => {
    await expect(
      mirror({
        id: 'd1',
        courierId: 'c1',
        courierNameSnapshot: null,
        companyIdSnapshot: null,
        companyNameSnapshot: null,
      }),
    ).resolves.toEqual(['owner-b']);
  });
  it('مهمة مندوب آخر بـsnapshot A: لا مرآة لمستلم غير صاحبها', async () => {
    await expect(
      mirrorOwnersForWorkNotification(
        fakeDs(
          {
            id: 'd1',
            courierId: 'c-other',
            courierNameSnapshot: 'مندوب',
            companyIdSnapshot: 'A',
            companyNameSnapshot: 'النور',
          },
          'B',
        ),
        'u1',
        'delivery',
        { deliveryId: 'd1' },
      ),
    ).resolves.toEqual([]);
  });
});

describe('fix2 توصيل commerce على نفس المساعدات', () => {
  const commerce = readFileSync(
    join(__dirname, 'commerce', 'commerce.module.ts'),
    'utf8',
  );
  it('قبول/وسم/إشعار/هدف قبول كلها من delivery-snapshot', () => {
    expect(commerce).toContain("from '../delivery-snapshot'");
    expect(commerce).toContain('const _coId = cleanId(c.companyId) || null');
    expect(commerce).toContain('deliveryAffiliation(d, c)');
    expect(commerce).toContain('resolveCompanyTarget(job, courier?.companyId)');
    expect(commerce).toContain('cleanId(accepted.d.companyIdSnapshot)');
    expect(commerce).not.toContain('d.companyIdSnapshot = c.companyId');
  });
});
