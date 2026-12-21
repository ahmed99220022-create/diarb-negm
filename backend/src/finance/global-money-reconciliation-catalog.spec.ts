// Global money slice (2026-12-15, local only): wallet-ledger
// reconciliation + report catalog/export auth + immutable-ledger
// migration wiring. Genuine gaps vs 53e8b3b/7c17e9c (which fixed the
// resolveScope budget branch, team grant expiry and Arabic name
// folding — none of that is duplicated here).
import { readFileSync } from 'fs';
import { join } from 'path';
import { reconcileWalletLedger } from './wallet-reconciliation';
import type { WalletLedgerRow } from './wallet-reconciliation';
import { reportCatalog } from './report-catalog';

let seq = 0;
const row = (p: Partial<WalletLedgerRow>): WalletLedgerRow => ({
  id: `e${++seq}`,
  userId: 'u1',
  vendorId: 'v1',
  refundRequestId: 'r1',
  orderId: null,
  kind: 'refund_credit',
  amount: 100,
  balanceAfter: 100,
  createdAt: new Date(2026, 11, 1, 0, seq),
  ...p,
});

describe('wallet reconciliation', () => {
  it('clean credit -> spend -> reversal chain reconciles ok', () => {
    const out = reconcileWalletLedger([
      row({}),
      row({
        kind: 'wallet_spend',
        amount: -40,
        balanceAfter: 60,
        orderId: 'o1',
      }),
      row({
        kind: 'spend_reversal',
        amount: 40,
        balanceAfter: 100,
        orderId: 'o1',
      }),
    ]);
    expect(out.ok).toBe(true);
    expect(out.totalBalance).toBe(100);
    expect(out.wallets).toBe(1);
  });

  it('negative wallet + negative request remaining are findings', () => {
    const out = reconcileWalletLedger([
      row({ amount: 50, balanceAfter: 50 }),
      row({ kind: 'cash_payout', amount: -80, balanceAfter: 0 }),
    ]);
    expect(out.ok).toBe(false);
    expect(out.issueCounts.negative_wallet).toBe(1);
    expect(out.issueCounts.negative_request_remaining).toBe(1);
    expect(out.negativeWallets).toBe(1);
  });

  it('duplicate refund_credit is a finding; second spend/payout is legitimate (adv5 P1-3)', () => {
    const out = reconcileWalletLedger([
      row({}),
      row({ balanceAfter: 200 }),
      row({
        kind: 'wallet_spend',
        amount: -10,
        balanceAfter: 190,
        orderId: 'o1',
      }),
      row({
        kind: 'wallet_spend',
        amount: -10,
        balanceAfter: 180,
        orderId: 'o1',
      }),
      row({ kind: 'cash_payout', amount: -5, balanceAfter: 175 }),
      row({ kind: 'cash_payout', amount: -5, balanceAfter: 170 }),
    ]);
    expect(out.issueCounts.duplicate_refund_credit).toBe(1);
    // A second wallet_spend on the same (order, request) after a
    // reprice is legitimate — not a duplicate finding any more.
    expect(out.issueCounts.duplicate_wallet_spend).toBeUndefined();
    expect(out.issueCounts.duplicate_spend_reversal).toBeUndefined();
  });

  it('balanceAfter drift, sign mismatch, zero, unknown kind, missing link', () => {
    const out = reconcileWalletLedger([
      row({ balanceAfter: 999 }),
      row({
        kind: 'wallet_spend',
        amount: 5,
        balanceAfter: 105,
        orderId: 'o2',
      }),
      row({ kind: 'cash_payout', amount: 0, balanceAfter: 105 }),
      row({ kind: 'mystery', amount: 1, balanceAfter: 106 }),
      row({ refundRequestId: null, amount: 1, balanceAfter: 107 }),
    ]);
    expect(out.issueCounts.balance_after_drift).toBe(1);
    expect(out.issueCounts.sign_mismatch).toBe(1);
    expect(out.issueCounts.zero_amount).toBe(1);
    expect(out.issueCounts.unknown_kind).toBe(1);
    expect(out.issueCounts.missing_request_link).toBe(1);
  });

  it('piastre-exact: 0.1 + 0.2 chain has no float drift', () => {
    const out = reconcileWalletLedger([
      row({ amount: '0.10', balanceAfter: '0.10' }),
      row({ refundRequestId: 'r2', amount: '0.20', balanceAfter: '0.30' }),
    ]);
    expect(out.ok).toBe(true);
    expect(out.totalBalance).toBe(0.3);
  });

  it('issue list is capped but counts are complete', () => {
    const rows = Array.from({ length: 10 }, () =>
      row({ refundRequestId: null, balanceAfter: 0 }),
    );
    const out = reconcileWalletLedger(rows, 3);
    expect(out.issues).toHaveLength(3);
    expect(out.issuesTruncated).toBe(true);
    expect(out.issueTotal).toBeGreaterThan(3);
  });
});

describe('report catalog / export auth', () => {
  const byId = (c: Parameters<typeof reportCatalog>[0]) =>
    Object.fromEntries(reportCatalog(c).map((e) => [e.id, e]));

  it('owner: everything allowed, exports only where an export exists', () => {
    const c = byId({
      scopeKind: 'all',
      permissions: ['*'],
      scopeVendorId: null,
      isAdmin: true,
    });
    expect(Object.values(c).every((e) => e.allowed)).toBe(true);
    expect(c['finance-report'].exportAllowed).toBe(true);
    expect(c['platform-costs'].exportAllowed).toBe(true);
    expect(c['vendor-account'].exportAllowed).toBe(false);
  });

  it('customer: scoped reports yes, costs/expenses/budget no', () => {
    const c = byId({
      scopeKind: 'customer',
      permissions: [],
      scopeVendorId: null,
      isAdmin: false,
    });
    expect(c['finance-report'].allowed).toBe(true);
    expect(c['wallet-reconciliation'].allowed).toBe(true);
    expect(c['platform-costs'].allowed).toBe(false);
    expect(c['platform-costs'].exportAllowed).toBe(false);
    expect(c['company-expenses'].allowed).toBe(false);
    expect(c['budget-comparison'].allowed).toBe(false);
  });

  it('courier: no wallet reconciliation', () => {
    const c = byId({
      scopeKind: 'courier',
      permissions: [],
      scopeVendorId: null,
      isAdmin: false,
    });
    expect(c['wallet-reconciliation'].allowed).toBe(false);
  });

  it('vendor-scoped employee with budget.view never gets platform costs', () => {
    const c = byId({
      scopeKind: 'vendor',
      permissions: ['budget.view'],
      scopeVendorId: 'v1',
      isAdmin: false,
    });
    expect(c['platform-costs'].allowed).toBe(false);
    expect(c['platform-costs'].exportAllowed).toBe(false);
  });

  it('accountant (admin.reports + budget.view, unscoped): costs + budget yes', () => {
    const c = byId({
      scopeKind: 'all',
      permissions: ['admin.reports', 'budget.view'],
      scopeVendorId: null,
      isAdmin: false,
    });
    expect(c['platform-costs'].allowed).toBe(true);
    expect(c['budget-comparison'].allowed).toBe(true);
    expect(c['company-expenses'].allowed).toBe(false);
  });
});

describe('immutable ledger migration wiring', () => {
  const mig = readFileSync(
    join(
      __dirname,
      '..',
      '..',
      'migrations',
      'global-money-wallet-ledger-immutable.sql',
    ),
    'utf8',
  );
  it('blocks UPDATE, keeps DELETE, adds spend/reversal uniques, re-asserts RLS', () => {
    expect(mig).toMatch(/BEFORE UPDATE ON wallet_ledger/);
    expect(mig).not.toMatch(/BEFORE DELETE/);
    expect(mig).toContain('UQ_wallet_ledger_wallet_spend');
    expect(mig).toContain('UQ_wallet_ledger_spend_reversal');
    expect(mig).toMatch(/ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY/);
    expect(mig).not.toMatch(/CREATE TABLE/);
  });
  it('chained before the RLS sweep in run-all + verify-chain, documented in README', () => {
    for (const f of ['run-all.sh', 'verify-chain.sh']) {
      const s = readFileSync(
        join(__dirname, '..', '..', 'migrations', f),
        'utf8',
      );
      const i = s.indexOf('global-money-wallet-ledger-immutable.sql');
      expect(i).toBeGreaterThan(-1);
      expect(i).toBeLessThan(s.indexOf('rls-deny-all-tables.sql'));
    }
    const readme = readFileSync(
      join(__dirname, '..', '..', 'migrations', 'README.md'),
      'utf8',
    );
    expect(readme).toContain('global-money-wallet-ledger-immutable.sql');
  });
  it('entity declares the non-unique spend index names (adv5 P1-3)', () => {
    const ent = readFileSync(join(__dirname, '..', 'entities.ts'), 'utf8');
    expect(ent).toContain('IDX_wallet_ledger_wallet_spend');
    expect(ent).toContain('IDX_wallet_ledger_spend_reversal');
    expect(ent).toContain('IDX_wallet_ledger_booking_spend');
    expect(ent).toContain('IDX_wallet_ledger_booking_reversal');
    expect(ent).not.toContain('UQ_wallet_ledger_wallet_spend');
  });
  it('finance controller exposes catalog + wallet-reconciliation behind JwtAuthGuard', () => {
    const mod = readFileSync(join(__dirname, 'finance.module.ts'), 'utf8');
    expect(mod).toMatch(/@UseGuards\(JwtAuthGuard\)\s*\n\s*@Get\('catalog'\)/);
    expect(mod).toMatch(
      /@UseGuards\(JwtAuthGuard\)\s*\n\s*@Get\('wallet-reconciliation'\)/,
    );
    // scoped-employee confinement in the new endpoint (defence in depth)
    expect(mod).toContain("qb.where('w.vendorId = :vid'");
  });
});
