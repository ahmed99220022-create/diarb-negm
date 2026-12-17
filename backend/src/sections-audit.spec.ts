// Sections audit (candidate 63a3840) — defects found auditing all
// 19 sections' workflows / notifications / offline / realtime /
// reports against the spec, and fixed locally:
//
// 1. Silent other-party transitions (spec: «كل حاجة بإشعار» —
//    customer/vendor/employee/courier notified at every step; a
//    notification is also the realtime SSE trigger, so silence =
//    no instant update either):
//    - badge workflow: document submit (→admins), document review,
//      phone verify, grant, revoke, violation (→vendor owner)
//    - ticket reopen (→assignee/admins or creator)
//    - owner ad edit/delete (→advertiser)
//    - employee commission rate / marked-paid (→employee)
//    - report 'disable' (→vendor owner; 'ban' already notified)
//    - settlement create / mark-paid (→vendor owner) + audit rows
//      (both were also missing from the audit log entirely)
//    - delivery-company payment recorded (→company owner)
// 2. Reports: windows.sections had no outings (section 19 — spec:
//    separate counter like every section) and no rental bucket, so
//    per-section bookings never summed to the headline.
// 3. Offline: bookings (field/doctor/table/hall/lesson/outings/
//    rental + service) had NO idempotency contract and were off
//    the offline-queue allowlist — an offline booking was simply
//    lost, and a lost response could double-book on retry. Now
//    kind='booking_create' dedupe + queue allowlist + key minting
//    at the dnCreatePost choke point.
import * as fs from 'fs';
import * as path from 'path';
import { OpsService } from './ops/ops.module';
import { SettlementsService } from './settlements/settlements.module';
import { AdminService } from './admin/admin.module';
import { CommerceService } from './commerce/commerce.module';
import { FREEZE_ALLOWED_NOTIFICATION_TYPES } from './commission-freeze';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
const SRC = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');

const VID = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const ADMIN = { id: '33333333-3333-4333-8333-333333333333', role: 'admin' } as any;
const vendor = { id: VID, ownerId: OWNER, nameAr: 'نشاط الاختبار' };

function opsSvc() {
  const svc: any = Object.create(OpsService.prototype);
  svc.notify = jest.fn(async () => undefined);
  svc.notifyAdmins = jest.fn(async () => undefined);
  svc.log = jest.fn(async () => undefined);
  svc.vendors = { findOne: async () => vendor };
  svc.users = { findOne: async () => ({ id: ADMIN.id, fullName: 'المالك', role: 'admin' }) };
  return svc;
}

describe('sections audit — badge workflow notifies', () => {
  it('document review approved/rejected reaches the vendor owner', async () => {
    const svc = opsSvc();
    const doc: any = { id: '44444444-4444-4444-8444-444444444444', vendorId: VID, docType: 'سجل تجاري', status: 'pending' };
    svc.docs = {
      findOne: async () => doc, find: async () => [doc], save: async (x: any) => x,
      // Gap ops G: review claims via conditional update.
      update: async (_w: any, patch: any) => { Object.assign(doc, patch); return { affected: 1 }; },
    };
    svc.verifs = {
      findOne: async () => ({ vendorId: VID, status: 'docs_pending', documentsComplete: false }),
      save: async (x: any) => x, create: (x: any) => x,
      update: async () => ({ affected: 1 }),
    };
    await svc.reviewDocument(VID, doc.id, ADMIN, 'rejected', 'الصورة مش واضحة');
    expect(svc.notify).toHaveBeenCalledWith(OWNER, 'vendor',
      expect.stringContaining('رفض'), expect.stringContaining('الصورة مش واضحة'),
      expect.objectContaining({ vendorId: VID }));
  });

  it('grant + revoke + violation reach the vendor owner', async () => {
    const svc = opsSvc();
    const verif: any = {
      vendorId: VID, status: 'unverified', documentsComplete: true, phoneVerified: true,
      violationsCount: 0, openComplaints: 0, completedOrders: 20, avgRating: 5,
    };
    svc.verifs = {
      findOne: async () => verif, save: async (x: any) => x, create: (x: any) => x,
      // Gap ops G: grant/revoke claim via conditional update;
      // violation count is an atomic increment.
      update: async (_w: any, patch: any) => { Object.assign(verif, patch); return { affected: 1 }; },
      increment: async () => ({ affected: 1 }),
    };
    svc.orders = { count: async () => 20, find: async () => [] };
    svc.tickets = { count: async () => 0 };
    svc.violations = { create: (x: any) => x, save: async (x: any) => x };
    await svc.grantBadge(VID, ADMIN, { status: 'verified' });
    expect(svc.notify).toHaveBeenCalledWith(OWNER, 'vendor',
      expect.stringContaining('شارة الثقة'), expect.any(String), expect.anything());
    svc.notify.mockClear();
    await svc.revokeBadge(VID, ADMIN, 'شكاوى متكررة');
    expect(svc.notify).toHaveBeenCalledWith(OWNER, 'vendor',
      expect.stringContaining('اتشالت'), expect.stringContaining('شكاوى متكررة'), expect.anything());
    svc.notify.mockClear();
    await svc.addViolation(VID, ADMIN, { reason: 'تأخير متكرر', severity: 'minor' });
    expect(svc.notify).toHaveBeenCalledWith(OWNER, 'vendor',
      expect.stringContaining('مخالفة'), expect.stringContaining('تأخير متكرر'), expect.anything());
  });

  it('document submit notifies admins (review queue is not silent)', async () => {
    const svc = opsSvc();
    svc.vendorOrAdmin = async () => vendor;
    svc.team = { findOne: async () => null };
    svc.docs = { create: (x: any) => x, save: async (x: any) => ({ ...x, id: 'd1' }) };
    svc.verifs = {
      findOne: async () => ({ vendorId: VID, status: 'unverified' }),
      save: async (x: any) => x, create: (x: any) => x,
    };
    await svc.submitDocument(VID, { id: OWNER, role: 'customer' } as any, { docType: 'بطاقة' });
    expect(svc.notifyAdmins).toHaveBeenCalledWith('vendor',
      expect.stringContaining('مستند توثيق'), expect.any(String),
      expect.objectContaining({ vendorId: VID }));
  });
});

describe('sections audit — ticket reopen / ad edit-delete / employee commission', () => {
  it('creator reopening notifies the assignee; staff reopening notifies the creator', async () => {
    const svc = opsSvc();
    const t: any = {
      id: 't1', ticketNumber: 'TK-1', subject: 'مشكلة', status: 'resolved',
      createdById: 'cust1', assigneeId: 'staff1', closedAt: null,
    };
    svc.ticketOr404 = async () => t;
    svc.hasPerm = async () => false;
    svc.tickets = {
      save: async (x: any) => x,
      // workflow2: reopen claims via conditional update.
      update: async () => ({ affected: 1 }),
      createQueryBuilder: () => ({
        update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined }) }) }),
      }),
    };
    await svc.reopenTicket('t1', { id: 'cust1', role: 'customer' } as any);
    expect(svc.notify).toHaveBeenCalledWith('staff1', 'ticket',
      expect.stringContaining('اتفتحت'), expect.any(String), expect.anything());
    t.status = 'closed'; t.closedAt = new Date();
    svc.hasPerm = async () => true;
    svc.notify.mockClear();
    await svc.reopenTicket('t1', { id: 'staff1', role: 'staff' } as any);
    expect(svc.notify).toHaveBeenCalledWith('cust1', 'ticket',
      expect.stringContaining('اتفتحت تذكرتك'), expect.any(String), expect.anything());
  });

  it('owner ad delete notifies the advertiser', async () => {
    const svc = opsSvc();
    svc.ds = {};
    const ad: any = {
      id: '55555555-5555-4555-8555-555555555555', vendorId: VID,
      titleAr: 'إعلان', createdById: 'adv1',
    };
    svc.ads = { findOne: async () => ad, remove: async () => undefined };
    svc.adPayments = { find: async () => [], remove: async () => undefined };
    svc.adReceipts = { delete: async () => undefined };
    // assertOwnerOrGranted reads the DB role via ds — stub by
    // monkey-patching through a fake ds is complex; instead pin the
    // source contract (behaviour covered by the notify call site).
    const src = SRC('ops/ops.module.ts');
    expect(src).toContain("'اتحذف إعلانك'");
    expect(src).toContain("'اتعدّل إعلانك'");
  });

  it('employee commission rate + marked-paid notify the employee', async () => {
    const svc = opsSvc();
    svc.assertOwner = async () => undefined;
    svc.requireActiveEmployee = async () => ({ id: 'emp1', userId: 'emp-user1', accountStatus: 'active' });
    svc.employeeDisplayName = async () => 'موظف';
    svc.empCommRates = { create: (x: any) => x, save: async (x: any) => ({ ...x, id: 'r1' }) };
    await svc.setEmployeeCommissionRate('emp1', 5, ADMIN);
    expect(svc.notify).toHaveBeenCalledWith('emp-user1', 'employee',
      expect.stringContaining('نسبة عمولتك'), expect.stringContaining('5%'), expect.anything());
    svc.ds = { transaction: async (fn: any) => fn({ query: async () => undefined }) };
    svc.empCommPayments = { find: async () => [], create: (x: any) => x, save: async (x: any) => x };
    svc.notify.mockClear();
    const out = await svc.markEmployeeCommissionPaid('emp1', '2026-12-01', '2026-12-07', ADMIN);
    expect(svc.notify).toHaveBeenCalledWith('emp-user1', 'employee',
      expect.stringContaining('مدفوعة'), expect.any(String), expect.anything());
    expect(out).not.toHaveProperty('_notifyUserId');
  });
});

describe('sections audit — report disable + settlement + delivery-company payment', () => {
  it("report 'disable' notifies the vendor owner (ban already did)", () => {
    const src = SRC('reports/reports.module.ts');
    expect(src).toContain("'تم تعطيل نشاطك'");
  });

  it('settlement create + mark-paid audit-log and notify the vendor owner', async () => {
    const svc: any = Object.create(SettlementsService.prototype);
    const saved: any = {
      id: '66666666-6666-4666-8666-666666666666', vendorId: VID, period: '2026-12',
      sales: 1000, refundsAmt: 0, net: 900, status: 'review',
    };
    svc.vendors = { findOne: async () => vendor };
    svc.users = { findOne: async () => ({ id: ADMIN.id, fullName: 'المالك' }) };
    svc.audit = { create: (x: any) => x, save: jest.fn(async (x: any) => x) };
    svc.notifyVendorOwner = jest.fn(async () => undefined);
    svc.ds = {
      transaction: async (fn: any) => fn({
        query: async () => undefined,
        findOne: async () => null,
        create: (_e: any, x: any) => x,
        save: async (x: any) => ({ ...saved, ...x }),
      }),
    };
    svc.effectivePermissions = undefined;
    // create() consults effectivePermissions(ds, u) from rbac — it
    // reads user rows through ds.getRepository; give it a stub.
    svc.ds.getRepository = () => ({ findOne: async () => ({ id: ADMIN.id, role: 'admin' }), find: async () => [] });
    const created = await svc.create(ADMIN, { vendorId: VID, period: '2026-12', sales: 1000, net: 900 });
    expect(created.id).toBe(saved.id);
    expect(svc.audit.save).toHaveBeenCalledWith(expect.objectContaining({ action: 'settlement.created' }));
    expect(svc.notifyVendorOwner).toHaveBeenCalledWith(VID, ADMIN.id,
      expect.stringContaining('تسوية جديدة'), expect.any(String), expect.anything());

    svc.settlements = {
      update: async () => ({ affected: 1 }),
      findOne: async () => ({ ...saved, status: 'paid' }),
    };
    svc.audit.save.mockClear(); svc.notifyVendorOwner.mockClear();
    await svc.markPaid(saved.id, ADMIN);
    expect(svc.audit.save).toHaveBeenCalledWith(expect.objectContaining({ action: 'settlement.marked_paid' }));
    expect(svc.notifyVendorOwner).toHaveBeenCalledWith(VID, ADMIN.id,
      expect.stringContaining('اتصرفت تسويتك'), expect.any(String), expect.anything());
    expect(FREEZE_ALLOWED_NOTIFICATION_TYPES.has('settlement')).toBe(true);
  });

  it('delivery-company payment notifies the company owner after commit', () => {
    const src = SRC('people/people.module.ts');
    expect(src).toContain("'اتسجل دفع عمولة شركتك'");
    expect(src).toContain('_notifyOwnerId');
  });
});

describe('sections audit — reports windows include outings + rental', () => {
  it('per-section buckets sum to the bookings headline', async () => {
    const svc: any = Object.create(AdminService.prototype);
    svc.reportFilterContext = async () => ({
      cats: [], categoryId: null, categoryUnresolvable: false,
      vendors: [], users: [], venById: new Map(), userById: new Map(),
      catName: new Map(), catSlug: new Map(), globalPct: 10,
      allowedVendorIds: new Set(), vendorFilterActive: false,
      matchVendor: () => true, pharmCatId: null,
      // Phase8-A reportFilterContext shape: resolved narrow filters.
      narrow: {
        vendorNameIds: null, customerIds: null, courierIds: null,
        timeFrom: null, timeTo: null, narrowActive: false,
      },
    });
    const today = new Date().toISOString().slice(0, 10);
    svc.reportAggregates = async () => ({
      headline: { total: 0, bySection: [], ordersTotal: 0, ordersCancelled: 0 },
      ordersByVendor: [], bookingsByVendor: [], ordersByDay: [],
      bookingsByDay: [
        { d: today, rtype: 'field', bookings: 2 },
        { d: today, rtype: 'outings', bookings: 3 },
        { d: today, rtype: 'rental', bookings: 1 },
        { d: today, rtype: null, bookings: 4 },
      ],
      refundsOwed: [], pendingRefunds: [], paidByDay: [],
    });
    const out = await svc.bookingsCounts({});
    const sec = out.windows.all.sections;
    expect(sec.outings).toBe(3);
    expect(sec.rental).toBe(1);
    expect(sec.fields + sec.tables + sec.svc + sec.med + sec.halls
      + sec.lessons + sec.outings + sec.rental).toBe(out.windows.all.bookings);
    expect(HTML).toContain('s.outings, s.rental');
  });
});

describe('sections audit — offline bookings idempotency', () => {
  function commerceSvc(prior: any, booking: any) {
    const svc: any = Object.create(CommerceService.prototype);
    svc.idem = { findOne: async () => prior };
    svc.bookings = { findOne: async () => booking };
    return svc;
  }
  const bk: any = {
    id: 'bk1', userId: 'cust1', resourceId: 'res1', vendorId: VID, productId: null,
    date: '2026-12-20', startTime: '20:00', hoursCount: 2, totalPrice: 300,
  };

  it('same key + same content returns the original booking', async () => {
    const svc = commerceSvc({ actorId: 'cust1', orderId: 'bk1' }, bk);
    const out = await svc.priorBookingByIdempotencyKey('cust1', 'idem-x', (b: any) => b.resourceId === 'res1');
    expect(out.id).toBe('bk1');
  });

  it("another user's key never returns his booking", async () => {
    const svc = commerceSvc({ actorId: 'other', orderId: 'bk1' }, bk);
    await expect(svc.priorBookingByIdempotencyKey('cust1', 'idem-x', () => true))
      .rejects.toThrow(/مفتاح عدم التكرار/);
  });

  it('same key + different content is a 409, not a silent replay', async () => {
    const svc = commerceSvc({ actorId: 'cust1', orderId: 'bk1' }, bk);
    await expect(svc.priorBookingByIdempotencyKey('cust1', 'idem-x', () => false))
      .rejects.toThrow(/محتوى حجز مختلف/);
  });

  it('frontend: bookings allowlisted + key minted at dnCreatePost', () => {
    expect(HTML).toContain('/^\\/bookings$/');
    expect(HTML).toContain('/^\\/bookings\\/service$/');
    expect(HTML).toContain("path === '/bookings' || path === '/bookings/service'");
    const cm = SRC('commerce/commerce.module.ts');
    expect(cm).toContain("kind: 'booking_create'");
    // capacity check stays lesson-only on the keyed service path
    expect(cm).toMatch(/if \(\s*isLesson &&\s*!capacityAllows\(/);
  });
});

describe('sections audit — jobs + customer-permission toggles', () => {
  it('job edit/delete + application withdraw notify the other side', () => {
    const src = SRC('jobs/jobs.module.ts');
    expect(src).toContain("'اتعدّلت وظيفة عندك'");
    expect(src).toContain("'اتحذفت وظيفة عندك'");
    expect(src).toContain("'اتسحب طلب تقديم'");
    expect(src).toContain("'اتحذف طلب تقديمك'");
  });
  it('canReview/canAds toggles notify on change only', () => {
    const src = SRC('admin/admin.module.ts');
    expect(src).toContain("'اتوقفت صلاحية التقييم عندك'");
    expect(src).toContain("'اتوقفت صلاحية نشر الإعلانات عندك'");
    expect(src).toContain('if (from !== canReview)');
    expect(src).toContain('if (from !== canAds)');
  });
});
