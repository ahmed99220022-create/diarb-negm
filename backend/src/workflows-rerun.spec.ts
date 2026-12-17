// Workflows rerun (2026-12-14, base 872c6a3) — defects found
// re-auditing sections/roles/orders/bookings/refunds/courier/
// employees/delivery-companies/notifications/offline/SSE, fixed
// locally on branch phase4-workflows-rerun:
//
// 1. Service quote submit notified NOBODY (stale R35 HOOK) and its
//    duplicate check was check-then-insert with no lock/index —
//    concurrent submits left two open quotes from one vendor.
// 2. Chosen quote + its request were plain-saved AFTER the service
//    booking landed — concurrent chooses double-booked at the
//    quoted price; a cancelled request was resurrected to
//    'confirmed' by the full-entity save. Now claimed atomically
//    inside the booking transaction (source pins below; the full
//    flow needs Postgres e2e).
// 3. Service-request status update was plain save(r): concurrent
//    transitions both passed the map, last writer won, both sides
//    notified contradictory outcomes. dto.bookingId was attached
//    unchecked (another customer's booking could be pinned).
// 4. Viewing-request status was plain save(vr): confirm-vs-cancel
//    race, same shape as (3).
// 5. Team invitation member/pending checks were check-then-insert
//    with no lock/index — double-submit created two pending
//    invitations for one person at one activity (source pin).
// 6. Delivery reassign notified old/new courier + vendor but not
//    the customer whose tracking counterparty changed (source pin).
import * as fs from 'fs';
import * as path from 'path';
import { ServiceRequestsService } from './service-requests/service-requests.module';
import { CommerceService } from './commerce/commerce.module';

const SRC = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
// Source pins are whitespace-insensitive (prior formatting batches
// reflowed the pinned call sites); the pinned fields are unchanged.
const squash = (x: string) => x.replace(/\s+/g, '');

const RID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const PID = '33333333-3333-4333-8333-333333333333';
const CUST = '44444444-4444-4444-8444-444444444444';
const VOWNER = '55555555-5555-4555-8555-555555555555';

type Row = Record<string, unknown>;
type SvcReqInternals = {
  notify: jest.Mock<Promise<undefined>, never[]>;
  notifyAdmins: jest.Mock<Promise<undefined>, never[]>;
  presentQuotes: jest.Mock<Promise<Array<{ id: string }>>, never[]>;
  myServiceVendors: jest.Mock<
    Promise<Array<{ id: string; ownerId: string; nameAr: string }>>,
    never[]
  >;
  vendorServiceTypes: jest.Mock<string[], never[]>;
  requests: {
    findOne: () => Promise<Row>;
    update: jest.Mock<Promise<{ affected: number }>, never[]>;
  };
  users: { findOne: () => Promise<Row> };
  products: {
    findOne: () => Promise<Row>;
    find: () => Promise<Row[]>;
  };
  vendors: { findOne: () => Promise<Row> };
  ds: unknown;
  present: (x: unknown) => unknown;
  submitQuote: (user: Row, rid: string, dto: Row) => Promise<{ id: string }>;
  update: (user: Row, rid: string, dto: Row) => Promise<unknown>;
};
function svcReqSvc(): SvcReqInternals {
  const svc = Object.create(
    ServiceRequestsService.prototype,
  ) as SvcReqInternals;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.presentQuotes = jest.fn(() => Promise.resolve([{ id: 'q1' }]));
  svc.myServiceVendors = jest.fn(() =>
    Promise.resolve([{ id: VID, ownerId: VOWNER, nameAr: 'نشاط' }]),
  );
  svc.vendorServiceTypes = jest.fn(() => ['سباكة']);
  svc.requests = {
    findOne: () =>
      Promise.resolve({
        id: RID,
        userId: CUST,
        type: 'سباكة',
        status: 'open',
        requestNumber: 'SR-1',
        vendorId: null,
      }),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  svc.users = {
    findOne: () => Promise.resolve({ id: VOWNER, role: 'vendor' }),
  };
  svc.products = {
    findOne: () => Promise.resolve({ id: PID, kind: 'service', vendorId: VID }),
    find: () => Promise.resolve([{ id: PID, kind: 'service', vendorId: VID }]),
  };
  svc.vendors = {
    findOne: () =>
      Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'نشاط السباكة' }),
  };
  return svc;
}

describe('workflows rerun — service quote notify + duplicate', () => {
  it('new quote notifies the customer and the owner', async () => {
    const svc = svcReqSvc();
    svc.ds = {
      transaction: (fn: (mgr: unknown) => Promise<unknown>) =>
        Promise.resolve(
          fn({
            query: jest.fn(() => Promise.resolve([])),
            findOne: (entity: { name: string }) =>
              Promise.resolve(
                entity.name === 'ServiceRequest'
                  ? { id: RID, status: 'open' }
                  : null,
              ),
            create: (_e: unknown, x: Row) => x,
            save: (x: Row) => Promise.resolve({ ...x, id: 'q1' }),
          }),
        ),
    };
    const out = await svc.submitQuote({ id: VOWNER, role: 'vendor' }, RID, {
      productId: PID,
      price: 300,
    });
    expect(out.id).toBe('q1');
    expect(svc.notify).toHaveBeenCalledWith(
      CUST,
      'service_request',
      expect.stringContaining('عرض سعر'),
      expect.stringContaining('300'),
      expect.objectContaining({ quoteId: 'q1', vendorId: VID }),
    );
    expect(svc.notifyAdmins).toHaveBeenCalledWith(
      'service_request',
      expect.stringContaining('عرض سعر'),
      expect.any(String),
      expect.objectContaining({ quoteId: 'q1' }),
      [VOWNER],
    );
  });

  it('duplicate open quote inside the lock is an Arabic 409', async () => {
    const svc = svcReqSvc();
    svc.ds = {
      transaction: (fn: (mgr: unknown) => Promise<unknown>) =>
        Promise.resolve(
          fn({
            query: jest.fn(() => Promise.resolve([])),
            findOne: (entity: { name: string }) =>
              Promise.resolve(
                entity.name === 'ServiceRequest'
                  ? { id: RID, status: 'open' }
                  : { id: 'q-old', status: 'open' },
              ),
            create: (_e: unknown, x: Row) => x,
            save: (x: Row) => Promise.resolve(x),
          }),
        ),
    };
    await expect(
      svc.submitQuote({ id: VOWNER, role: 'vendor' }, RID, {
        productId: PID,
        price: 300,
      }),
    ).rejects.toThrow(/عرض سعر مفتوح/);
    expect(svc.notify).not.toHaveBeenCalled();
  });

  it('quote on a request cancelled meanwhile is rejected under the lock', async () => {
    const svc = svcReqSvc();
    svc.ds = {
      transaction: (fn: (mgr: unknown) => Promise<unknown>) =>
        Promise.resolve(
          fn({
            query: jest.fn(() => Promise.resolve([])),
            findOne: (entity: { name: string }) =>
              Promise.resolve(
                entity.name === 'ServiceRequest'
                  ? { id: RID, status: 'cancelled' }
                  : null,
              ),
            create: (_e: unknown, x: Row) => x,
            save: (x: Row) => Promise.resolve(x),
          }),
        ),
    };
    await expect(
      svc.submitQuote({ id: VOWNER, role: 'vendor' }, RID, {
        productId: PID,
        price: 300,
      }),
    ).rejects.toThrow(/عرض سعر/);
  });
});

describe('workflows rerun — service-request transition claim', () => {
  it('losing a concurrent transition is an Arabic 409 with no notifications', async () => {
    const svc = svcReqSvc();
    svc.requests.update = jest.fn(() => Promise.resolve({ affected: 0 }));
    svc.requests.findOne = jest
      .fn((): Promise<Row> => Promise.resolve({}))
      .mockResolvedValueOnce({
        id: RID,
        userId: CUST,
        type: 'سباكة',
        status: 'open',
        vendorId: null,
      })
      .mockResolvedValue({
        id: RID,
        userId: CUST,
        type: 'سباكة',
        status: 'cancelled',
        vendorId: null,
      });
    svc.users = {
      findOne: () => Promise.resolve({ id: CUST, role: 'customer' }),
    };
    svc.present = (x: unknown) => x;
    await expect(
      svc.update({ id: CUST, role: 'customer' }, RID, { status: 'cancelled' }),
    ).rejects.toThrow(/تغيّرت حالة الطلب/);
    expect(svc.notify).not.toHaveBeenCalled();
    expect(svc.notifyAdmins).not.toHaveBeenCalled();
  });

  it('attaching another customer booking is 403 Arabic', async () => {
    const svc = svcReqSvc();
    svc.users = {
      findOne: () => Promise.resolve({ id: CUST, role: 'customer' }),
    };
    svc.ds = { query: () => Promise.resolve([{ userId: 'someone-else' }]) };
    await expect(
      svc.update({ id: CUST, role: 'customer' }, RID, {
        status: 'confirmed',
        bookingId: '77777777-7777-4777-8777-777777777777',
      }),
    ).rejects.toThrow(/حجز صاحب الطلب نفسه/);
    expect(svc.requests.update).not.toHaveBeenCalled();
  });
});

describe('workflows rerun — viewing transition claim', () => {
  it('losing confirm-vs-cancel is an Arabic 409 with no notifications', async () => {
    type CommerceInternals = {
      notify: jest.Mock<Promise<undefined>, never[]>;
      notifyOwnerAndTeam: jest.Mock<Promise<undefined>, never[]>;
      enrichViewingRequests: jest.Mock<Promise<unknown>, [unknown]>;
      vendors: { findOne: () => Promise<Row> };
      viewingRequests: {
        findOne: () => Promise<Row>;
        update: jest.Mock<Promise<{ affected: number }>, never[]>;
        save: jest.Mock<Promise<Row>, [Row]>;
      };
      setViewingRequestStatus: (
        user: Row,
        rid: string,
        status: string,
      ) => Promise<unknown>;
    };
    const svc = Object.create(CommerceService.prototype) as CommerceInternals;
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    svc.notifyOwnerAndTeam = jest.fn(() => Promise.resolve(undefined));
    svc.enrichViewingRequests = jest.fn((x: unknown) => Promise.resolve(x));
    svc.vendors = {
      findOne: () =>
        Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'نشاط' }),
    };
    svc.viewingRequests = {
      findOne: jest
        .fn((): Promise<Row> => Promise.resolve({}))
        .mockResolvedValueOnce({
          id: RID,
          userId: CUST,
          vendorId: VID,
          status: 'pending',
          date: '2026-12-20',
          startTime: '10:00',
        })
        .mockResolvedValue({
          id: RID,
          userId: CUST,
          vendorId: VID,
          status: 'cancelled',
          date: '2026-12-20',
          startTime: '10:00',
        }),
      update: jest.fn(() => Promise.resolve({ affected: 0 })),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    await expect(
      svc.setViewingRequestStatus(
        { id: VOWNER, role: 'vendor' },
        RID,
        'confirmed',
      ),
    ).rejects.toThrow(/تغيّرت حالة طلب المعاينة/);
    expect(svc.viewingRequests.save).not.toHaveBeenCalled();
    expect(svc.notify).not.toHaveBeenCalled();
  });
});

describe('workflows rerun — source pins (tx claims)', () => {
  it('chosen quote is claimed inside the booking transaction, never plain-saved after', () => {
    const commerce = SRC('commerce/commerce.module.ts');
    expect(squash(commerce)).toContain(
      squash('tx.update(ServiceRequestQuote,'),
    );
    expect(squash(commerce)).toContain(
      squash("{ id: quote.id, status: 'open' }, { status: 'chosen' }"),
    );
    expect(squash(commerce)).not.toContain(
      squash('await this.svcQuotes.save(quote)'),
    );
    expect(squash(commerce)).not.toContain(
      squash('await this.svcRequests.save(quoteRequest)'),
    );
  });

  it('team invitation duplicate check runs under an advisory lock', () => {
    const people = SRC('people/people.module.ts');
    expect(people).toContain('team-invite:${vendor.id}:${target.id}');
  });

  it('delivery reassign notifies the customer', () => {
    const commerce = SRC('commerce/commerce.module.ts');
    expect(commerce).toContain('تم تغيير مسؤول توصيل طلبك');
  });

  it('quote submit row-locks the request; zero-total follows quoted price', () => {
    const svcReq = SRC('service-requests/service-requests.module.ts');
    expect(svcReq).toContain("lock: { mode: 'pessimistic_write' }");
    const commerce = SRC('commerce/commerce.module.ts');
    expect(commerce).toContain(
      'const zeroTotalService = (quotedPrice ?? Number(product.price)) === 0;',
    );
  });
});
