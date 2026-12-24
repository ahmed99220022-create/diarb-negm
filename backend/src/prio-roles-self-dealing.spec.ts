// Roles & permissions audit completion (2026-12-15, base 7cde92f):
// self-dealing completion. Task C already barred a delegated holder
// from deciding his own commission/refund/report/terms/courier
// status, but the same delegated codes still decided the holder's
// OWN activity elsewhere: approving (or repointing to himself) his
// own vendor, creating an approved vendor for himself / naming
// himself recruiter, confirming his own subscription/commission
// receipts and cash payments, trial/fees/grace/freeze/reactivate/
// suspend/cancel on his own activity, creating/marking-paid his own
// settlement, and reviewing his own ad. The platform owner (DB role
// 'admin') stays exempt — he is the principal, not a delegate.
// All synthetic, in-memory fakes only.
import * as fs from 'fs';
import * as path from 'path';
import { CatalogService } from './catalog/catalog.module';
import { PeopleService } from './people/people.module';
import { OpsService } from './ops/ops.module';
import { SettlementsService } from './settlements/settlements.module';
import { CommerceService } from './commerce/commerce.module';
import type { DataSource } from 'typeorm';

const V = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const me = { id: ME, role: 'vendor', sid: 'sid-1' };

type Row = Record<string, unknown>;
type CatalogApi = {
  ds: unknown;
  assertOwnerById: () => Promise<undefined>;
  vendors: { findOne: unknown; save: jest.Mock };
  setVendorStatus: (...args: unknown[]) => Promise<unknown>;
};
type OpsApi = {
  ds: unknown;
  ads: { findOne: unknown; update: jest.Mock; save: jest.Mock };
  adPayments: unknown;
  vendors: unknown;
  isFreeListing: () => Promise<boolean>;
  log: () => Promise<undefined>;
  notify: () => Promise<undefined>;
  reviewAd: (...args: unknown[]) => Promise<unknown>;
};
type SettlementsApi = {
  ds: unknown;
  vendors: unknown;
  settlements: { findOne: unknown; update: jest.Mock };
  create: (...args: unknown[]) => Promise<unknown>;
  markPaid: (...args: unknown[]) => Promise<unknown>;
};
type PeopleApi = {
  ds: unknown;
  assertOwner: () => Promise<undefined>;
  vendors: unknown;
  subReceipts: unknown;
  confirmSubscriptionReceiptLocked: (...args: unknown[]) => Promise<unknown>;
  rejectSubscriptionReceiptLocked: (...args: unknown[]) => Promise<unknown>;
  markCommissionCashPaidLocked: (...args: unknown[]) => Promise<unknown>;
  reactivateVendorLocked: (...args: unknown[]) => Promise<unknown>;
  suspendVendor: (...args: unknown[]) => Promise<unknown>;
};

/** Fake DataSource: User repo answers the actor's DB role;
 *  ds.query answers a fresh step-up session row. */
function fakeDs(actorRole = 'vendor'): DataSource {
  // Owner identity = admin + owner email (2026-12-21 tightening);
  // a bare admin is a delegate for self-dealing purposes.
  process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';
  return {
    getRepository: () => ({
      findOne: () =>
        Promise.resolve({
          id: ME,
          role: actorRole,
          email:
            actorRole === 'admin' ? 'owner@example.test' : 'me@example.test',
        }),
    }),
    query: () =>
      Promise.resolve([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: null,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: actorRole,
        },
      ]),
  } as unknown as DataSource;
}

describe('self-dealing: catalog vendor approval', () => {
  function svc(ownerId: string) {
    const s = Object.create(CatalogService.prototype) as CatalogApi;
    s.ds = fakeDs();
    s.assertOwnerById = () => Promise.resolve(undefined);
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: V,
          ownerId,
          status: 'pending',
          categoryId: 'c1',
          nameAr: 'نشاطي',
        }),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    return s;
  }
  it('delegated vendors.approve holder cannot approve his OWN vendor', async () => {
    const s = svc(ME);
    await expect(
      s.setVendorStatus(V, 'approved', ME, undefined, undefined, {
        sid: 'sid-1',
      }),
    ).rejects.toThrow(/ماينفعش تقرّر في فلوسك أو حالتك/);
    expect(s.vendors.save).not.toHaveBeenCalled();
  });
  it('delegated holder cannot repoint another vendor to himself and approve it', async () => {
    const s = svc(OTHER);
    await expect(
      s.setVendorStatus(V, 'approved', ME, ME, undefined, { sid: 'sid-1' }),
    ).rejects.toThrow(/ماينفعش تقرّر في فلوسك أو حالتك/);
    expect(s.vendors.save).not.toHaveBeenCalled();
  });
});

describe('self-dealing: ops ad review', () => {
  function svc(ad: Row, vendorOwner: string | null, actorRole = 'vendor') {
    const s = Object.create(OpsService.prototype) as OpsApi;
    s.ds = fakeDs(actorRole);
    s.ads = {
      findOne: () => Promise.resolve({ ...ad }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    s.adPayments = {
      find: jest.fn(() => Promise.resolve([])),
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
      remove: jest.fn(() => Promise.resolve(undefined)),
    };
    s.vendors = {
      findOne: () =>
        Promise.resolve(
          vendorOwner
            ? { id: V, ownerId: vendorOwner, status: 'approved' }
            : null,
        ),
    };
    (s as Row).categories = { find: () => Promise.resolve([]) };
    (s as Row).users = { findOne: () => Promise.resolve(null) };
    (s as Row).isMergedAdsActivity = () => Promise.resolve(false);
    (s as Row).vendorPowersOn = () => true;
    s.isFreeListing = () => Promise.resolve(true);
    s.log = () => Promise.resolve(undefined);
    s.notify = () => Promise.resolve(undefined);
    return s;
  }
  const baseAd = {
    id: V,
    status: 'pending',
    paidAmount: null,
    receiptNumber: null,
    paymentStatus: 'unpaid',
    startsAt: null,
    endsAt: null,
    vendorId: V,
    titleAr: 'إعلاني',
    createdById: OTHER,
  };
  it('delegated ads.manage holder cannot approve his OWN listing', async () => {
    const s = svc({ ...baseAd, createdById: ME }, OTHER);
    await expect(s.reviewAd(V, me, 'approved')).rejects.toThrow(/ماينفعش تقرّر/);
    expect(s.ads.update).not.toHaveBeenCalled();
  });
  it('delegated ads.manage holder cannot approve his OWN activity campaign', async () => {
    const s = svc(baseAd, ME);
    await expect(s.reviewAd(V, me, 'approved')).rejects.toThrow(/ماينفعش تقرّر/);
    expect(s.ads.update).not.toHaveBeenCalled();
  });
  it('platform owner reviewing his own ad is exempt (principal, not delegate)', async () => {
    const s = svc({ ...baseAd, createdById: ME }, ME, 'admin');
    await s.reviewAd(V, { ...me, role: 'admin' }, 'approved');
    expect(s.ads.update).toHaveBeenCalled();
  });
});

describe('self-dealing: settlements', () => {
  function svc() {
    const s = Object.create(SettlementsService.prototype) as SettlementsApi;
    s.ds = fakeDs();
    s.vendors = {
      findOne: () => Promise.resolve({ id: V, ownerId: ME, nameAr: 'نشاطي' }),
    };
    s.settlements = {
      findOne: () =>
        Promise.resolve({
          id: V,
          vendorId: V,
          status: 'review',
          period: '2026-12',
        }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    return s;
  }
  it('delegated subscriptions.manage holder cannot create his OWN settlement', async () => {
    await expect(
      svc().create(me, { vendorId: V, period: '2026-12', net: 100 }),
    ).rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('... nor mark his OWN settlement paid', async () => {
    const s = svc();
    await expect(s.markPaid(V, me)).rejects.toThrow(/ماينفعش تقرّر/);
    expect(s.settlements.update).not.toHaveBeenCalled();
  });
});

describe('self-dealing: people subscription money setters', () => {
  function svc() {
    const s = Object.create(PeopleService.prototype) as PeopleApi;
    s.ds = fakeDs();
    s.assertOwner = () => Promise.resolve(undefined);
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: V,
          ownerId: ME,
          nameAr: 'نشاطي',
          status: 'approved',
        }),
    };
    s.subReceipts = {
      findOne: () =>
        Promise.resolve({
          id: V,
          vendorId: V,
          status: 'pending',
          kind: 'subscription',
          amount: 100,
        }),
    };
    return s;
  }
  it('cannot confirm his OWN subscription receipt', async () => {
    await expect(svc().confirmSubscriptionReceiptLocked(me, V)).rejects.toThrow(
      /ماينفعش تقرّر/,
    );
  });
  it('cannot reject his OWN subscription receipt', async () => {
    await expect(
      svc().rejectSubscriptionReceiptLocked(me, V, 'x'),
    ).rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('cannot record his OWN commission cash payment', async () => {
    await expect(svc().markCommissionCashPaidLocked(V, me, 50)).rejects.toThrow(
      /ماينفعش تقرّر/,
    );
  });
  it('cannot reactivate his OWN vendor', async () => {
    await expect(svc().reactivateVendorLocked(V, me)).rejects.toThrow(
      /ماينفعش تقرّر/,
    );
  });
  it('cannot suspend his OWN vendor via the delegated path', async () => {
    await expect(svc().suspendVendor(V, me)).rejects.toThrow(/ماينفعش تقرّر/);
  });
});

describe('self-dealing: patched-surface pins', () => {
  // Every patched decision point carries the audit marker comment;
  // dropping a check drops its marker and fails here.
  const count = (rel: string) =>
    (
      fs
        .readFileSync(path.join(__dirname, rel), 'utf8')
        .match(/roles audit 2026-12-15/g) ?? []
    ).length;
  it('catalog: create-by-owner, setVendorStatus, approveVendorJoin', () => {
    expect(count('catalog/catalog.module.ts')).toBeGreaterThanOrEqual(3);
  });
  it('people: 14 subscription/terms/status decision points', () => {
    expect(count('people/people.module.ts')).toBeGreaterThanOrEqual(14);
  });
  it('ops ad review + settlements create/markPaid', () => {
    expect(count('ops/ops.module.ts')).toBeGreaterThanOrEqual(1);
    expect(count('settlements/settlements.module.ts')).toBeGreaterThanOrEqual(
      2,
    );
  });
});

describe('self-dealing: direct refund (money review 2026-12-21)', () => {
  type CommerceApi = {
    ds: unknown;
    orders: unknown;
    bookings: unknown;
    vendors: unknown;
    vendorIdForBooking: () => Promise<string>;
    refundOrder: (...args: unknown[]) => Promise<unknown>;
    refundBooking: (...args: unknown[]) => Promise<unknown>;
  };
  function svc(customerId: string, vendorOwner: string) {
    const s = Object.create(CommerceService.prototype) as CommerceApi;
    const tx = jest.fn(() => Promise.reject(new Error('tx reached')));
    s.ds = { ...(fakeDs() as object), transaction: tx };
    s.orders = {
      findOne: () =>
        Promise.resolve({ id: V, userId: customerId, vendorId: V }),
    };
    s.bookings = {
      findOne: () =>
        Promise.resolve({
          id: V,
          userId: customerId,
          vendorId: V,
          paymentStatus: 'paid',
          bookingNumber: 'BK-1',
        }),
    };
    s.vendors = {
      findOne: () => Promise.resolve({ id: V, ownerId: vendorOwner }),
    };
    s.vendorIdForBooking = () => Promise.resolve(V);
    return { s, tx };
  }
  it('delegated refunds.execute holder cannot refund his OWN order', async () => {
    const { s, tx } = svc(ME, OTHER);
    await expect(s.refundOrder(V, me, undefined, 'سبب اختبار')).rejects.toThrow(
      /ماينفعش تقرّر/,
    );
    expect(tx).not.toHaveBeenCalled();
  });
  it('... nor an order owed by his OWN activity', async () => {
    const { s, tx } = svc(OTHER, ME);
    await expect(s.refundOrder(V, me, undefined, 'سبب اختبار')).rejects.toThrow(
      /ماينفعش تقرّر/,
    );
    expect(tx).not.toHaveBeenCalled();
  });
  it('... nor his OWN booking / own-activity booking', async () => {
    const a = svc(ME, OTHER);
    await expect(
      a.s.refundBooking(V, me, undefined, 'سبب اختبار'),
    ).rejects.toThrow(/ماينفعش تقرّر/);
    expect(a.tx).not.toHaveBeenCalled();
    const b = svc(OTHER, ME);
    await expect(
      b.s.refundBooking(V, me, undefined, 'سبب اختبار'),
    ).rejects.toThrow(/ماينفعش تقرّر/);
    expect(b.tx).not.toHaveBeenCalled();
  });
});
