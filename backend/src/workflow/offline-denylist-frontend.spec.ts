// Offline queue denylist (2026-12-15): refunds/payouts/permission
// changes/approvals/status flips NEVER queue offline, even if the
// allowlist is widened later. Extracts and EXECUTES the real
// allow/deny block from frontend/index.html.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function loadQueueGate(): (p: string) => boolean {
  const start = HTML.indexOf('var DN_QUEUE_ALLOW = [');
  const end = HTML.indexOf('/* ---- D-1: encryption at rest', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = HTML.slice(start, end);
  const GateFunction = Function as unknown as new (
    body: string,
  ) => () => (p: string) => boolean;
  return new GateFunction(`${block}; return dnQueueAllowlisted;`)();
}

describe('offline queue gate', () => {
  const allowlisted = loadQueueGate();
  it('settled idempotent creates still queue', () => {
    for (const p of [
      '/orders',
      '/orders/open-request',
      '/bookings',
      '/bookings/service',
      '/ads',
    ]) {
      expect(allowlisted(p)).toBe(true);
    }
  });
  it('refunds, payouts, wallet, permissions, approvals, status never queue', () => {
    for (const p of [
      '/refunds/abc',
      '/orders/abc/refund',
      '/payouts',
      '/wallet/transfer',
      '/admin/users/abc/permissions',
      '/admin/roles',
      '/vendors/abc/approve',
      '/vendors/abc/terms',
      '/orders/abc/status',
      '/vendors/abc/activation',
    ]) {
      expect(allowlisted(p)).toBe(false);
    }
  });
  it('unknown paths never queue (allowlist, not denylist-only)', () => {
    expect(allowlisted('/anything/else')).toBe(false);
    expect(allowlisted('')).toBe(false);
  });
});
