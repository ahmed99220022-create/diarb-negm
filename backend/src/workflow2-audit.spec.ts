// Phase4 workflow2 audit (2026-12-14, base a6733bd) — replacement
// team re-audit of workflow transitions. Defects found + fixed:
// 1. HIGH recurring confirmDraft check-then-create-then-save:
//    double-tap/offline replay created TWO orders from one draft;
//    concurrent cancel overwritten back to 'confirmed'. Now atomic
//    pending->confirmed claim + deterministic idempotencyKey +
//    revert-on-failure; cancel claims conditionally too.
// 2. HIGH partial-offer reject was plain save while accept claims
//    under lock: accept-then-reject overwrote 'accepted', cancelled
//    the whole order after the partial refund -> double refund.
//    Reject/void now conditional pending->rejected/void claims.
// 3. HIGH reactivateVendor resurrected a CANCELLED subscription to
//    'grace' sequentially; cancel/suspend/grace/reactivate also
//    raced the sub-pay doors as plain saves. Cancelled now 409s in
//    reactivate and all four serialise on `sub-pay:<vendorId>`.
// 4. MED ticket setStatus/reopen plain saves: concurrent
//    resolved-vs-closed / close-vs-reopen both passed, last writer
//    won, creator got contradictory notifications. Conditional
//    claims now (source pins + behaviour below).
import * as fs from 'fs';
import * as path from 'path';
import { RecurringService } from './recurring/recurring.service';
import { CommerceService } from './commerce/commerce.module';
import { PeopleService } from './people/people.module';
import { OpsService } from './ops/ops.module';

const SRC = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const UID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const DID = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, unknown>;
type RecurringApi = {
  drafts: { findOne: unknown; update: jest.Mock; save: jest.Mock };
  subs: unknown;
  vendors: unknown;
  commerce: unknown;
  confirmDraft: (
    user: unknown,
    id: string,
    body: unknown,
  ) => Promise<{ order: { id: string }; draft: { status: string } }>;
};
type CommerceApi = {
  partialOffers: { findOne: unknown; update: unknown; save: jest.Mock };
  orders: unknown;
  vendors: unknown;
  doCancelOrder: jest.Mock;
  respondPartialOffer: (
    id: string,
    user: unknown,
    accept: boolean,
  ) => Promise<unknown>;
};
type PeopleApi = {
  assertOwner: () => Promise<undefined>;
  ds: unknown;
  vendors: unknown;
  vendorSubscription: () => Promise<Row>;
  subs: { save: jest.Mock };
  reactivateVendorLocked: (
    vendorId: string,
    user: unknown,
    x: unknown,
  ) => Promise<unknown>;
};
type OpsApi = {
  ticketOr404: () => Promise<Row>;
  hasPerm: () => Promise<boolean>;
  notify: jest.Mock;
  tickets: { update: jest.Mock; save: jest.Mock };
  setTicketStatus: (
    id: string,
    user: unknown,
    status: string,
  ) => Promise<{ status: string }>;
};

function recurringSvc(
  claimAffected: number,
  createOrder: unknown,
): RecurringApi {
  const svc = Object.create(RecurringService.prototype) as RecurringApi;
  const draft = {
    id: DID,
    recurringOrderId: 'sub1',
    userId: UID,
    vendorId: VID,
    items: [],
    status: 'pending',
    expiresAt: new Date(Date.now() + 3600e3),
    scheduledFor: new Date(),
    subtotal: 0,
    deliveryFee: 0,
    total: 0,
    confirmedOrderId: null,
  };
  svc.drafts = {
    findOne: () => Promise.resolve({ ...draft }),
    update: jest.fn(() => Promise.resolve({ affected: claimAffected })),
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.subs = {
    findOne: () =>
      Promise.resolve({
        id: 'sub1',
        userId: UID,
        vendorId: VID,
        status: 'active',
        paymentMethod: 'instapay',
        addressId: null,
        deliveryType: 'pickup',
      }),
  };
  svc.vendors = {
    findOne: () => Promise.resolve({ id: VID, nameAr: 'نشاط' }),
  };
  svc.commerce = { createOrder };
  return svc;
}

describe('workflow2 — recurring draft confirm claim', () => {
  it('loser of a double-confirm creates no second order', async () => {
    const createOrder = jest.fn(() => Promise.resolve({ id: 'o1' }));
    const svc = recurringSvc(0, createOrder);
    await expect(
      svc.confirmDraft({ id: UID, role: 'customer' }, DID, {}),
    ).rejects.toThrow('اتحسمت');
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('winner passes a deterministic idempotencyKey and links the order', async () => {
    const createOrder = jest.fn(() => Promise.resolve({ id: 'o1' }));
    const svc = recurringSvc(1, createOrder);
    const out = await svc.confirmDraft({ id: UID, role: 'customer' }, DID, {});
    expect(createOrder).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: `recurring-draft:${DID}` }),
    );
    expect(out.order.id).toBe('o1');
    expect(out.draft.status).toBe('confirmed');
  });

  it('createOrder failure reverts the claim to pending', async () => {
    const svc = recurringSvc(
      1,
      jest.fn(() => Promise.reject(new Error('stock'))),
    );
    await expect(
      svc.confirmDraft({ id: UID, role: 'customer' }, DID, {}),
    ).rejects.toThrow('stock');
    expect(svc.drafts.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: DID, status: 'confirmed' }),
      { status: 'pending' },
    );
  });
});

describe('workflow2 — partial offer reject claim', () => {
  it('reject losing to a committed accept cancels nothing', async () => {
    const svc = Object.create(CommerceService.prototype) as CommerceApi;
    svc.partialOffers = {
      findOne: () =>
        Promise.resolve({
          id: DID,
          orderId: 'o1',
          vendorId: VID,
          userId: UID,
          status: 'pending',
          items: [],
          proposedRefund: 50,
        }),
      update: jest.fn(() => Promise.resolve({ affected: 0 })),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.orders = {
      findOne: () =>
        Promise.resolve({
          id: 'o1',
          userId: UID,
          vendorId: VID,
          status: 'confirmed',
          orderNumber: 'A1',
        }),
    };
    svc.vendors = {
      findOne: () =>
        Promise.resolve({ id: VID, ownerId: 'owner1', nameAr: 'نشاط' }),
    };
    svc.deliveries = {
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
    };
    svc.doCancelOrder = jest.fn(() => Promise.resolve({}));
    await expect(
      svc.respondPartialOffer(DID, { id: UID, role: 'customer' }, false),
    ).rejects.toThrow('اتحسم');
    expect(svc.doCancelOrder).not.toHaveBeenCalled();
    expect(svc.partialOffers.save).not.toHaveBeenCalled();
  });
});

describe('workflow2 — cancelled subscription is terminal', () => {
  it('reactivate on a cancelled subscription 409s and writes nothing', async () => {
    const svc = Object.create(PeopleService.prototype) as PeopleApi;
    svc.assertOwner = () => Promise.resolve(undefined);
    svc.ds = {
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'admin',
          },
        ]),
    };
    svc.vendors = {
      findOne: () =>
        Promise.resolve({
          id: VID,
          ownerId: 'owner1',
          nameAr: 'نشاط',
          status: 'suspended',
          manuallySuspended: false,
        }),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.vendorSubscription = () =>
      Promise.resolve({
        id: 's1',
        vendorId: VID,
        status: 'cancelled',
        endsAt: '2026-12-01',
        graceUntil: null,
      });
    svc.subs = { save: jest.fn((x: Row) => Promise.resolve(x)) };
    await expect(
      svc.reactivateVendorLocked(
        VID,
        { id: UID, role: 'admin', sid: 'sess1' },
        null,
      ),
    ).rejects.toThrow('ملغي');
    expect(svc.subs.save).not.toHaveBeenCalled();
    // P1-4: النشاط نفسه ما يتفتحش قبل رمي 409.
    expect((svc.vendors as { save: jest.Mock }).save).not.toHaveBeenCalled();
  });

  it('cancel/suspend/grace/reactivate serialise on the sub-pay key (pin)', () => {
    const src = SRC('people/people.module.ts');
    for (const door of [
      'reactivateVendor',
      'extendGrace',
      'cancelVendorSubscription',
      'suspendVendorInternal',
    ]) {
      const i = src.indexOf(`async ${door}(`);
      expect(i).toBeGreaterThan(-1);
      expect(src.slice(i, i + 700)).toContain('sub-pay:');
    }
  });
});

describe('workflow2 — ticket transition claims', () => {
  function opsSvc(claimAffected: number) {
    const svc = Object.create(OpsService.prototype) as OpsApi;
    const t = {
      id: 't1',
      ticketNumber: 'TK-1',
      subject: 'مشكلة',
      status: 'in_progress',
      createdById: 'cust1',
      assigneeId: UID,
      closedAt: null,
      resolvedAt: null,
    };
    svc.ticketOr404 = () => Promise.resolve({ ...t });
    svc.hasPerm = () => Promise.resolve(true);
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    svc.tickets = {
      update: jest.fn(() => Promise.resolve({ affected: claimAffected })),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    return svc;
  }

  it('loser of resolved-vs-closed notifies nobody', async () => {
    const svc = opsSvc(0);
    await expect(
      svc.setTicketStatus('t1', { id: UID, role: 'staff' }, 'resolved'),
    ).rejects.toThrow('اتغيرت');
    expect(svc.notify).not.toHaveBeenCalled();
    expect(svc.tickets.save).not.toHaveBeenCalled();
  });

  it('winner claims from the read status and notifies once', async () => {
    const svc = opsSvc(1);
    const out = await svc.setTicketStatus(
      't1',
      { id: UID, role: 'staff' },
      'resolved',
    );
    expect(svc.tickets.update).toHaveBeenCalledWith(
      { id: 't1', status: 'in_progress' },
      expect.objectContaining({ status: 'resolved' }),
    );
    expect(out.status).toBe('resolved');
    expect(svc.notify).toHaveBeenCalledTimes(1);
  });
});
