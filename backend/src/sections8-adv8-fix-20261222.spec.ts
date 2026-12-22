/* eslint-disable @typescript-eslint/require-await -- test fakes */
// adv8-sections fix (2026-12-22) — P1-N1b + P2-F2b/B2b/B3b/E1b/
// N6b/S1b/S2b/S3b/X1 regressions. Behavioural where a fake can reach
// the code; source pins for SQL/frontend shapes (real Postgres /
// browser: NOT RUN here).
import * as fs from 'fs';
import * as path from 'path';
import { validate } from 'class-validator';
import { hasReservedOfficialName } from './news-events-extra';
import { proposeSequentialMoves } from './clinic-scheduling';
import {
  CommerceService,
  CreateBookingDto,
  packageSessionIdempotencyKey,
} from './commerce/commerce.module';
import {
  ServiceRequestsService,
  presentedServiceRequestStatus,
  serviceQuoteExpired,
} from './service-requests/service-requests.module';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = read('commerce/commerce.module.ts');
const svcReq = read('service-requests/service-requests.module.ts');
const frontend = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const UUID3 = '33333333-3333-4333-8333-333333333333';
const futureDate = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('P1-N1b reserved official name spellings', () => {
  it.each([
    'مجلس المدينة — ديرب نجم',
    'المحافظة',
    'محافظة الشرقية',
    'الحكومة',
    'الشرطة',
    'قسم الشرطة',
    'بالحكومة المصرية',
    'الوحدة المحلية',
    'رئاسة المركز والمدينة',
    'Ministry of Health Diarb Negm',
    'City Council',
    'Diarb Negm Police Station',
    'وزارة الصحة',
  ])('reserved: %s', (name) => {
    expect(hasReservedOfficialName(name)).toBe(true);
  });
  it.each(['مطعم الشيف', 'صالون النور', 'مكتبة المدينة', 'شركة النور'])(
    'not reserved: %s',
    (name) => {
      expect(hasReservedOfficialName(name)).toBe(false);
    },
  );
});

describe('P2-F2b guests DTO cap matches seats cap', () => {
  it('35 guests validate, 101 do not', async () => {
    const ok = Object.assign(new CreateBookingDto(), {
      resourceId: UUID,
      date: futureDate(1),
      startTime: '12:00',
      paymentMethod: 'wallet',
      guests: 35,
    });
    expect(await validate(ok)).toHaveLength(0);
    const bad = Object.assign(new CreateBookingDto(), { ...ok, guests: 101 });
    const errors = await validate(bad);
    expect(errors.some((e) => e.property === 'guests')).toBe(true);
  });
  it('frontend typed guests checked against seats before deposit', () => {
    expect(frontend).toContain('ADV8 P2-F2b');
    expect(frontend).toContain('av.seats');
  });
});

describe('P2-B2b slotFull anchored + closed days + frontend consumption', () => {
  it('server anchors grid at workingHours.from and closes closed slots', () => {
    expect(commerce).toContain('ADV8 P2-B2b');
    expect(commerce).toContain('_slotAnchor % _slotMins');
    expect(commerce).toContain('_slotClosedAt(m) || _slotFullAt(m)');
    // The vendor-closure call is multi-line in source; pin the whole
    // call (guard + every argument + `.ok`) across line breaks instead
    // of one literal line. vendorSlotAvailable's own behaviour
    // (closed day/hours/overnight) is proven behaviourally in
    // open-now.spec.ts; this pins its wiring into _slotClosedAt.
    expect(commerce).toMatch(
      /_availVendor &&\s*!vendorSlotAvailable\(\s*_availVendor,\s*date,\s*hhmmOf\(m\),\s*hhmmOf\(m \+ _slotMins\),\s*\)\.ok/,
    );
  });
  it('frontend consumes slotFull/priceBySlot/bookedSlotTimes', () => {
    expect(frontend).toContain('av.slotFull');
    expect(frontend).toContain('av.priceBySlot');
    expect(frontend).toContain('bookedSlotTimes');
    expect(frontend).toContain('c.slotFull[startTimeStr]');
  });
});

describe('P2-B3b workingDays=[] in emergency proposals', () => {
  const absence = {
    id: 'w1',
    startsAt: `${futureDate(1)}T00:00:00.000Z`,
    endsAt: `${futureDate(1)}T06:00:00.000Z`,
    reason: null,
    createdBy: UUID,
    createdAt: new Date().toISOString(),
  } as never;
  it('empty list proposes (every day), not null', () => {
    const out = proposeSequentialMoves({
      affected: [
        { id: 'b1', date: futureDate(1), startTime: '10:00', durationMins: 30 },
      ],
      existing: [],
      absence,
      workingFrom: '09:00',
      workingTo: '22:00',
      slotMinutes: 30,
      workingDays: [],
      daysOff: [],
    });
    expect(out[0]).not.toBeNull();
  });
  it('commerce passes resource workingDays/daysOff for non-doctors', () => {
    expect(commerce).toContain('ADV8 P2-B3b');
    expect(commerce).toContain('saved.workingDays?.length');
    expect(commerce).toContain('saved.daysOff ?? []');
  });
});

describe('P2-E1b package session key derivation', () => {
  it('long keys sharing a 120-char prefix no longer collide', () => {
    const prefix = 'k'.repeat(120);
    const a = packageSessionIdempotencyKey(`${prefix}aaaa`, 0);
    const b = packageSessionIdempotencyKey(`${prefix}bbbb`, 0);
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(128);
    expect(packageSessionIdempotencyKey(`${prefix}aaaa`, 1)).not.toBe(a);
  });
  it('short keys keep the historical shape (replay compat)', () => {
    expect(packageSessionIdempotencyKey('order-key-123', 2)).toBe(
      'order-key-123:s2',
    );
  });
});

describe('P2-N6b meeting reschedule re-runs creation gates', () => {
  const makeSvc = (party: unknown[]) => {
    const s = Object.create(CommerceService.prototype) as never as Record<
      string,
      unknown
    >;
    const vr = {
      id: UUID,
      userId: UUID3,
      vendorId: UUID2,
      resourceId: UUID3,
      purpose: 'meeting',
      status: 'confirmed',
      date: futureDate(5),
      startTime: '10:00',
      endTime: '11:00',
      notes: null,
    };
    s.viewingRequests = { findOne: async () => vr };
    s.vendors = {
      findOne: async () => ({ id: UUID2, ownerId: UUID, nameAr: 'قاعة النور' }),
    };
    s.viewingHours = { findOne: async () => ({ slotMinutes: 60 }) };
    s.resources = {
      findOne: async () => ({ id: UUID3, type: 'hall', vendorId: UUID2 }),
    };
    s.bookings = {
      findOne: async () => ({ id: UUID, date: futureDate(20) }),
      find: async () => party,
    };
    s.teamMemberHasPerm = async () => false;
    return s as never as {
      rescheduleViewingRequest: (
        u: unknown,
        id: string,
        dto: unknown,
      ) => Promise<unknown>;
    };
  };
  const user = { id: UUID, role: 'vendor' };
  it('22:00 start (ends 23:00) refused', async () => {
    await expect(
      makeSvc([]).rescheduleViewingRequest(user, UUID, {
        date: futureDate(6),
        startTime: '22:00',
      }),
    ).rejects.toThrow('09:00');
  });
  it('off-grid start refused', async () => {
    await expect(
      makeSvc([]).rescheduleViewingRequest(user, UUID, {
        date: futureDate(6),
        startTime: '10:30',
      }),
    ).rejects.toThrow('كل 60 دقيقة');
  });
  it('moving into the booked party refused', async () => {
    await expect(
      makeSvc([
        {
          startTime: '18:00',
          endTime: '23:00',
          hoursCount: 5,
          status: 'confirmed',
        },
      ]).rescheduleViewingRequest(user, UUID, {
        date: futureDate(6),
        startTime: '19:00',
      }),
    ).rejects.toThrow('وقت الحفلة');
  });
});

describe('P2-S1b/S2b/S3b service requests', () => {
  it('stale open presents expired; live open stays open', () => {
    expect(
      presentedServiceRequestStatus({
        status: 'open',
        date: '2020-01-01',
        timeHour: 10,
      }),
    ).toBe('expired');
    expect(
      presentedServiceRequestStatus({
        status: 'open',
        date: futureDate(3),
        timeHour: 10,
      }),
    ).toBe('open');
    expect(svcReq).toContain("r.status = 'open' AND (r.date > :today");
  });
  it('broadcast rotates per request and type-matches in SQL', () => {
    expect(svcReq).toContain('ADV8 P2-S2b');
    expect(svcReq).toContain('md5(v.id::text || :seed)');
    expect(svcReq).toContain('md5(p.id::text || :seed)');
    expect(svcReq).toContain('ILIKE :typeLike');
    expect(svcReq).not.toContain("order: { createdAt: 'ASC', id: 'ASC' }");
  });
  it('quote expiry helper', () => {
    expect(
      serviceQuoteExpired({ createdAt: new Date(Date.now() - 8 * 86400000) }),
    ).toBe(true);
    expect(serviceQuoteExpired({ createdAt: new Date() })).toBe(false);
  });
  it('withdrawn quote replay is a 409, not success', async () => {
    const s = Object.create(
      ServiceRequestsService.prototype,
    ) as never as Record<string, unknown>;
    s.requests = {
      findOne: async () => ({
        id: UUID,
        userId: UUID3,
        status: 'open',
        date: futureDate(2),
        timeHour: 10,
        type: 'كهرباء',
      }),
    };
    s.products = {
      findOne: async () => ({ id: UUID2, vendorId: UUID2, kind: 'service' }),
    };
    s.myServiceVendors = async () => [{ id: UUID2 }];
    s.quotes = {
      findOne: async () => ({
        id: UUID3,
        requestId: UUID,
        productId: UUID2,
        vendorId: UUID2,
        price: 500,
        note: null,
        status: 'withdrawn',
        createdAt: new Date(),
      }),
    };
    await expect(
      (
        s as never as {
          submitQuote: (u: unknown, r: string, d: unknown) => Promise<unknown>;
        }
      ).submitQuote({ id: UUID }, UUID, {
        productId: UUID2,
        price: 500,
        idempotencyKey: 'quote-key-123',
      }),
    ).rejects.toThrow('اتسحب أو انتهى');
  });
  it('expired quote cannot be edited (no customer notice)', async () => {
    const s = Object.create(
      ServiceRequestsService.prototype,
    ) as never as Record<string, unknown>;
    s.myOpenQuote = async () => ({
      quote: {
        id: UUID,
        vendorId: UUID2,
        price: 500,
        note: null,
        status: 'open',
        createdAt: new Date(Date.now() - 8 * 86400000),
      },
      r: { id: UUID2, type: 'كهرباء', date: futureDate(2), timeHour: 10 },
    });
    let notified = false;
    s.notify = async () => {
      notified = true;
    };
    await expect(
      (
        s as never as {
          updateQuote: (
            u: unknown,
            r: string,
            q: string,
            d: unknown,
          ) => Promise<unknown>;
        }
      ).updateQuote({ id: UUID }, UUID2, UUID, { price: 600 }),
    ).rejects.toThrow('انتهت صلاحيته');
    expect(notified).toBe(false);
  });
});

describe('P2-X1 waitlist gates', () => {
  const makeSvc = (slug: string, resource: Record<string, unknown>) => {
    const s = Object.create(CommerceService.prototype) as never as Record<
      string,
      unknown
    >;
    s.config = { findOne: async () => null };
    s.vendors = {
      findOne: async () => ({
        id: UUID2,
        ownerId: UUID3,
        status: 'approved',
        categoryId: UUID3,
        carsKind: null,
        workingHours: null,
        workingDays: null,
      }),
    };
    s.categories = {
      findOne: async () => ({ id: UUID3, slug, isActive: true }),
    };
    s.resources = { findOne: async () => resource };
    s.products = { findOne: async () => null };
    return s as never as {
      joinBookingWaitlist: (u: unknown, d: unknown) => Promise<unknown>;
    };
  };
  const user = { id: UUID, role: 'customer' };
  const base = {
    vendorId: UUID2,
    resourceId: UUID3,
    date: futureDate(2),
    startTime: '12:00',
    durationMinutes: 60,
  };
  it('disguised salon chair under a restaurant refused', async () => {
    await expect(
      makeSvc('restaurants', {
        id: UUID3,
        vendorId: UUID2,
        type: 'salon',
        isActive: true,
        workingHours: { from: '10:00', to: '22:00', slotMinutes: 30 },
      }).joinBookingWaitlist(user, base),
    ).rejects.toThrow('مش من أنواع قسم النشاط');
  });
  it('table wait without guests / over seats refused', async () => {
    const svc = () =>
      makeSvc('restaurants', {
        id: UUID3,
        vendorId: UUID2,
        type: 'table',
        isActive: true,
        seats: 4,
        workingHours: null,
      });
    await expect(svc().joinBookingWaitlist(user, base)).rejects.toThrow(
      'عدد الأشخاص إجباري لانتظار الطاولة',
    );
    await expect(
      svc().joinBookingWaitlist(user, { ...base, guests: 30 }),
    ).rejects.toThrow('سعة الطاولة');
  });
  it('lesson wait off the hour refused', async () => {
    await expect(
      makeSvc('education', {
        id: UUID3,
        vendorId: UUID2,
        type: 'lesson',
        isActive: true,
        workingHours: null,
      }).joinBookingWaitlist(user, { ...base, startTime: '12:30' }),
    ).rejects.toThrow('الساعة الكاملة');
  });
  it('salon wait off its anchored grid refused', async () => {
    await expect(
      makeSvc('shops', {
        id: UUID3,
        vendorId: UUID2,
        type: 'salon',
        isActive: true,
        workingHours: { from: '10:15', to: '22:00', slotMinutes: 30 },
        workingDays: null,
        daysOff: [],
      }).joinBookingWaitlist(user, { ...base, startTime: '12:00' }),
    ).rejects.toThrow('شبكة 30 دقيقة');
  });
});
