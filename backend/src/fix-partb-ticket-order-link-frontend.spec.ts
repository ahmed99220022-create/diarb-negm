// Part-B D4 — the order number (DN-…) is a link to its ticket.
//
// Root causes (live check 2026-12-09 04:36 +03): the ticket's linked
// order number appeared NOWHERE —
//  (1) w4MapTicket built the row's refCode from `t.orderCode`, a key
//      the server never sends: enrichTickets returns `orderNumber`
//      (and `bookingCode` for bookings). Order-linked tickets therefore
//      rendered «مرتبطة بـ:» with nothing after it.
//  (2) Even where a number could show, it was plain text, and the
//      DN- badge in the owner orders list had no click handler at all.
//
// Fix: refCode now reads `t.bookingCode || t.orderNumber`; the ticket
// rows render the linked DN-/BK- number as a link that opens the
// order/booking detail dialog; the order dialog shows «تذكرة الدعم:
// TK-…» linking into the Support tab when a ticket is linked; and the
// owner orders-list badge opens the order dialog on click.
//
// The direction is deliberate and is recorded here: a ticket row
// ALREADY shows its ticket, so its number links to the ORDER the
// ticket is about; the order dialog links the other way, to the
// ticket. Both directions together make order ↔ ticket navigation
// complete.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

const TICKET_SRC = slice(
  'function w4MapTicket(t){',
  'function w4SupportTickets(){',
);

type TicketRow = {
  refCode: string;
  refId: string;
  [key: string]: unknown;
};

function makeCtx(complaints: TicketRow[]) {
  const sandbox: Record<string, unknown> = {
    console,
    escJs: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    esc: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    w3FmtCairo: (s: string) => s,
    w4IsUuid: (s: string) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        String(s || ''),
      ),
    w4OpenTicketInSupport: () => undefined,
    w4OpsShowOrder: () => undefined,
    w4OpsShowBooking: () => undefined,
    W4_TICKET_SRV_TO_LOCAL: {
      new: 'new',
      in_progress: 'processing',
      resolved: 'resolved',
      closed: 'closed',
    },
    W4_TICKET_PRI_LOCAL: {
      low: 'low',
      medium: 'normal',
      high: 'high',
      urgent: 'urgent',
    },
    W4_TICKET_KIND_LOCAL: {
      order_issue: 'order',
      booking_issue: 'booking',
      payment: 'payment',
      delivery: 'delivery',
      account: 'account',
      other: 'other',
    },
    W4_TICKET_CAT_LABEL: {
      complaint: 'شكوى',
      suggestion: 'اقتراح',
      inquiry: 'استفسار',
    },
    W4: { ticketMeta: {}, viewingTickets: [] },
    S: { account: { customerId: 'cu-1' }, complaints },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(TICKET_SRC, ctx);
  return ctx as unknown as {
    w4MapTicket: (t: Record<string, unknown>) => TicketRow;
    w4TicketForOrder: (id?: string, no?: string) => TicketRow | null;
    w4OrderTicketLinkHTML: (id?: string, no?: string) => string;
    w4TicketRefLinkHTML: (c: { refCode: string; refId: string }) => string;
  };
}

const ORDER_TICKET = {
  id: '11111111-1111-1111-1111-111111111111',
  ticketNumber: 'TK-TEST-1',
  createdById: 'cu-1',
  status: 'new',
  priority: 'medium',
  type: 'order_issue',
  subject: 'مشكلة في الطلب',
  description: 'تفاصيل',
  orderId: '22222222-2222-2222-2222-222222222222',
  orderNumber: 'DN-TEST123',
  senderName: 'عميل اختبار ديرب نجم',
  createdAt: '2026-12-09T01:00:00.000Z',
};

const BOOKING_TICKET = {
  id: '33333333-3333-3333-3333-333333333333',
  ticketNumber: 'TK-TEST-2',
  createdById: 'cu-1',
  status: 'new',
  priority: 'medium',
  type: 'booking_issue',
  subject: 'مشكلة في الحجز',
  description: 'تفاصيل',
  bookingId: '44444444-4444-4444-4444-444444444444',
  bookingCode: 'BK-TEST456',
  senderName: 'عميل اختبار ديرب نجم',
  createdAt: '2026-12-09T01:00:00.000Z',
};

describe('Part-B D4 — order number links its ticket', () => {
  it('source pin: w4MapTicket reads orderNumber (the key the server sends), never orderCode', () => {
    expect(TICKET_SRC).toContain('t.bookingCode || t.orderNumber');
    expect(TICKET_SRC).not.toContain('t.orderCode');
  });

  it('w4MapTicket keeps the DN- number in refCode for order tickets', () => {
    const api = makeCtx([]);
    const c = api.w4MapTicket(ORDER_TICKET);
    expect(c.refCode).toBe('DN-TEST123');
    expect(c.refId).toBe('22222222-2222-2222-2222-222222222222');
    const b = api.w4MapTicket(BOOKING_TICKET);
    expect(b.refCode).toBe('BK-TEST456');
  });

  it('w4TicketForOrder finds the ticket by order id and by order number', () => {
    const api = makeCtx([]);
    const mapped = api.w4MapTicket(ORDER_TICKET);
    const ctx2 = makeCtx([mapped]);
    expect(
      ctx2.w4TicketForOrder('22222222-2222-2222-2222-222222222222'),
    ).toBeTruthy();
    expect(ctx2.w4TicketForOrder(undefined, 'DN-TEST123')).toBeTruthy();
    expect(
      ctx2.w4TicketForOrder('99999999-9999-9999-9999-999999999999'),
    ).toBeNull();
    expect(ctx2.w4TicketForOrder(undefined, 'DN-NOPE')).toBeNull();
  });

  it('w4OrderTicketLinkHTML links to the ticket in Support; empty when unlinked', () => {
    const mapped = makeCtx([]).w4MapTicket(ORDER_TICKET);
    const api = makeCtx([mapped]);
    const link = api.w4OrderTicketLinkHTML(
      '22222222-2222-2222-2222-222222222222',
      'DN-TEST123',
    );
    expect(link).toContain('w4OpenTicketInSupport');
    expect(link).toContain('11111111-1111-1111-1111-111111111111');
    expect(link).toContain('TK-TEST-1');
    expect(
      makeCtx([]).w4OrderTicketLinkHTML(
        '22222222-2222-2222-2222-222222222222',
        'DN-TEST123',
      ),
    ).toBe('');
  });

  it('w4TicketRefLinkHTML links the DN- number to the order dialog, BK- to the booking dialog', () => {
    const api = makeCtx([]);
    const orderRow = api.w4MapTicket(ORDER_TICKET);
    expect(api.w4TicketRefLinkHTML(orderRow)).toContain(
      "w4OpsShowOrder('22222222-2222-2222-2222-222222222222')",
    );
    expect(api.w4TicketRefLinkHTML(orderRow)).toContain('DN-TEST123');
    const bookingRow = api.w4MapTicket(BOOKING_TICKET);
    expect(api.w4TicketRefLinkHTML(bookingRow)).toContain(
      "w4OpsShowBooking('44444444-4444-4444-4444-444444444444')",
    );
    expect(api.w4TicketRefLinkHTML(bookingRow)).toContain('BK-TEST456');
    expect(api.w4TicketRefLinkHTML({ refCode: '', refId: '' })).toBe('');
  });

  it('source pins: order dialogs show the ticket link; owner orders badge is clickable', () => {
    // Both order-dialog paths (local mirror + server fetch) render the
    // ticket link row when a ticket is linked.
    const dialogLocal = slice(
      'function w4OpsShowOrder(orderId){',
      'function w4OpsShowBooking(bookingId){',
    );
    expect(dialogLocal).toContain(
      'w4OrderTicketLinkHTML(o.serverId || o.id, o.no)',
    );
    expect(dialogLocal).toContain('تذكرة الدعم');
    expect(HTML).toContain('w4OrderTicketLinkHTML(srv.id, srv.orderNumber)');
    // Owner orders list: the DN- badge opens the order dialog.
    const ordersList = slice(
      'function adminOrdersBookings(){',
      'try{ window.adminOrdersBookings',
    );
    expect(ordersList).toContain(
      "onclick=\"w4OpsShowOrder(\\'' + escJs(sid) + '\\')\"",
    );
    expect(ordersList).toContain('title="فتح الطلب"');
    // Ticket rows (staff list + customer «تذاكري») use the link helper.
    expect(HTML).toContain('w4TicketRefLinkHTML(c)');
  });
});
