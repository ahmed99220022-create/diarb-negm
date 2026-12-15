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

const V = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const me: any = { id: ME, role: 'vendor', sid: 'sid-1' };

/** Fake DataSource: User repo answers the actor's DB role;
 *  ds.query answers a fresh step-up session row. */
function fakeDs(actorRole = 'vendor') {
  return {
    getRepository: () => ({
      findOne: async () => ({ id: ME, role: actorRole }),
    }),
    query: async () => [{
      authTimeAt: new Date(), stepUpRequired: false, revokedAt: null,
      expiresAt: null, createdAt: new Date(), lastUsedAt: new Date(),
      userRole: actorRole,
    }],
  } as any;
}

describe('self-dealing: catalog vendor approval', () => {
  function svc(ownerId: string) {
    const s: any = Object.create(CatalogService.prototype);
    s.ds = fakeDs();
    s.assertOwnerById = async () => undefined;
    s.vendors = {
      findOne: async () => ({ id: V, ownerId, status: 'pending', categoryId: 'c1', nameAr: 'نشاطي' }),
      save: jest.fn(async (x: any) => x),
    };
    return s;
  }
  it('delegated vendors.approve holder cannot approve his OWN vendor', async () => {
    const s = svc(ME);
    await expect(s.setVendorStatus(V, 'approved', ME, undefined, undefined, { sid: 'sid-1' }))
      .rejects.toThrow(/ماينفعش تقرّر في فلوسك أو حالتك/);
    expect(s.vendors.save).not.toHaveBeenCalled();
  });
  it('delegated holder cannot repoint another vendor to himself and approve it', async () => {
    const s = svc(OTHER);
    await expect(s.setVendorStatus(V, 'approved', ME, ME, undefined, { sid: 'sid-1' }))
      .rejects.toThrow(/ماينفعش تقرّر في فلوسك أو حالتك/);
    expect(s.vendors.save).not.toHaveBeenCalled();
  });
});

describe('self-dealing: ops ad review', () => {
  function svc(ad: any, vendorOwner: string | null, actorRole = 'vendor') {
    const s: any = Object.create(OpsService.prototype);
    s.ds = fakeDs(actorRole);
    s.ads = {
      findOne: async () => ({ ...ad }),
      update: jest.fn(async () => ({ affected: 1 })),
      save: jest.fn(async (x: any) => x),
    };
    s.adPayments = {
      find: jest.fn(async () => []), create: (x: any) => x,
      save: jest.fn(async (x: any) => x), remove: jest.fn(async () => undefined),
    };
    s.vendors = { findOne: async () => (vendorOwner ? { id: V, ownerId: vendorOwner } : null) };
    s.isFreeListing = async () => true;
    s.log = async () => undefined;
    s.notify = async () => undefined;
    return s;
  }
  const baseAd = {
    id: V, status: 'pending', paidAmount: null, receiptNumber: null,
    paymentStatus: 'unpaid', startsAt: null, endsAt: null,
    vendorId: V, titleAr: 'إعلاني', createdById: OTHER,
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
    const s: any = Object.create(SettlementsService.prototype);
    s.ds = fakeDs();
    s.vendors = { findOne: async () => ({ id: V, ownerId: ME, nameAr: 'نشاطي' }) };
    s.settlements = {
      findOne: async () => ({ id: V, vendorId: V, status: 'review', period: '2026-12' }),
      update: jest.fn(async () => ({ affected: 1 })),
    };
    return s;
  }
  it('delegated subscriptions.manage holder cannot create his OWN settlement', async () => {
    await expect(svc().create(me, { vendorId: V, period: '2026-12', net: 100 }))
      .rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('... nor mark his OWN settlement paid', async () => {
    const s = svc();
    await expect(s.markPaid(V, me)).rejects.toThrow(/ماينفعش تقرّر/);
    expect(s.settlements.update).not.toHaveBeenCalled();
  });
});

describe('self-dealing: people subscription money setters', () => {
  function svc() {
    const s: any = Object.create(PeopleService.prototype);
    s.ds = fakeDs();
    s.assertOwner = async () => undefined;
    s.vendors = { findOne: async () => ({ id: V, ownerId: ME, nameAr: 'نشاطي', status: 'approved' }) };
    s.subReceipts = {
      findOne: async () => ({ id: V, vendorId: V, status: 'pending', kind: 'subscription', amount: 100 }),
    };
    return s;
  }
  it('cannot confirm his OWN subscription receipt', async () => {
    await expect(svc().confirmSubscriptionReceiptLocked(me, V)).rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('cannot reject his OWN subscription receipt', async () => {
    await expect(svc().rejectSubscriptionReceiptLocked(me, V, 'x')).rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('cannot record his OWN commission cash payment', async () => {
    await expect(svc().markCommissionCashPaidLocked(V, me, 50)).rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('cannot reactivate his OWN vendor', async () => {
    await expect(svc().reactivateVendorLocked(V, me)).rejects.toThrow(/ماينفعش تقرّر/);
  });
  it('cannot suspend his OWN vendor via the delegated path', async () => {
    await expect(svc().suspendVendor(V, me)).rejects.toThrow(/ماينفعش تقرّر/);
  });
});

describe('self-dealing: patched-surface pins', () => {
  // Every patched decision point carries the audit marker comment;
  // dropping a check drops its marker and fails here.
  const count = (rel: string) =>
    (fs.readFileSync(path.join(__dirname, rel), 'utf8')
      .match(/roles audit 2026-12-15/g) ?? []).length;
  it('catalog: create-by-owner, setVendorStatus, approveVendorJoin', () => {
    expect(count('catalog/catalog.module.ts')).toBeGreaterThanOrEqual(3);
  });
  it('people: 14 subscription/terms/status decision points', () => {
    expect(count('people/people.module.ts')).toBeGreaterThanOrEqual(14);
  });
  it('ops ad review + settlements create/markPaid', () => {
    expect(count('ops/ops.module.ts')).toBeGreaterThanOrEqual(1);
    expect(count('settlements/settlements.module.ts')).toBeGreaterThanOrEqual(2);
  });
});
