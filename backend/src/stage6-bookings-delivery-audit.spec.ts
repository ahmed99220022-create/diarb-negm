// Stage6 independent audit (2026-12-22) — bookings/delivery/sections
// on bfc02270. Source-contract tests for DB-bound paths (same style
// as bookings8-adv8.spec.ts). Race closure is NOT proven by this
// file — live PG race proof is separate; NOT RUN is never success.
import * as fs from 'fs';
import * as path from 'path';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');
const admin = () => read('admin/admin.module.ts');
const seg = (s: string, marker: string, len = 14000) => {
  const i = s.indexOf(marker);
  expect(i).toBeGreaterThanOrEqual(0);
  return s.slice(i, i + len);
};

describe('stage6 audit P1 partial offer is not a cancel-after-receipt door', () => {
  it('propose refuses when the courier already holds the goods', () => {
    const s = seg(commerce(), 'async proposePartialOffer(', 6000);
    expect(s).toContain('findDeliveryForOrder(o)');
    expect(s).toContain("['picked_up', 'on_way', 'delivered']");
    expect(s).toContain('ماينفعش عرض جزئي بعد استلام المندوب');
  });
  it('respond pre-checks the job BEFORE claiming the offer', () => {
    const s = seg(commerce(), 'async respondPartialOffer(', 5000);
    const guard = s.indexOf('العرض الجزئي انتهى');
    const claim = s.indexOf("status: 'accepted'");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(claim).toBeGreaterThan(guard);
  });
  it('accept-partial re-checks courier stage under the job lock in-tx', () => {
    const s = seg(commerce(), 'async respondPartialOffer(', 16000);
    expect(s).toContain('lockDeliveriesForOrderTx(tx, oTx.id)');
    expect(s).toContain('ماينفعش قبول عرض جزئي بعد استلام المندوب');
  });
});

describe('stage6 audit P1 package replay never rolls back originals', () => {
  it('rollback skips idempotentReplay sessions', () => {
    const s = seg(commerce(), 'const createdSessions', 4000);
    expect(s).toContain('one.idempotentReplay !== true');
    expect(s).toContain('rollbackPackageSession');
  });
});

describe('stage6 audit P2 admin delete-user is not a cancel-after-receipt door', () => {
  it('own order carried by a courier blocks the delete in-tx', () => {
    const s = seg(admin(), 'async deleteUser(', 30000);
    expect(s).toContain("d.status IN ('picked_up', 'on_way')");
    expect(s).toContain('groupOrderIds');
    // deliveries."orderId" varchar vs orders.id uuid: cast or 500.
    expect(s).toContain('SELECT id::text FROM orders');
    expect(s).toContain('المندوب استلم طلب من طلباته');
  });
  it('preview fingerprint binds order/delivery statuses, re-verified in-tx after locks (confirm-code race)', () => {
    const a = admin();
    const preview = seg(a, 'private async deleteUserPreviewState(', 9000);
    expect(preview).toContain('orderStatuses');
    expect(preview).toContain('deliveryStatuses');
    expect(preview).toContain('GROUP BY d.status');
    const s = seg(a, 'async deleteUser(', 30000);
    const carrying = s.indexOf("d.status IN ('picked_up', 'on_way')");
    const reverify = s.indexOf(
      'await this.deleteUserPreviewState(fresh)',
      carrying,
    );
    expect(carrying).toBeGreaterThanOrEqual(0);
    expect(reverify).toBeGreaterThan(carrying);
  });
  it('carrying check runs under order->delivery locks (pickup race)', () => {
    const s = seg(admin(), 'async deleteUser(', 30000);
    const orderLock = s.indexOf(
      'FROM orders WHERE "userId" = $1 ORDER BY id FOR UPDATE',
    );
    const jobLock = s.indexOf('ORDER BY d.id FOR UPDATE');
    const carrying = s.indexOf("d.status IN ('picked_up', 'on_way')");
    expect(orderLock).toBeGreaterThanOrEqual(0);
    expect(jobLock).toBeGreaterThan(orderLock);
    expect(carrying).toBeGreaterThan(jobLock);
  });
});

describe('stage6 delete-races round3 courier-user delete is not a job-stranding door', () => {
  it('preview fingerprint binds courier job statuses', () => {
    const preview = seg(
      admin(),
      'private async deleteUserPreviewState(',
      12000,
    );
    expect(preview).toContain('courierDeliveryStatuses');
    expect(preview).toContain('FROM couriers WHERE "userId" = $1');
  });
  it('live assigned courier job blocks the delete under courier->delivery locks, before preview reverify', () => {
    const s = seg(admin(), 'async deleteUser(', 30000);
    const courierLock = s.indexOf(
      'FROM couriers WHERE "userId" = $1 ORDER BY id FOR UPDATE',
    );
    const jobLock = s.indexOf(
      'WHERE "courierId" = ANY($1) ORDER BY id FOR UPDATE',
    );
    const liveGuard = s.indexOf(
      "['accepted', 'picked_up', 'on_way'].includes(j.status)",
    );
    const reverify = s.indexOf(
      'await this.deleteUserPreviewState(fresh)',
      liveGuard,
    );
    expect(courierLock).toBeGreaterThanOrEqual(0);
    expect(jobLock).toBeGreaterThan(courierLock);
    expect(liveGuard).toBeGreaterThan(jobLock);
    expect(reverify).toBeGreaterThan(liveGuard);
    expect(s).toContain('هو مندوب وعنده مهمة توصيل شغالة');
  });
});
