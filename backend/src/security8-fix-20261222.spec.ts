// Security8 adversarial fix (2026-12-22) — negative presenter proof.
// P2-1: order history/items nested rows must not publish changedBy
// (actor account id) or future columns to non-owner readers.
// P2-2: public presentReview must not publish orderId/courierId.
// CSP residual stays an OPEN documented exception, never claimed closed.
import * as fs from 'fs';
import * as path from 'path';
import {
  ORDER_FIELDS,
  pickFields,
  presentOrderHistory,
  presentOrderItems,
} from './presenter-allowlist';
import { presentReview } from './reviews/reviews.module';
import type { Review } from './entities';

const history = [
  {
    id: 'hist-1',
    orderId: 'order-1',
    status: 'confirmed',
    changedBy: 'actor-account-id',
    note: 'Vendor confirmed',
    createdAt: '2026-12-22T00:00:00.000Z',
    futureColumn: 'must-not-leak',
  },
];
const items = [
  {
    id: 'item-1',
    orderId: 'order-1',
    productId: 'prod-1',
    nameSnapshot: 'صنف',
    nameSnapshotEn: 'Item',
    priceSnapshot: 10,
    quantity: 2,
    total: 20,
    size: null,
    quantityType: 'limited',
    extrasTotal: 3,
    extras: [
      { code: 'x', nameAr: 'إضافة', nameEn: 'Extra', price: 3, secret: 'no' },
    ],
    futureColumn: 'must-not-leak',
  },
];

describe('security8 P2-1: nested order history/items presenters', () => {
  it('raw items/history are in no ORDER_FIELDS list (re-added sanitised)', () => {
    for (const viewer of ['customer', 'vendor', 'owner', 'courier'] as const) {
      expect(ORDER_FIELDS[viewer]).not.toContain('items');
      expect(ORDER_FIELDS[viewer]).not.toContain('history');
      const out = pickFields({ items, history }, ORDER_FIELDS[viewer]);
      expect(out.items).toBeUndefined();
      expect(out.history).toBeUndefined();
    }
  });

  it.each(['customer', 'vendor', 'courier'] as const)(
    '%s history has status/note/time but no changedBy/ids/future column',
    (viewer) => {
      const out = presentOrderHistory(history, viewer)!;
      expect(out).toHaveLength(1);
      expect(out[0].status).toBe('confirmed');
      expect(out[0].note).toBe('Vendor confirmed');
      expect(out[0].createdAt).toBe('2026-12-22T00:00:00.000Z');
      expect(out[0].changedBy).toBeUndefined();
      expect(out[0].id).toBeUndefined();
      expect(out[0].orderId).toBeUndefined();
      expect(out[0].futureColumn).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain('actor-account-id');
    },
  );

  it('owner history keeps changedBy (same rule as cancelledBy)', () => {
    const out = presentOrderHistory(history, 'owner')!;
    expect(out[0].changedBy).toBe('actor-account-id');
    expect(out[0].futureColumn).toBeUndefined();
  });

  it('guest gets no nested rows; unloaded relations stay undefined', () => {
    expect(presentOrderHistory(history, 'guest')).toEqual([]);
    expect(presentOrderItems(items, 'guest')).toEqual([]);
    expect(presentOrderHistory(undefined, 'customer')).toBeUndefined();
    expect(presentOrderItems(null, 'vendor')).toBeUndefined();
  });

  it.each(['customer', 'vendor', 'courier', 'owner'] as const)(
    '%s items keep display snapshot, drop orderId/future/extras secrets',
    (viewer) => {
      const out = presentOrderItems(items, viewer)!;
      expect(out[0].nameSnapshot).toBe('صنف');
      expect(out[0].productId).toBe('prod-1');
      expect(out[0].total).toBe(20);
      expect(out[0].orderId).toBeUndefined();
      expect(out[0].futureColumn).toBeUndefined();
      const extras = out[0].extras as Record<string, unknown>[];
      expect(extras[0].nameAr).toBe('إضافة');
      expect(extras[0].secret).toBeUndefined();
    },
  );
});

describe('security8 P2-2: public review presenter', () => {
  const review = {
    id: 'rev-1',
    userId: 'customer-account-id',
    vendorId: 'vendor-1',
    courierId: 'courier-1',
    orderId: 'order-1',
    stars: 5,
    comment: 'ممتاز',
    createdAt: new Date('2026-12-22T00:00:00.000Z'),
    updatedAt: new Date('2026-12-22T00:00:00.000Z'),
  } as unknown as Review;

  it('public (guest list) shape has no orderId/courierId/userId', () => {
    const out = presentReview(review, 'عميل') as Record<string, unknown>;
    expect(out.stars).toBe(5);
    expect(out.customerName).toBe('عميل');
    expect(out.orderId).toBeUndefined();
    expect(out.courierId).toBeUndefined();
    expect(out.userId).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('order-1');
    expect(JSON.stringify(out)).not.toContain('courier-1');
  });

  it("author's own response may include the ids", () => {
    const out = presentReview(review, 'عميل', { includeIds: true }) as Record<
      string,
      unknown
    >;
    expect(out.orderId).toBe('order-1');
    expect(out.courierId).toBe('courier-1');
    expect(out.userId).toBeUndefined();
  });
});

describe('security8 CSP: safe narrowing only, exception stays open', () => {
  const root = path.join(__dirname, '..', '..');
  const html = fs.readFileSync(
    path.join(root, 'frontend', 'index.html'),
    'utf8',
  );
  const headers = fs.readFileSync(
    path.join(root, 'frontend', '_headers'),
    'utf8',
  );
  const doc = fs.readFileSync(
    path.join(root, 'docs', 'security-csp-exception.md'),
    'utf8',
  );

  it('mirror header upgrades insecure requests; source meta does not', () => {
    expect(headers).toContain('upgrade-insecure-requests');
    const meta =
      html.match(
        /http-equiv="Content-Security-Policy" content="([^"]*)"/,
      )?.[1] ?? '';
    expect(meta).not.toContain('upgrade-insecure-requests');
    expect(meta).toContain("object-src 'none'");
    expect(meta).toContain("frame-src 'none'");
  });

  it('residual bound is documented OPEN, not claimed closed', () => {
    expect(doc).toContain('مفتوح وغير معتمد');
    expect(doc).toContain('unsafe-inline');
    expect(headers).toContain('docs/security-csp-exception.md');
    expect(headers).toContain('Not claimed closed');
  });
});
