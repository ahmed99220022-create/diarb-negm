// Gap ops C (2026-12-17) — five confirmed inventory gaps, executed
// against the real service methods with in-memory repository fakes
// (same harness style as phase4-money2-audit.spec.ts):
//  1. Paid ad: the startsAt/endsAt window was minted at creation
//     (pending) and eaten while awaiting approval; activeAds also
//     clipped a live ad by TODAY's package days. Approval must
//     re-window from approval day (future-scheduled ads keep their
//     start; re-approving a live ad must not extend it), and
//     activeAds must respect the stored endsAt.
//  2. setVendorActive(true) flipped pending/rejected vendors to
//     approved, bypassing the approval/activation flow — 409.
//     (false on pending/rejected too: off->on via 'suspended' was
//     the same bypass in two steps.)
//  3. updateTask accepted any status string, any transition
//     (done/cancelled reversed by the assignee) and any assigneeId
//     (non-UUID / unknown user stored verbatim).
//  4. assignTicket assigned closed/resolved tickets and re-notified
//     the same assignee on every repeat call.
//  5. extendGrace added days onto an already-past graceUntil, so
//     the extension could still end in the past.
import { OpsService } from './ops/ops.module';
import { CatalogService } from './catalog/catalog.module';
import { PeopleService } from './people/people.module';
import { dayStr, addCalendarDays } from './common';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const UUID3 = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const today = dayStr(new Date())!;
const admin: any = { id: 'owner-1', role: 'admin', sid: SID };
const freshSessionDs = (extra: any = {}) => ({
  getRepository: () => ({ findOne: async () => ({ id: 'owner-1', role: 'admin' }) }),
  query: async () => [{
    authTimeAt: new Date(), stepUpRequired: false, revokedAt: null,
    expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(),
    lastUsedAt: new Date(), userRole: 'admin',
  }],
  ...extra,
});
const statusOf = (e: any) => e?.getStatus?.() ?? e?.status;

// ---------------------------------------------------------------- 1
function adReviewSvc(ad: any) {
  const svc: any = Object.create(OpsService.prototype);
  svc.ads = {
    findOne: async () => ({ ...ad }),
    find: async () => [],
    update: jest.fn(async () => ({ affected: 1 })),
    save: jest.fn(async (x: any) => x),
  };
  svc.adPayments = {
    find: jest.fn(async () => []),
    create: (x: any) => x,
    save: jest.fn(async (x: any) => x),
    remove: jest.fn(async () => undefined),
  };
  svc.isFreeListing = async () => false;
  svc.ds = freshSessionDs();
  svc.log = async () => undefined;
  svc.vendors = { findOne: async () => null };
  svc.notify = async () => undefined;
  return svc;
}
const paidAd = (over: any = {}) => ({
  id: UUID, status: 'pending', paidAmount: 200, receiptNumber: 'R1',
  paymentStatus: 'receipt_submitted', vendorId: null, titleAr: 'إعلان',
  createdById: 'u9', price: 200, package: 'monthly',
  startsAt: addCalendarDays(today, -20), endsAt: addCalendarDays(today, 10),
  ...over,
});

describe('gap1: ad window moves at approval, stored endsAt respected', () => {
  it('pending 20 days: approval restarts the full 30-day window today', async () => {
    const svc = adReviewSvc(paidAd());
    const out = await svc.reviewAd(UUID, admin, 'approved');
    expect(svc.ads.update).toHaveBeenCalledWith(
      { id: UUID, status: 'pending' },
      expect.objectContaining({
        status: 'approved', startsAt: today, endsAt: addCalendarDays(today, 30),
      }));
    expect(out.startsAt).toBe(today);
    expect(out.endsAt).toBe(addCalendarDays(today, 30));
  });

  it('future-scheduled pending ad keeps its chosen start on approval', async () => {
    const svc = adReviewSvc(paidAd({
      startsAt: addCalendarDays(today, 5), endsAt: addCalendarDays(today, 35),
    }));
    const out = await svc.reviewAd(UUID, admin, 'approved');
    expect(out.startsAt).toBe(addCalendarDays(today, 5));
    expect(out.endsAt).toBe(addCalendarDays(today, 35));
  });

  it('re-approving an already-approved ad does not extend its window', async () => {
    const svc = adReviewSvc(paidAd({ status: 'approved' }));
    const out = await svc.reviewAd(UUID, admin, 'approved');
    expect(out.startsAt).toBe(addCalendarDays(today, -20));
    expect(out.endsAt).toBe(addCalendarDays(today, 10));
  });

  it('activeAds serves a live ad past today-package cap (stored endsAt wins)', async () => {
    const svc: any = Object.create(OpsService.prototype);
    // Bought a 45-day window; owner later shrank the package to 7
    // days — the old cap (startsAt + 7) hid this ad 38 days ago.
    const ad = paidAd({
      status: 'approved', paymentStatus: 'verified',
      startsAt: addCalendarDays(today, -40), endsAt: addCalendarDays(today, 5),
      targetSectionId: null, targetZone: null, adType: null, area: null,
      imageUrl: null, contactPhone: null,
    });
    svc.ads = { find: async () => [{ ...ad }] };
    svc.categories = { findOne: async () => null, find: async () => [] };
    svc.vendors = { find: async () => [] };
    svc.config = {
      findOne: async () => ({ value: { packages: [{ id: 'mo', name: 'شهري', days: 7, price: 200 }] } }),
    };
    const out = await svc.activeAds();
    expect(out.map((a: any) => a.id)).toContain(UUID);
  });

  it('activeAds still hides an ad whose stored endsAt has passed', async () => {
    const svc: any = Object.create(OpsService.prototype);
    const ad = paidAd({
      status: 'approved', paymentStatus: 'verified',
      startsAt: addCalendarDays(today, -40), endsAt: addCalendarDays(today, -1),
      targetSectionId: null, targetZone: null, adType: null, area: null,
      imageUrl: null, contactPhone: null,
    });
    svc.ads = { find: async () => [{ ...ad }] };
    svc.categories = { findOne: async () => null, find: async () => [] };
    svc.vendors = { find: async () => [] };
    svc.config = { findOne: async () => null };
    const out = await svc.activeAds();
    expect(out.map((a: any) => a.id)).not.toContain(UUID);
  });
});

// ---------------------------------------------------------------- 2
function catalogSvc(status: string) {
  const svc: any = Object.create(CatalogService.prototype);
  svc.ds = freshSessionDs();
  svc.vendors = { findOne: async () => ({ id: UUID, ownerId: 'u-owner', status, nameAr: 'نشاط' }) };
  svc.setVendorStatus = jest.fn(async () => ({ id: UUID, status: 'approved' }));
  svc.subs = { findOne: async () => null };
  svc.summaryFor = async () => null;
  svc.enrichVendorRow = async (v: any) => v;
  return svc;
}

describe('gap2: setVendorActive cannot bypass vendor approval', () => {
  it.each(['pending', 'rejected'])('active=true on %s vendor -> 409, no flip', async (status) => {
    const svc = catalogSvc(status);
    const err = await svc.setVendorActive(UUID, true, admin).catch((e: any) => e);
    expect(statusOf(err)).toBe(409);
    expect(svc.setVendorStatus).not.toHaveBeenCalled();
  });

  it.each(['pending', 'rejected'])('active=false on %s vendor -> 409 (no off->on detour)', async (status) => {
    const svc = catalogSvc(status);
    const err = await svc.setVendorActive(UUID, false, admin).catch((e: any) => e);
    expect(statusOf(err)).toBe(409);
    expect(svc.setVendorStatus).not.toHaveBeenCalled();
  });

  it('active=true on suspended vendor still reactivates', async () => {
    const svc = catalogSvc('suspended');
    await svc.setVendorActive(UUID, true, admin);
    expect(svc.setVendorStatus).toHaveBeenCalledWith(
      UUID, 'approved', admin.id, undefined, undefined, { sid: SID });
  });

  it('active=false on approved vendor still suspends', async () => {
    const svc = catalogSvc('approved');
    await svc.setVendorActive(UUID, false, admin);
    expect(svc.setVendorStatus).toHaveBeenCalledWith(
      UUID, 'suspended', admin.id, undefined, undefined, { sid: SID });
  });
});

// ---------------------------------------------------------------- 3
function taskSvc(row: any, staff: boolean) {
  const svc: any = Object.create(OpsService.prototype);
  svc.tasks = {
    findOne: async () => ({ ...row }),
    save: jest.fn(async (x: any) => x),
  };
  svc.hasPerm = async () => staff;
  svc.users = {
    findOne: async (q: any) => (q?.where?.id === UUID2
      ? { id: UUID2, fullName: 'موظف' } : null),
  };
  svc.log = jest.fn(async () => undefined);
  svc.notify = jest.fn(async () => undefined);
  return svc;
}
const taskRow = (over: any = {}) => ({
  id: UUID, titleAr: 'مهمة', status: 'open', assigneeId: UUID3,
  priority: 'medium', dueDate: null, description: null, ...over,
});
const assignee: any = { id: UUID3, role: 'employee' };
const staffUser: any = { id: 'ops-1', role: 'employee' };

describe('gap3: updateTask status/transition/assignee validation', () => {
  it('unknown status string -> 400, nothing saved', async () => {
    const svc = taskSvc(taskRow(), true);
    const err = await svc.updateTask(UUID, staffUser, { status: 'garbage' }).catch((e: any) => e);
    expect(statusOf(err)).toBe(400);
    expect(svc.tasks.save).not.toHaveBeenCalled();
  });

  it('assignee cannot reverse a done task', async () => {
    const svc = taskSvc(taskRow({ status: 'done' }), false);
    const err = await svc.updateTask(UUID, assignee, { status: 'in_progress' }).catch((e: any) => e);
    expect([400, 409]).toContain(statusOf(err));
    expect(svc.tasks.save).not.toHaveBeenCalled();
  });

  it('assignee cannot reopen a cancelled task; staff reopen to open only', async () => {
    const svcA = taskSvc(taskRow({ status: 'cancelled' }), false);
    const errA = await svcA.updateTask(UUID, assignee, { status: 'open' }).catch((e: any) => e);
    expect([400, 403, 409]).toContain(statusOf(errA));
    expect(svcA.tasks.save).not.toHaveBeenCalled();

    const svcB = taskSvc(taskRow({ status: 'done' }), true);
    const errB = await svcB.updateTask(UUID, staffUser, { status: 'in_progress' }).catch((e: any) => e);
    expect([400, 409]).toContain(statusOf(errB));

    const svcC = taskSvc(taskRow({ status: 'done' }), true);
    const out = await svcC.updateTask(UUID, staffUser, { status: 'open' });
    expect(out.status).toBe('open');
  });

  it('normal forward transitions still work for the assignee', async () => {
    for (const [from, to] of [['open', 'in_progress'], ['in_progress', 'blocked'],
      ['blocked', 'in_progress'], ['in_progress', 'done'], ['open', 'cancelled']] as const) {
      const svc = taskSvc(taskRow({ status: from }), false);
      const out = await svc.updateTask(UUID, assignee, { status: to });
      expect(out.status).toBe(to);
    }
  });

  it('non-UUID assigneeId -> 404; unknown UUID assignee -> 404', async () => {
    const svcA = taskSvc(taskRow(), true);
    const errA = await svcA.updateTask(UUID, staffUser, { assigneeId: 'not-a-uuid' }).catch((e: any) => e);
    expect(statusOf(errA)).toBe(404);
    expect(svcA.tasks.save).not.toHaveBeenCalled();

    const svcB = taskSvc(taskRow(), true);
    const errB = await svcB.updateTask(UUID, staffUser, { assigneeId: UUID }).catch((e: any) => e);
    expect(statusOf(errB)).toBe(404);
    expect(svcB.tasks.save).not.toHaveBeenCalled();
  });

  it('known assignee reassigns + notifies once; null unassigns', async () => {
    const svc = taskSvc(taskRow(), true);
    const out = await svc.updateTask(UUID, staffUser, { assigneeId: UUID2 });
    expect(out.assigneeId).toBe(UUID2);
    expect(svc.notify).toHaveBeenCalledTimes(1);

    const svcB = taskSvc(taskRow(), true);
    const outB = await svcB.updateTask(UUID, staffUser, { assigneeId: null });
    expect(outB.assigneeId).toBeNull();
  });
});

// ---------------------------------------------------------------- 4
function ticketSvc(row: any) {
  const svc: any = Object.create(OpsService.prototype);
  svc.tickets = {
    findOne: async () => ({ ...row }),
    save: jest.fn(async (x: any) => x),
    // Gap ops G: assignTicket claims via conditional update.
    update: jest.fn(async () => ({ affected: 1 })),
  };
  svc.users = { findOne: async (q: any) => ({ id: q?.where?.id, fullName: 'موظف' }) };
  svc.log = jest.fn(async () => undefined);
  svc.notify = jest.fn(async () => undefined);
  return svc;
}
const ticketRow = (over: any = {}) => ({
  id: UUID, ticketNumber: 'T-1', subject: 'مشكلة', status: 'new',
  assigneeId: null, createdById: 'u-customer', ...over,
});

describe('gap4: assignTicket closed/resolved + duplicate notify', () => {
  it.each(['closed', 'resolved'])('%s ticket cannot be assigned', async (status) => {
    const svc = ticketSvc(ticketRow({ status }));
    const err = await svc.assignTicket(UUID, staffUser, UUID2).catch((e: any) => e);
    expect([400, 409]).toContain(statusOf(err));
    expect(svc.tickets.save).not.toHaveBeenCalled();
    expect(svc.notify).not.toHaveBeenCalled();
  });

  it('re-assigning the same person does not re-notify', async () => {
    const svc = ticketSvc(ticketRow({ status: 'in_progress', assigneeId: UUID2 }));
    const out = await svc.assignTicket(UUID, staffUser, UUID2);
    expect(out.assigneeId).toBe(UUID2);
    expect(svc.notify).not.toHaveBeenCalled();
  });

  it('assigning a new person still notifies exactly once', async () => {
    const svc = ticketSvc(ticketRow());
    const out = await svc.assignTicket(UUID, staffUser, UUID2);
    expect(out.assigneeId).toBe(UUID2);
    expect(out.status).toBe('under_review');
    expect(svc.notify).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- 5
function graceSvc(sub: any) {
  const svc: any = Object.create(PeopleService.prototype);
  svc.ds = freshSessionDs(); // no .transaction -> money lock runs unlocked
  svc.assertOwner = async () => undefined;
  svc.subs = {
    findOne: async () => ({ ...sub }),
    save: jest.fn(async (x: any) => x),
  };
  svc.vendors = {
    findOne: async () => ({
      id: sub.vendorId, ownerId: 'u-owner', nameAr: 'نشاط',
      status: 'approved', manuallySuspended: false,
    }),
    save: jest.fn(async (x: any) => x),
  };
  svc.audit = { create: (x: any) => x, save: jest.fn(async (x: any) => x) };
  svc.notify = jest.fn(async () => undefined);
  svc.notifyTeamPaymentsView = jest.fn(async () => undefined);
  return svc;
}
const subRow = (over: any = {}) => ({
  id: UUID, vendorId: UUID2, status: 'past_due',
  endsAt: addCalendarDays(today, -40), graceUntil: addCalendarDays(today, -30),
  ...over,
});

describe('gap5: extendGrace counts from max(today, graceUntil)', () => {
  it('graceUntil long past: +7 ends 7 days from today, not in the past', async () => {
    const svc = graceSvc(subRow());
    const out = await svc.extendGrace(UUID, admin, 7);
    expect(out.graceUntil).toBe(addCalendarDays(today, 7));
    expect(out.status).toBe('grace');
  });

  it('graceUntil still ahead: +7 stacks on the stored date', async () => {
    const svc = graceSvc(subRow({ graceUntil: addCalendarDays(today, 10) }));
    const out = await svc.extendGrace(UUID, admin, 7);
    expect(out.graceUntil).toBe(addCalendarDays(today, 17));
  });

  it('no graceUntil and endsAt past: counts from today', async () => {
    const svc = graceSvc(subRow({ graceUntil: null }));
    const out = await svc.extendGrace(UUID, admin, 7);
    expect(out.graceUntil).toBe(addCalendarDays(today, 7));
  });
});
