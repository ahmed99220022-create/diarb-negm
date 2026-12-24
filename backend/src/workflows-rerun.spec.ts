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
type MockUser = { id: string; role: string };

interface TxEm {
  query: jest.Mock;
  findOne: (entity: { name: string }) => Promise<unknown>;
  create: <T>(entity: unknown, x: T) => T;
  save: (x: Record<string, unknown>) => Promise<Record<string, unknown>>;
}
interface SvcReqMock {
  notify: jest.Mock;
  notifyAdmins: jest.Mock;
  requests: { findOne: jest.Mock; update: jest.Mock };
  users?: unknown;
  ds?: unknown;
  present?: <T>(x: T) => T;
  submitQuote: (
    user: MockUser,
    requestId: string,
    dto: { productId: string; price: number },
  ) => Promise<{ id: string }>;
  update: (
    user: MockUser,
    id: string,
    dto: { status: string; bookingId?: string },
  ) => Promise<unknown>;
}
interface CommerceMock {
  notify: jest.Mock;
  viewingRequests: { save: jest.Mock };
  setViewingRequestStatus: (
    user: MockUser,
    id: string,
    status: string,
  ) => Promise<unknown>;
}

const SRC = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');

const RID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const PID = '33333333-3333-4333-8333-333333333333';
const CUST = '44444444-4444-4444-8444-444444444444';
const VOWNER = '55555555-5555-4555-8555-555555555555';

function svcReqSvc(): SvcReqMock {
  const svc = Object.create(ServiceRequestsService.prototype) as SvcReqMock;
  Object.assign(svc, {
    notify: jest.fn(() => Promise.resolve(undefined)),
    notifyAdmins: jest.fn(() => Promise.resolve(undefined)),
    presentQuotes: jest.fn(() => Promise.resolve([{ id: 'q1' }])),
    myServiceVendors: jest.fn(() =>
      Promise.resolve([
        { id: VID, ownerId: VOWNER, nameAr: 'نشاط', categoryId: 'cat-hs' },
      ]),
    ),
    categories: {
      find: () =>
        Promise.resolve([
          { id: 'cat-hs', slug: 'home-services', isActive: true },
        ]),
    },
    audit: {
      create: (x: Record<string, unknown>) => x,
      save: jest.fn((x: Record<string, unknown>) => Promise.resolve(x)),
    },
    vendorServiceTypes: jest.fn(() => ['سباكة']),
    requests: {
      findOne: () =>
        Promise.resolve({
          id: RID,
          userId: CUST,
          type: 'سباكة',
          status: 'open',
          requestNumber: 'SR-1',
          vendorId: null,
          date: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10),
          timeHour: 10,
        }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    },
    users: {
      findOne: () => Promise.resolve({ id: VOWNER, role: 'vendor' }),
    },
    products: {
      findOne: () =>
        Promise.resolve({
          id: PID,
          kind: 'service',
          vendorId: VID,
          isAvailable: true,
          nameAr: 'سباكة منزلية',
          description: '',
        }),
      find: () =>
        Promise.resolve([
          {
            id: PID,
            kind: 'service',
            vendorId: VID,
            isAvailable: true,
            nameAr: 'سباكة منزلية',
            description: '',
          },
        ]),
    },
    vendors: {
      findOne: () =>
        Promise.resolve({
          id: VID,
          ownerId: VOWNER,
          nameAr: 'نشاط السباكة',
          status: 'approved',
        }),
    },
  });
  return svc;
}

describe('workflows rerun — service quote notify + duplicate', () => {
  it('new quote notifies the customer and the owner', async () => {
    const svc = svcReqSvc();
    svc.ds = {
      transaction: (fn: (em: TxEm) => Promise<unknown>) =>
        fn({
          query: jest.fn(() => Promise.resolve([])),
          findOne: (entity) =>
            Promise.resolve(
              entity.name === 'ServiceRequest'
                ? { id: RID, status: 'open' }
                : null,
            ),
          create: <T>(_e: unknown, x: T) => x,
          save: (x: Record<string, unknown>) =>
            Promise.resolve({ ...x, id: 'q1' }),
        }),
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
      transaction: (fn: (em: TxEm) => Promise<unknown>) =>
        fn({
          query: jest.fn(() => Promise.resolve([])),
          findOne: (entity) =>
            Promise.resolve(
              entity.name === 'ServiceRequest'
                ? { id: RID, status: 'open' }
                : entity.name === 'Product'
                  ? { id: PID, kind: 'service', isAvailable: true }
                  : { id: 'q-old', status: 'open', productId: PID },
            ),
          create: <T>(_e: unknown, x: T) => x,
          save: (x: Record<string, unknown>) => Promise.resolve(x),
        }),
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
      transaction: (fn: (em: TxEm) => Promise<unknown>) =>
        fn({
          query: jest.fn(() => Promise.resolve([])),
          findOne: (entity) =>
            Promise.resolve(
              entity.name === 'ServiceRequest'
                ? { id: RID, status: 'cancelled' }
                : null,
            ),
          create: <T>(_e: unknown, x: T) => x,
          save: (x: Record<string, unknown>) => Promise.resolve(x),
        }),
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
      .fn()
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
    svc.present = <T>(x: T) => x;
    await expect(
      svc.update({ id: CUST, role: 'customer' }, RID, {
        status: 'cancelled',
      }),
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
    const svc = Object.create(CommerceService.prototype) as CommerceMock;
    Object.assign(svc, {
      notify: jest.fn(() => Promise.resolve(undefined)),
      notifyOwnerAndTeam: jest.fn(() => Promise.resolve(undefined)),
      enrichViewingRequests: jest.fn(<T>(x: T) => Promise.resolve(x)),
      vendors: {
        findOne: () =>
          Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'نشاط' }),
      },
      viewingRequests: {
        findOne: jest
          .fn()
          .mockResolvedValueOnce({
            id: RID,
            userId: CUST,
            vendorId: VID,
            status: 'pending',
            date: new Date(Date.now() + 2 * 86400000)
              .toISOString()
              .slice(0, 10),
            startTime: '10:00',
          })
          .mockResolvedValue({
            id: RID,
            userId: CUST,
            vendorId: VID,
            status: 'cancelled',
            date: new Date(Date.now() + 2 * 86400000)
              .toISOString()
              .slice(0, 10),
            startTime: '10:00',
          }),
        update: jest.fn(() => Promise.resolve({ affected: 0 })),
        save: jest.fn(<T>(x: T) => Promise.resolve(x)),
      },
    });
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
    expect(commerce).toMatch(/tx\.update\(\s*ServiceRequestQuote,/);
    expect(commerce).toMatch(
      /\{ id: quote\.id, status: 'open' \},\s*\{ status: 'chosen' \}/,
    );
    expect(commerce).not.toContain('await this.svcQuotes.save(quote)');
    expect(commerce).not.toContain('await this.svcRequests.save(quoteRequest)');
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
      'const zeroTotalService =\n      (quotedPrice ?? Number(product.price)) +',
    );
  });
});
