// Phase2 track C — data integrity + finance audit regressions
// (candidate f4a6579, local only). Static/metadata checks, no DB:
// the live-PG proof is migrations/verify-chain.sh + the throwaway
// run recorded in the track report.
import { readFileSync } from 'fs';
import { join } from 'path';
import { RLS_NON_ENTITY_TABLES } from './rls';

const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
const migration = read('..', 'migrations', 'phase2-track-c-data-finance.sql');
const runAll = read('..', 'migrations', 'run-all.sh');
const hardening = read('..', 'migrations', 'ultimate-db-hardening.sql');
const entities = read('entities.ts');
const people = read('people', 'people.module.ts');
const main = read('main.ts');

describe('phase2 track C: non-entity table RLS', () => {
  it('boot list and migration cover exactly the same non-entity tables', () => {
    for (const t of RLS_NON_ENTITY_TABLES) {
      expect(migration).toContain(`'${t}'`);
    }
    // The dangerous three: r35 copies of live financial rows.
    expect(RLS_NON_ENTITY_TABLES).toEqual(
      expect.arrayContaining([
        'payment_receipts_r35_backup_20261202',
        'bookings_r35_backup_20261202',
        'orders_r35_backup_20261202',
      ]),
    );
    expect(migration).toContain('ENABLE ROW LEVEL SECURITY');
    expect(migration).toContain('deny_anon_authenticated');
    expect(migration).not.toContain('FORCE ROW LEVEL SECURITY');
    // Never deletes the backup data — cleanup stays Ahmed's call.
    expect(migration).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE/i);
  });

  it('migration is wired into the canonical chain', () => {
    expect(runAll).toContain('phase2-track-c-data-finance.sql');
    // The gated irreversible estate drop stays out of the chain.
    const chain = runAll.slice(
      runAll.indexOf('FILES=('),
      runAll.indexOf('CONVERGENT=('),
    );
    expect(chain).not.toContain('remove-estate-listing-fee');
  });
});

describe('phase2 track C: dues-receipt photo-hash uniqueness', () => {
  it('entity, migration and boot detector all name the same index/key', () => {
    expect(entities).toContain('IDX_sub_receipts_live_photo_hash');
    expect(migration).toContain('"IDX_sub_receipts_live_photo_hash"');
    expect(migration).toContain(`"status" IN ('pending', 'confirmed')`);
    // Detector groups subscription_payment_receipts by photo hash.
    expect(main).toContain('subHashRows');
    expect(main).toMatch(
      /FROM subscription_payment_receipts[\s\S]{0,200}"receiptPhotoHash" IS NOT NULL/,
    );
  });

  it('23505 from the photo index maps to DUPLICATE_RECEIPT_PHOTO, not NUMBER', () => {
    expect(people).toContain("includes('photo_hash')");
    expect(people).toContain("error: 'DUPLICATE_RECEIPT_PHOTO'");
  });
});

describe('phase2 track C: one ad-ledger row per campaign', () => {
  it('entity + migration declare UQ_ad_payments_ad_id, writers map 23505', () => {
    expect(entities).toContain('UQ_ad_payments_ad_id');
    expect(migration).toContain('"UQ_ad_payments_ad_id"');
    const ops = read('ad-review-tx.ts');
    // ONE writer now: applyAdReview (23505 = already recorded).
    // The adReport backfill writer was removed 2026-12-17 — a
    // report READ must never create a ledger row.
    expect(ops.match(/UQ_ad_payments_ad_id/g)?.length).toBe(1);
    const opsModule = read('ops', 'ops.module.ts');
    const report = opsModule.slice(opsModule.indexOf('async adReport()'));
    expect(report.slice(0, report.indexOf('async myOrders'))).not.toContain(
      'adPayments.save',
    );
  });
});

describe('phase2 track C: vendor-money doors are cross-process serialised', () => {
  it('advisory xact lock helper mirrors the in-process mutex keys', () => {
    expect(people).toContain('withVendorMoneyLock');
    expect(people).toContain('pg_advisory_xact_lock(hashtext($1))');
    // All four doors that write subscription/commission ledger rows.
    for (const door of [
      /this\.markCashPaidLocked\(id, admin, opts\)/,
      /this\.recordSubscriptionPaymentLocked\(id, admin, dto\)/,
      /this\.markCommissionCashPaidLocked\(\s*vendorId,\s*admin,\s*amount,\s*method,\s*idempotencyKey,?\s*\)/,
      // Batch2 ADM-010: confirm requires an audit reason, threaded
      // through the locked door; withVendorMoneyLock still wraps it.
      /this\.confirmSubscriptionReceiptLocked\(\s*admin,\s*id,\s*String\(reason\)\.trim\(\),?\s*\)/,
    ]) {
      const idx = people.search(door);
      expect(idx).toBeGreaterThan(-1);
      // The lock wraps the door call (helper named just before it).
      expect(people.slice(Math.max(0, idx - 400), idx)).toContain(
        'withVendorMoneyLock',
      );
    }
  });
});

describe('phase2 track C: hardening CHECK coverage', () => {
  const ckNames = [...hardening.matchAll(/'(CK_dbh_\w+)'/g)].map((m) => m[1]);

  it('every CK_dbh name fits the 63-byte identifier limit (convergent re-runs)', () => {
    // A longer name is silently truncated by Postgres, the
    // NOT EXISTS guard then never matches, and the convergent
    // re-run fails on the duplicate truncated name.
    for (const n of ckNames) expect(n.length).toBeLessThanOrEqual(63);
    expect(new Set(ckNames).size).toBe(ckNames.length);
  });

  it('previously-unchecked money columns now have CHECKs', () => {
    for (const name of [
      'CK_dbh_orders_receiptAmount',
      'CK_dbh_orders_refundAmount',
      'CK_dbh_bookings_receiptAmount',
      'CK_dbh_ad_campaigns_paidAmount',
      'CK_dbh_payment_confirmations_amount',
      'CK_dbh_delivery_company_payments_amount',
      'CK_dbh_refund_requests_originalTotal',
      'CK_dbh_wallet_ledger_balanceAfter',
      'CK_dbh_commission_statements_paid_le_amount',
    ]) {
      expect(ckNames).toContain(name);
    }
    expect(hardening).toContain(`'"paidAmount" <= "amount"'`);
  });

  it('signed-by-design columns stay unchecked', () => {
    // wallet_ledger.amount is +credit/-debit; settlements.net can
    // be negative. A >= 0 CHECK on either would break real writes.
    expect(ckNames).not.toContain('CK_dbh_wallet_ledger_amount');
    expect(ckNames).not.toContain('CK_dbh_settlements_net');
  });
});
