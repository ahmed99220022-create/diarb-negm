// Final-audit W5 (§10 item 3 / 4.17) — unit tests for the owner-triggered
// rating recompute (recomputeVendorRating + recomputeVendorRatingForOwner
// in reviews.module.ts). Fake repos only — no DB boot (house rule for
// unit specs). Proves the stale-aggregate correction the jest e2e spec
// cannot reach (no API writes a stale aggregate): a stored 4.6 with
// zero reviews recomputes to 0/0, and one 5-star review recomputes to
// 5/1. The owner gate and the audit row are covered here too.
import type { DataSource, Repository } from 'typeorm';
import { ReviewsService } from './reviews.module';
import type { PushService } from '../push/push.module';
import type { AuthedUser } from '../common';
import type {
  AuditLog,
  Booking,
  Delivery,
  Notification,
  Order,
  Review,
  User,
  Vendor,
} from '../entities';

type VendorRow = {
  id: string;
  nameAr: string;
  ratingAvg: number;
  ratingCount: number;
};

type AuditRow = {
  action: string;
  resourceId: string;
  details: {
    before: { ratingAvg: number; ratingCount: number };
    after: { ratingAvg: number; ratingCount: number };
  };
};

const authed = (id: string, role: AuthedUser['role']): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role,
});

function makeSvc(opts: {
  role?: string;
  vendor?: VendorRow | null;
  reviewAgg?: { count: string; avg: string };
  dsQuery?: jest.Mock;
}) {
  const vendorUpdate = jest.fn().mockResolvedValue(undefined);
  const auditSave = jest
    .fn<Promise<AuditRow>, [AuditRow]>()
    .mockImplementation((x) => Promise.resolve(x));
  const qb = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawOne: jest
      .fn()
      .mockResolvedValue(opts.reviewAgg ?? { count: '0', avg: '0' }),
  };
  const repos = {
    reviews: { createQueryBuilder: jest.fn().mockReturnValue(qb) },
    users: {
      count: jest.fn().mockResolvedValue(0),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest
        .fn()
        .mockResolvedValue(
          opts.role === undefined
            ? null
            : { id: 'admin-1', role: opts.role, fullName: 'مالك المنصة' },
        ),
    },
    vendors: {
      findOne: jest.fn().mockResolvedValue(opts.vendor ?? null),
      update: vendorUpdate,
    },
    orders: {},
    bookings: {},
    // «اطلب أي حاجة»: مستودع التوصيلات لتقييم المندوب (submitCourierReview).
    deliveries: { findOne: jest.fn().mockResolvedValue(null) },
    audit: {
      create: jest
        .fn<AuditRow, [AuditRow]>()
        .mockImplementation((x) => ({ ...x })),
      save: auditSave,
    },
  };
  const svc = new ReviewsService(
    {} as unknown as PushService, // F32: PushService first (notify best-efforts the push)
    repos.reviews as unknown as Repository<Review>,
    repos.users as unknown as Repository<User>,
    repos.vendors as unknown as Repository<Vendor>,
    repos.orders as unknown as Repository<Order>,
    repos.bookings as unknown as Repository<Booking>,
    repos.audit as unknown as Repository<AuditLog>,
    {} as unknown as Repository<Notification>, // F32: notifications repo (submitReview notify)
    repos.deliveries as unknown as Repository<Delivery>, // order-anything: deliveries repo
    {
      getRepository: () => repos.users,
      ...(opts.dsQuery ? { query: opts.dsQuery } : {}),
    } as unknown as DataSource, // ds (تفويض كامل)
  );
  return { svc, repos, qb, vendorUpdate, auditSave };
}

const ADMIN = authed('admin-1', 'admin');
const VENDOR = {
  id: '11111111-1111-1111-1111-111111111111',
  nameAr: 'أزياء الأميرة',
  ratingAvg: 4.6,
  ratingCount: 0,
};

describe('recomputeVendorRating (W5 §10 item 3)', () => {
  it('stale 4.6 with zero reviews recomputes to 0/0', async () => {
    const { svc, vendorUpdate } = makeSvc({
      reviewAgg: { count: '0', avg: '0' },
    });
    const r = await svc.recomputeVendorRating(VENDOR.id);
    expect(r).toEqual({ ratingAvg: 0, ratingCount: 0 });
    expect(vendorUpdate).toHaveBeenCalledWith(
      { id: VENDOR.id },
      { ratingCount: 0, ratingAvg: 0 },
    );
  });

  it('one 5-star review recomputes to 5/1', async () => {
    const { svc, vendorUpdate } = makeSvc({
      reviewAgg: { count: '1', avg: '5' },
    });
    const r = await svc.recomputeVendorRating(VENDOR.id);
    expect(r).toEqual({ ratingAvg: 5, ratingCount: 1 });
    expect(vendorUpdate).toHaveBeenCalledWith(
      { id: VENDOR.id },
      { ratingCount: 1, ratingAvg: 5 },
    );
  });

  it('UPDATE..RETURNING tuple [rows, affected] is unwrapped (not 0/0)', async () => {
    // Regression (e2e-rest ratingAvg candidate): TypeORM ds.query
    // returns [rows, affectedCount] for UPDATE..RETURNING; reading
    // rows[0] off the tuple made every submit/recompute response
    // ratingAvg/ratingCount 0 while the vendor row was correct.
    const dsQuery = jest
      .fn()
      .mockResolvedValue([[{ ratingCount: 1, ratingAvg: '5.00' }], 1]);
    const { svc } = makeSvc({ dsQuery });
    const r = await svc.recomputeVendorRating(VENDOR.id);
    expect(r).toEqual({ ratingAvg: 5, ratingCount: 1 });
  });

  it('average is rounded to two decimals', async () => {
    const { svc } = makeSvc({ reviewAgg: { count: '3', avg: '4.6666666667' } });
    const r = await svc.recomputeVendorRating(VENDOR.id);
    expect(r.ratingAvg).toBe(4.67);
    expect(r.ratingCount).toBe(3);
  });
});

describe('recomputeVendorRatingForOwner (W5 §10 item 3)', () => {
  it('owner recompute returns the true values and audit-logs before/after', async () => {
    const { svc, auditSave } = makeSvc({
      role: 'admin',
      vendor: VENDOR,
      reviewAgg: { count: '0', avg: '0' },
    });
    const r = await svc.recomputeVendorRatingForOwner(ADMIN, VENDOR.id);
    expect(r).toEqual({ vendorId: VENDOR.id, ratingAvg: 0, ratingCount: 0 });
    expect(auditSave).toHaveBeenCalledTimes(1);
    const row = auditSave.mock.calls[0][0];
    expect(row.action).toBe('rating.recomputed');
    expect(row.resourceId).toBe(VENDOR.id);
    expect(row.details.before).toEqual({ ratingAvg: 4.6, ratingCount: 0 });
    expect(row.details.after).toEqual({ ratingAvg: 0, ratingCount: 0 });
  });

  it('non-owner is refused (403)', async () => {
    const { svc } = makeSvc({ role: 'customer', vendor: VENDOR });
    await expect(
      svc.recomputeVendorRatingForOwner(authed('u-1', 'customer'), VENDOR.id),
    ).rejects.toThrow('الإجراء ده لمالك المنصة بس');
  });

  it('unknown vendor is 404', async () => {
    const { svc } = makeSvc({ role: 'admin', vendor: null });
    await expect(
      svc.recomputeVendorRatingForOwner(
        ADMIN,
        '22222222-2222-2222-2222-222222222222',
      ),
    ).rejects.toThrow('النشاط غير موجود');
  });

  it('non-UUID vendor id is 404, never a uuid cast', async () => {
    const { svc } = makeSvc({ role: 'admin', vendor: VENDOR });
    await expect(
      svc.recomputeVendorRatingForOwner(ADMIN, 'not-a-uuid'),
    ).rejects.toThrow('النشاط غير موجود');
  });
});
