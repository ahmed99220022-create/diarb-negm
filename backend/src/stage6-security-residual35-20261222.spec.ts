// Stage6 security residual notes 3+5 (2026-12-22) — synthetic unit
// proof, fake repos only, no DB boot.
//  3) listOrderReviews was public by orderId (UUID): full customer
//     name + comment + timestamps for anyone holding the id, and a
//     200/404 existence oracle for open-request orders. Party-only
//     now (order customer / rated courier / platform owner), the
//     same 404 as an unknown order for everyone else.
//  5) Rate-limit sweep: (a) FixedWindowLimiter shared one
//     lastSweepAt between the 60s periodic sweep and the capacity
//     sweep, so a periodic sweep blocked capacity recycling for up
//     to 1s and the rejection lied Retry-After=full window;
//     (b) rateLimitMapAdmits at EXACTLY cap never swept (prune
//     no-ops at size<=cap), so once a map filled, new keys were
//     refused forever even after every entry expired — and the
//     forced sweep rescanned the whole map per new-key request;
//     (c) claimOnce rescanned its whole claims map per call at cap;
//     (d) Redis/DB limiter fallbackKeys grew without bound during
//     an outage (rotating keys never released).
import { readFileSync } from 'fs';
import { join } from 'path';
import type { DataSource, Repository } from 'typeorm';
import { ReviewsService } from './reviews/reviews.module';
import type { PushService } from './push/push.module';
import type {
  AuditLog,
  Booking,
  Delivery,
  Notification,
  Order,
  Review,
  User,
  Vendor,
} from './entities';
import {
  FixedWindowLimiter,
  rateLimitMapAdmits,
} from './rate-limit-window';
import {
  InProcessSharedLimiter,
  RedisSharedLimiter,
} from './scale/shared-limiter';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = 'cust-1';
const COURIER_USER = 'courier-user-1';
const OWNER_EMAIL = 'ahmed99220022@gmail.com';

function makeReviewsSvc() {
  const usersById: Record<string, Record<string, unknown>> = {
    [CUSTOMER]: {
      id: CUSTOMER,
      role: 'customer',
      email: 'c@example.test',
      fullName: 'عميل كامل الاسم',
    },
    [COURIER_USER]: {
      id: COURIER_USER,
      role: 'courier',
      email: 'k@example.test',
      fullName: 'مندوب',
    },
    'owner-1': {
      id: 'owner-1',
      role: 'admin',
      email: OWNER_EMAIL,
      fullName: 'المالك',
    },
    'admin-2': {
      id: 'admin-2',
      role: 'admin',
      email: 'second@example.test',
      fullName: 'أدمن ثانٍ',
    },
    'stranger-1': {
      id: 'stranger-1',
      role: 'customer',
      email: 's@example.test',
      fullName: 'غريب',
    },
  };
  const repos = {
    reviews: {
      find: jest.fn().mockResolvedValue([
        {
          id: 'rev-1',
          userId: CUSTOMER,
          vendorId: null,
          courierId: 'courier-1',
          orderId: ORDER_ID,
          stars: 5,
          comment: 'وصل بسرعة',
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
      ]),
    },
    users: {
      findOne: jest.fn(
        (arg: { where: { id: string } }) =>
          Promise.resolve(usersById[arg.where.id] ?? null),
      ),
      findBy: jest.fn().mockResolvedValue([usersById[CUSTOMER]]),
    },
    vendors: {},
    orders: {
      findOne: jest.fn().mockResolvedValue({
        id: ORDER_ID,
        userId: CUSTOMER,
        isOpenRequest: true,
        status: 'delivered',
      }),
    },
    bookings: {},
    audit: {},
    deliveries: {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'del-1', courierId: 'courier-1' }),
    },
  };
  const courierRepo = {
    findOne: jest
      .fn()
      .mockResolvedValue({ id: 'courier-1', userId: COURIER_USER }),
  };
  const svc = new ReviewsService(
    {} as unknown as PushService,
    repos.reviews as unknown as Repository<Review>,
    repos.users as unknown as Repository<User>,
    repos.vendors as unknown as Repository<Vendor>,
    repos.orders as unknown as Repository<Order>,
    repos.bookings as unknown as Repository<Booking>,
    repos.audit as unknown as Repository<AuditLog>,
    {} as unknown as Repository<Notification>,
    repos.deliveries as unknown as Repository<Delivery>,
    { getRepository: () => courierRepo } as unknown as DataSource,
  );
  return svc;
}

describe('note 3: listOrderReviews is party-only', () => {
  it('guest (no viewer) gets the unknown-order 404, no name/comment', async () => {
    const svc = makeReviewsSvc();
    await expect(svc.listOrderReviews(ORDER_ID)).rejects.toThrow(
      'الطلب غير موجود',
    );
    await expect(svc.listOrderReviews(ORDER_ID, null)).rejects.toThrow(
      'الطلب غير موجود',
    );
    await expect(svc.listOrderReviews(ORDER_ID, '')).rejects.toThrow(
      'الطلب غير موجود',
    );
  });

  it('a stranger and a second admin are off-party: same 404', async () => {
    const svc = makeReviewsSvc();
    await expect(
      svc.listOrderReviews(ORDER_ID, 'stranger-1'),
    ).rejects.toThrow('الطلب غير موجود');
    await expect(svc.listOrderReviews(ORDER_ID, 'admin-2')).rejects.toThrow(
      'الطلب غير موجود',
    );
  });

  it('customer, rated courier and platform owner keep the shape', async () => {
    const svc = makeReviewsSvc();
    for (const viewer of [CUSTOMER, COURIER_USER, 'owner-1']) {
      const out = await svc.listOrderReviews(ORDER_ID, viewer);
      expect(out.orderId).toBe(ORDER_ID);
      expect(out.reviews).toHaveLength(1);
      expect(out.reviews[0].stars).toBe(5);
      // Presenter stays safe-by-default: no order/courier ids ride
      // along even for a party (author response opts in elsewhere).
      expect(out.reviews[0]).not.toHaveProperty('courierId');
      expect(out.reviews[0]).not.toHaveProperty('orderId');
    }
  });

  it('controller reads the viewer through OptionalJwtGuard', () => {
    const src = readFileSync(
      join(__dirname, 'reviews', 'reviews.module.ts'),
      'utf8',
    );
    expect(src).toContain('@UseGuards(OptionalJwtGuard)');
    expect(src).toContain('listOrderReviews(orderId, u?.id ?? null)');
  });
});

describe('note 5: rate-limit sweep', () => {
  afterEach(() => jest.restoreAllMocks());

  it('periodic sweep does not block the capacity sweep (note 5)', () => {
    const lim = new FixedWindowLimiter(2);
    expect(lim.hit('a', 5, 60_000, 1000)).toBe(true);
    expect(lim.hit('b', 5, 60_000, 1000)).toBe(true);
    // t=61s: existing key rolls (this hit also runs the 60s
    // periodic sweep); b's window has ended, so at cap b is
    // sacrificable and a NEW key must recycle immediately, not
    // wait out a shared-timestamp throttle.
    expect(lim.hit('a', 5, 60_000, 61_000)).toBe(true);
    expect(lim.hit('c', 5, 60_000, 61_000)).toBe(true);
    expect(lim.size).toBe(2);
  });

  it('capacity rejection Retry-After is the real recycle time', () => {
    const lim = new FixedWindowLimiter(2);
    lim.hit('a', 5, 60_000, 1000);
    lim.hit('b', 5, 60_000, 1000);
    const first = lim.hitWithRetry('c', 5, 60_000, 1000);
    expect(first.allowed).toBe(false);
    const later = lim.hitWithRetry('d', 5, 60_000, 1100);
    expect(later.allowed).toBe(false);
    // Earliest bucket ends at 61_000; at t=1100 that is 59_900ms,
    // not a blind full window.
    expect(later.retryAfterMs).toBe(59_900);
  });

  it('admits at exactly cap sweeps expired (no permanent refusal) and throttles rescans', () => {
    let now = 100_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const m = new Map<string, number>([
      ['x', 1],
      ['y', 2],
    ]);
    let expired = false;
    const isExpired = jest.fn(() => expired);
    // At cap, nothing expired: refused, one scan.
    expect(rateLimitMapAdmits(m, 'new', isExpired, 2)).toBe(false);
    expect(isExpired).toHaveBeenCalledTimes(2);
    // Entries expire 100ms later: still throttled (no per-request
    // full rescan under a new-key flood), refusal is bounded.
    expired = true;
    now += 100;
    expect(rateLimitMapAdmits(m, 'new', isExpired, 2)).toBe(false);
    expect(isExpired).toHaveBeenCalledTimes(2);
    // After the sweep interval the expired entries recycle.
    now += 1000;
    expect(rateLimitMapAdmits(m, 'new', isExpired, 2)).toBe(true);
    expect(m.size).toBe(0);
  });

  it('shared limiter: new key admitted after the map filled and expired', async () => {
    let now = 0;
    const lim = new InProcessSharedLimiter(() => now);
    for (let i = 0; i < 10_000; i++)
      expect(await lim.reserve(`k${i}`, 5, 1000)).toBe(true);
    // Full of live entries: a rotated new key fails closed.
    expect(await lim.reserve('rotated', 5, 1000)).toBe(false);
    // Everything expires; after the sweep interval a new key must
    // be admitted again (before the fix: refused forever).
    now += 2500;
    expect(await lim.reserve('rotated', 5, 1000)).toBe(true);
  });

  it('claimOnce at cap scans at most once a second, then recycles', async () => {
    let now = 0;
    const lim = new InProcessSharedLimiter(() => now);
    for (let i = 0; i < 10_000; i++)
      expect(await lim.claimOnce(`c${i}`, 1000)).toBe(true);
    now = 900; // full, nothing expired yet: scan, refuse
    expect(await lim.claimOnce('new', 1000)).toBe(false);
    now = 1001; // expired, but inside the sweep throttle: bounded refusal
    expect(await lim.claimOnce('new', 1000)).toBe(false);
    now = 2000; // throttle over: expired claims recycle
    expect(await lim.claimOnce('new', 1000)).toBe(true);
  });

  it('redis-outage fallbackKeys are bounded (rotating keys)', async () => {
    const lim = new RedisSharedLimiter({
      command: () => Promise.reject(new Error('redis down')),
    });
    // Window 1ms: fallback entries expire almost at once and
    // recycle, so only the fallbackKeys set could grow unbounded.
    for (let i = 0; i < 10_000; i++)
      expect(await lim.reserve(`r${i}`, 5, 1)).toBe(true);
    await new Promise((r) => setTimeout(r, 1200));
    // A brand-new key during the outage is refused fail-closed
    // rather than tracked forever; a tracked key still works.
    expect(await lim.reserve('one-too-many', 5, 1)).toBe(false);
    expect(await lim.reserve('r0', 5, 60_000)).toBe(true);
  }, 30_000);
});
