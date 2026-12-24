// Card commission-pay lock fail-closed (2026-12-24) — lost-fix
// delta over central 53c1266d. Card gateway stays OFF until owner
// activation; nothing here enables it or touches credentials.
// Jest NOT RUN for this delta (central queue) — pins are textual
// + pure-unit so the queue run can execute them as-is.
import { readFileSync } from 'fs';
import { join } from 'path';
import { commissionPayLockKey, lockCommissionPay } from './money-locks';

const card = readFileSync(
  join(__dirname, 'card-gateway', 'card-gateway.module.ts'),
  'utf8',
);

describe('lockCommissionPay fail-closed on empty keys', () => {
  it('empty / null / undefined vendor throws, never silent no-lock', async () => {
    const em = { query: jest.fn(() => Promise.resolve(undefined)) };
    await expect(lockCommissionPay(em, '')).rejects.toThrow(
      'commission-pay-lock-vendor-missing',
    );
    await expect(lockCommissionPay(em, null)).rejects.toThrow(
      'commission-pay-lock-vendor-missing',
    );
    await expect(lockCommissionPay(em, [null, undefined, ''])).rejects.toThrow(
      'commission-pay-lock-vendor-missing',
    );
    expect(em.query).not.toHaveBeenCalled();
  });

  it('known vendor locks sorted+deduplicated commission-pay keys', async () => {
    const seen: string[] = [];
    const em = {
      query: jest.fn((_sql: string, params?: unknown[]) => {
        seen.push(String(params?.[0]));
        return Promise.resolve();
      }),
    };
    await lockCommissionPay(em, ['v2', 'v1', 'v2']);
    expect(seen).toEqual(['commission-pay:v1', 'commission-pay:v2']);
    expect(commissionPayLockKey('v1')).toBe('commission-pay:v1');
  });
});

describe('card settle / session keys are fail-closed (textual pins)', () => {
  it('settlePaidLocked locks commission-pay before the settling claim, no catch-to-null parent read', () => {
    const at = card.indexOf('private async settlePaidLocked(');
    expect(at).toBeGreaterThan(-1);
    const body = card.slice(at, at + 7000);
    const lockAt = body.indexOf('lockCommissionPay(currentMoneyEm()');
    const claimAt = body.indexOf("settlementStatus: 'settling'");
    expect(lockAt).toBeGreaterThan(-1);
    expect(claimAt).toBeGreaterThan(lockAt);
    expect(body).toContain(
      "session.purpose === 'order' || session.purpose === 'booking'",
    );
    // Parent read must not swallow errors into an unlocked settle.
    expect(body.slice(0, lockAt)).not.toContain('.catch(() => null)');
  });

  it('sessionMoneyLockKeys: settlement -> commission-pay -> refund-parent -> card-refund; receipt lookup fail-closed', () => {
    const at = card.indexOf('private async sessionMoneyLockKeys(');
    expect(at).toBeGreaterThan(-1);
    const body = card.slice(at, at + 5000);
    const order = [
      body.indexOf('`settlement:${vendorId}`'),
      body.indexOf('commissionPayLockKey(vendorId)'),
      body.indexOf('refundParentLockKey(session.purpose'),
      body.indexOf('`card-refund:${session.id}`'),
    ];
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Receipt-named vendor for subscription/commission, and a
    // missing receipt/vendor throws instead of dropping keys.
    expect(body).toContain('SubscriptionPaymentReceipt');
    expect(body).toContain('card-session-vendor-unresolved');
    expect(body).not.toContain('.catch(() => null)');
  });

  it('card OFF gate untouched by this delta', () => {
    expect(card).toContain('effectivelyEnabled');
    expect(card).toContain('s.enabled && this.readiness(s).ready');
  });
});

describe('D24-07 whitespace metadata vendorId', () => {
  it('every metadata vendorId read is trimmed before truthiness checks', () => {
    const card = readFileSync(
      join(__dirname, 'card-gateway', 'card-gateway.module.ts'),
      'utf8',
    );
    expect(card).not.toContain("String(session.metadata?.vendorId ?? '');");
    expect(
      card.match(/String\(session\.metadata\?\.vendorId \?\? ''\)\.trim\(\)/g)
        ?.length,
    ).toBeGreaterThanOrEqual(4);
    const at = card.indexOf('private async sessionMoneyLockKeys(');
    const body = card.slice(at, at + 2500);
    // trim precedes both the parent fallback and the
    // subscription/commission unresolved throw
    expect(body.indexOf('.trim()')).toBeLessThan(
      body.indexOf("session.purpose === 'subscription'"),
    );
  });
});
