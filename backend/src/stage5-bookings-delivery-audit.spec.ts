// Stage5 independent post-merge audit (2026-12-22), bookings/
// delivery slice on cb3841b2. Source-contract tests for the three
// merge-interaction defects fixed here; DB race proof is NOT RUN
// (no isolated PG in this slice) and is never counted as success.
import * as fs from 'fs';
import * as path from 'path';

const commerce = () =>
  fs.readFileSync(
    path.join(__dirname, 'commerce/commerce.module.ts'),
    'utf8',
  );
const seg = (s: string, from: string, len: number) => {
  const i = s.indexOf(from);
  expect(i).toBeGreaterThanOrEqual(0);
  return s.slice(i, i + len);
};

describe('P1 partial offer is not a back door after courier receipt', () => {
  it('propose refuses picked_up/on_way job', () => {
    const s = seg(commerce(), 'async proposePartialOffer(', 4000);
    expect(s).toContain('findDeliveryForOrder(o)');
    expect(s).toContain("['picked_up', 'on_way'].includes(dj.status)");
    expect(s).toContain('مينفعش عرض جزئي بعد ما المندوب استلمه');
  });
  it('respond pre-checks before claiming the offer', () => {
    const s = seg(commerce(), 'async respondPartialOffer(', 5000);
    const guard = s.indexOf('مينفعش حسم العرض الجزئي');
    const claim = s.indexOf("status: 'accepted'");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(claim);
  });
  it('accept re-checks stage under the job lock in-tx', () => {
    const s = seg(commerce(), 'async respondPartialOffer(', 14000);
    expect(s).toContain('lockDeliveriesForOrderTx(tx, oTx.id)');
    expect(s).toContain(
      "['picked_up', 'on_way', 'delivered'].includes(j.status)",
    );
  });
  it('failed cancel restores the pending offer (both doors)', () => {
    const s = commerce();
    expect(s).toContain(
      "{ id: offer.id, status: 'accepted' },\n            { status: 'pending', decidedAt: null }",
    );
    expect(s).toContain(
      "{ id: offer.id, status: 'rejected' },\n        { status: 'pending', decidedAt: null }",
    );
  });
});

describe('P1 package replay never rolls back replayed sessions', () => {
  it('replay returns are flagged for package sessions only', () => {
    const s = commerce();
    expect(
      s.split('idempotentReplay: true').length - 1,
    ).toBeGreaterThanOrEqual(2);
    expect(s).toContain('internal?.packageSessions');
  });
  it('rollback skips flagged sessions', () => {
    const s = seg(commerce(), 'const createdSessions', 3000);
    expect(s).toContain('one.idempotentReplay !== true');
    expect(s).toContain('rollbackPackageSession(one.id, user)');
  });
});

describe('P2 moved bookings re-arm both reminders', () => {
  it('regroup, emergency choice and reschedule reset both stamps', () => {
    const s = commerce();
    // reschedule (pre-existing reminderSentAt) + regroup + choice
    expect(s.split('b.paymentReminderSentAt = null').length - 1).toBe(2);
    expect(s).toContain('fresh.paymentReminderSentAt = null');
    expect(s).toContain('fresh.reminderSentAt = null');
    const regroup = seg(s, 'async regroupEmergencyPatients(', 16000);
    expect(regroup).toContain('b.reminderSentAt = null');
    expect(regroup).toContain('b.paymentReminderSentAt = null');
  });
});
