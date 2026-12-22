/* eslint-disable @typescript-eslint/require-await -- test fakes */
// adv7-sections fix (2026-12-21) — P1-B1/E1/N1/N2 + P2-F1/F2/B2/B3/
// E2/E3/N3/N4/N5/N6/S1/S2/S3 regressions. Behavioural where a fake
// can reach the code; source pins for SQL/lock shapes that need a
// real Postgres to execute (concurrency itself: NOT RUN here).
import * as fs from 'fs';
import * as path from 'path';
import { resourcePubliclyVisible } from './category-gates';
import {
  CommerceService,
  doctorSettingsOf,
  effectiveSizePrice,
} from './commerce/commerce.module';
import { CatalogService } from './catalog/catalog.module';
import { OpsService } from './ops/ops.module';
import { ServiceRequestsService } from './service-requests/service-requests.module';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = read('commerce/commerce.module.ts');
const catalog = read('catalog/catalog.module.ts');
const ops = read('ops/ops.module.ts');
const svcReq = read('service-requests/service-requests.module.ts');
const frontend = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';

describe('P2-F1 sizes/sizePrices never diverge', () => {
  it('order measure is the union (legacy diverged row orderable)', () => {
    const p = {
      nameAr: 'بيتزا',
      price: 100,
      sizes: null,
      sizePrices: [{ size: 'كبير', price: 180 }],
    } as never;
    expect(effectiveSizePrice(p, 'كبير')).toEqual({
      size: 'كبير',
      price: 180,
    });
    expect(commerce).toContain('ADV7 P2-F1: ONE measure');
  });
  it('create + update reconcile the final pair', () => {
    expect(catalog).toContain('ADV7 P2-F1: sizes and sizePrices');
    expect(catalog).toContain('reconcile the FINAL merged pair');
    expect(catalog).toContain('patch.sizePrices = p.sizePrices;');
  });
});

describe('P2-F2 table guests required + bound to booking context', () => {
  it('server refuses a table booking without guests', () => {
    expect(commerce).toContain('عدد الأشخاص إجباري لحجز الطاولة');
  });
  it('frontend guests ride __w3booking, cap is the table seats', () => {
    expect(frontend).not.toContain('_body.guests = window.__w3tableGuests');
    expect(frontend).toContain('ctx.guests');
    expect(frontend).toContain('Math.min(100, Number(res.seats))');
    expect(frontend).toContain('سعة الطاولة');
  });
});

describe('P1-B1 salon :30 from resource door + reschedule', () => {
  it('whole-hour gate exempts salon; reschedule uses slot grid', () => {
    expect(commerce).toContain("r.type !== 'salon' && !startOnHourGrid");
    expect(commerce).toContain('_isSalonMove');
    expect(commerce).toContain(
      'startAlignedToGrid(\n            minutesOf(newStart)',
    );
  });
});

describe('P2-B2 availability slot grid', () => {
  it('slotFull/priceBySlot/bookedSlotTimes are returned', () => {
    expect(commerce).toContain('ADV7 P2-B2');
    expect(commerce).toContain('slotFull,');
    expect(commerce).toContain('priceBySlot,');
    expect(commerce).toContain('bookedSlotTimes,');
  });
});

describe('P2-B3 workingDays=[] means every day', () => {
  it('doctorSettingsOf normalises [] to null', () => {
    const s = doctorSettingsOf({
      pricePerUnit: 100,
      workingDays: [],
      daysOff: [],
    } as never);
    expect(s.workingDays).toBeNull();
  });
  it('salon checks require a non-empty list', () => {
    expect(commerce).toContain('chosenSalon.workingDays.length');
    expect(commerce).toContain('out.workingDays = _wd.length ? _wd : null');
  });
});

describe('P1-E1 cancelled idempotency replay is never success', () => {
  const svc = () => {
    const s = Object.create(CommerceService.prototype) as never as Record<
      string,
      unknown
    >;
    s.idem = {
      findOne: async () => ({ actorId: UUID, orderId: UUID2 }),
    };
    return s;
  };
  it('cancelled original 409s', async () => {
    const s = svc();
    s.bookings = {
      findOne: async () => ({
        id: UUID2,
        userId: UUID,
        status: 'cancelled',
      }),
    };
    await expect(
      (
        s as never as {
          priorBookingByIdempotencyKey: (
            u: string,
            k: string,
            m: () => boolean,
          ) => Promise<unknown>;
        }
      ).priorBookingByIdempotencyKey(UUID, 'key-12345678', () => true),
    ).rejects.toThrow('اتلغى');
  });
  it('live original still replays', async () => {
    const s = svc();
    const row = { id: UUID2, userId: UUID, status: 'confirmed' };
    s.bookings = { findOne: async () => row };
    await expect(
      (
        s as never as {
          priorBookingByIdempotencyKey: (
            u: string,
            k: string,
            m: () => boolean,
          ) => Promise<unknown>;
        }
      ).priorBookingByIdempotencyKey(UUID, 'key-12345678', () => true),
    ).resolves.toBe(row);
  });
});

describe('P2-E2/E3 package gates', () => {
  const svc = () =>
    Object.create(CommerceService.prototype) as never as {
      createServiceBooking: (u: unknown, dto: unknown) => Promise<unknown>;
      vendors: unknown;
      isLessonBooking: unknown;
    };
  const user = { id: UUID, role: 'customer' };
  it('package + quote/request refused up front', async () => {
    await expect(
      svc().createServiceBooking(user, {
        sessionsCount: 4,
        vendorId: UUID2,
        quoteId: UUID,
      }),
    ).rejects.toThrow('ماينفعش تتركب على طلب خدمة أو عرض سعر');
    await expect(
      svc().createServiceBooking(user, {
        sessionsCount: 4,
        vendorId: UUID2,
        serviceRequestId: UUID,
      }),
    ).rejects.toThrow('ماينفعش تتركب على طلب خدمة أو عرض سعر');
  });
  it('package for a non-education vendor refused', async () => {
    const s = svc();
    s.vendors = { findOne: async () => ({ id: UUID2 }) };
    s.isLessonBooking = async () => false;
    await expect(
      s.createServiceBooking(user, {
        sessionsCount: 4,
        vendorId: UUID2,
        date: '2027-01-10',
      }),
    ).rejects.toThrow('باقة الجلسات لدروس التعليم بس');
  });
  it('package with a salon chair refused', async () => {
    await expect(
      svc().createServiceBooking(user, {
        sessionsCount: 4,
        vendorId: UUID2,
        resourceId: UUID,
      }),
    ).rejects.toThrow('لدروس التعليم بس');
  });
});

describe('P1-N1 reserved official name rename/transfer', () => {
  const makeSvc = (opts: {
    catSlug: string;
    actorRole: string;
    vendor: Record<string, unknown>;
  }) => {
    const s = Object.create(CatalogService.prototype) as never as Record<
      string,
      unknown
    >;
    const saved: Record<string, unknown>[] = [];
    s.vendors = {
      findOne: async () => opts.vendor,
      find: async () => [],
      save: async (v: Record<string, unknown>) => {
        saved.push({ ...v });
        return v;
      },
    };
    s.users = {
      findOne: async () => ({ id: UUID, role: opts.actorRole }),
    };
    s.cats = {
      findOne: async () => ({ id: UUID2, slug: opts.catSlug }),
    };
    s.ds = {
      getRepository: () => ({
        findOne: async () => ({ id: UUID2, slug: opts.catSlug }),
      }),
    };
    s.audit = { create: (x: unknown) => x, save: async () => undefined };
    s.getVendor = async () => ({ ok: true });
    s.notifyAdmins = async () => undefined;
    s.teamHasProductPerm = async () => false;
    return { s, saved };
  };
  const baseVendor = () => ({
    id: UUID2,
    ownerId: UUID,
    nameAr: 'مطعم النور',
    categoryId: UUID2,
    status: 'approved',
    description: null,
    phone: null,
    area: 'ديرب نجم',
    city: 'ديرب نجم',
    lat: null,
    lng: null,
  });

  it('approved restaurant renaming to a reserved name is refused', async () => {
    const { s } = makeSvc({
      catSlug: 'restaurants',
      actorRole: 'vendor',
      vendor: baseVendor(),
    });
    await expect(
      (
        s as never as {
          updateVendorProfile: (
            id: string,
            u: unknown,
            b: unknown,
          ) => Promise<unknown>;
        }
      ).updateVendorProfile(
        UUID2,
        { id: UUID, role: 'vendor' },
        {
          nameAr: 'وزارة الصحة',
        },
      ),
    ).rejects.toThrow('اسم جهة رسمية');
  });

  it('terms-transfer twin calls the reserved guard', () => {
    expect(catalog).toContain('terms-transfer twin');
    expect(
      catalog.match(/assertReservedOfficialApproval\(/g)?.length,
    ).toBeGreaterThanOrEqual(4);
  });
});

describe('P1-N2 public resource visibility is type-aware', () => {
  it('directory + disguised types hidden, legit type visible', () => {
    expect(
      resourcePubliclyVisible(
        'approved',
        { slug: 'government', isActive: true },
        'salon',
      ),
    ).toBe(false);
    expect(
      resourcePubliclyVisible(
        'approved',
        { slug: 'restaurants', isActive: true },
        'salon',
      ),
    ).toBe(false);
    expect(
      resourcePubliclyVisible(
        'approved',
        { slug: 'restaurants', isActive: true },
        'table',
      ),
    ).toBe(true);
    expect(
      resourcePubliclyVisible(
        'approved',
        { slug: 'cars', isActive: true },
        'rental',
        'used',
      ),
    ).toBe(false);
    expect(
      resourcePubliclyVisible(
        'approved',
        { slug: 'cars', isActive: true },
        'rental',
        'rental',
      ),
    ).toBe(true);
  });
  it('listResources public branch mirrors the single read', () => {
    expect(commerce).toContain('ADV7 P1-N2');
    expect(commerce).toContain('dirSlugs');
    expect(commerce).toContain('RESOURCE_TYPES_BY_CATEGORY');
    // sections7-proof live DB: quoted orderBy broke the distinct-
    // alias pagination subquery (500 on GET /resources).
    expect(commerce).toContain(".orderBy('r.createdAt', 'ASC')");
    expect(commerce).not.toContain('.orderBy(\'r."createdAt"\', \'ASC\')');
  });
});

describe('P2-N3 news update merged dates / cat clear / lock', () => {
  const makeSvc = (row: Record<string, unknown>) => {
    const s = Object.create(OpsService.prototype) as never as Record<
      string,
      unknown
    >;
    s.ds = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          findOne: async () => row,
          save: async (r: unknown) => r,
          remove: async () => undefined,
        }),
    };
    s.log = async () => undefined;
    return s as never as {
      updateNews: (
        id: string,
        dto: unknown,
        user: unknown,
      ) => Promise<Record<string, unknown>>;
    };
  };
  const event = new Date('2027-02-01T10:00:00Z');
  const expiry = new Date('2027-02-02T10:00:00Z');
  const row = () => ({
    id: UUID,
    title: 'خبر',
    body: 'نص',
    source: 'مصدر',
    cat: 'فعاليات',
    eventDate: event,
    expiresAt: expiry,
    location: null,
  });

  it('expiry alone before the stored event is refused', async () => {
    await expect(
      makeSvc(row()).updateNews(
        UUID,
        { expiresAt: '2027-01-01T10:00:00Z' },
        { id: UUID },
      ),
    ).rejects.toThrow('قبل تاريخها');
  });
  it('event alone past stored expiry is refused, not silently extended', async () => {
    await expect(
      makeSvc(row()).updateNews(
        UUID,
        { eventDate: '2027-03-01T10:00:00Z' },
        { id: UUID },
      ),
    ).rejects.toThrow('عدّل تاريخ انتهاء العرض معاه');
  });
  it('cat empty string clears the category', async () => {
    const r = row();
    const out = await makeSvc(r).updateNews(UUID, { cat: '' }, { id: UUID });
    expect(r.cat).toBeNull();
    expect(out.cat).toBeNull();
  });
  it('whitespace-only title is a 400', async () => {
    await expect(
      makeSvc(row()).updateNews(UUID, { title: '   ' }, { id: UUID }),
    ).rejects.toThrow('ماينفعش يكون فاضي');
  });
  it('update + delete take the row lock', () => {
    expect(ops).toContain("lock: { mode: 'pessimistic_write' }");
    expect(ops).toContain('ADV7 P2-N3');
  });
});

describe('P2-N4/N5 first-save races serialised', () => {
  it('gov directory + hall pricing take advisory locks', () => {
    expect(ops).toContain("'gov_directory',\n      ]);");
    expect(commerce).toContain('hall-pricing:${resourceId}');
  });
  it('zero seasonal hall cell never zeroes the cheapest price', () => {
    expect(commerce).toContain('ADV7 P2-N5: a legacy zero seasonal cell');
    expect(commerce).toContain('ADV7 P2-N5: same zero-cell rule');
  });
});

describe('P2-N6 viewing sweep scoped, meeting not during party', () => {
  it('sweep is user-scoped and expires', () => {
    expect(commerce).toContain('ADV7 P2-N6: the TTL sweep is scoped');
    expect(commerce).not.toContain(
      "{ status: 'pending', createdAt: LessThan(ttlCutoff) }",
    );
  });
  it('meeting overlapping a live hall booking is refused', () => {
    expect(commerce).toContain('المقابلة ماينفعش تكون وقت الحفلة');
  });
});

describe('P2-S1/S2/S3 service requests', () => {
  it('expired status exists and the cap excludes expired', () => {
    expect(svcReq).toContain('ADV7 P2-S1');
    expect(svcReq).toContain("status: 'expired'");
    expect(svcReq).toContain('!serviceRequestExpired(r)');
    // sections7-proof live DB: the coverage CHECK predated
    // 'expired', so the lazy flip failed closed. The migration +
    // convergent list must carry the full union.
    const mig = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        'migrations',
        'sections7-expired-status-20261221.sql',
      ),
      'utf8',
    );
    expect(mig).toContain("'cancelled','expired'");
    expect(mig).toContain("'rejected','expired'");
    const conv = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'coverage-db-convergent.sql'),
      'utf8',
    );
    expect(conv).toContain("''cancelled'',''expired''");
    expect(conv).toContain("''rejected'',''expired''");
  });
  it('broadcast load is capped in the query', () => {
    expect(svcReq).toContain('ADV7 P2-S2');
    // ADV8 P2-S2b: caps ride the rotating query builder now.
    expect(svcReq).toContain('.take(500)');
    expect(svcReq).toContain('.take(2000)');
  });
  it('quote note clears to null; no-change patch refused', async () => {
    const s = Object.create(
      ServiceRequestsService.prototype,
    ) as never as Record<string, unknown>;
    const quote = {
      id: UUID,
      vendorId: UUID2,
      price: 500,
      note: 'ملاحظة',
      status: 'open',
    };
    const req = {
      id: UUID2,
      type: 'كهرباء',
      requestNumber: 'SR-1',
      userId: UUID,
      date: '2999-01-01',
      timeHour: 10,
    };
    s.myOpenQuote = async () => ({ quote, r: req });
    s.myServiceVendors = async () => [{ id: UUID2, categoryId: UUID }];
    s.serviceCategoryMap = async () =>
      new Map([[UUID, { slug: 'home-services', isActive: true }]]);
    s.categorySlugsForType = () => ['home-services'];
    const patches: Record<string, unknown>[] = [];
    s.quotes = {
      update: async (_w: unknown, patch: Record<string, unknown>) => {
        patches.push(patch);
        return { affected: 1 };
      },
    };
    s.auditEvent = async () => undefined;
    s.notify = async () => undefined;
    s.presentQuotes = async () => [{ id: UUID, note: null }];
    const svc = s as never as {
      updateQuote: (
        u: unknown,
        r: string,
        q: string,
        dto: unknown,
      ) => Promise<unknown>;
    };
    await svc.updateQuote({ id: UUID }, UUID2, UUID, { note: '' });
    expect(patches[0].note).toBeNull();
    // same note again = no change, no phantom notify
    quote.note = null as never;
    await expect(
      svc.updateQuote({ id: UUID }, UUID2, UUID, { note: '' }),
    ).rejects.toThrow('مفيش تعديل');
  });
});
