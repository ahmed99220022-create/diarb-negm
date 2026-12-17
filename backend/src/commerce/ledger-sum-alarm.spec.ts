// Phase4 D-3 (2026-12-14) — walletBalance/remainingForRequest used to
// load every ledger row, sum in JS floats, and Math.max(0, …) the
// result: a NEGATIVE ledger (over-debit / corruption) was silently
// masked as 0, and a credit written on top of it recorded an inflated
// balanceAfter. Now: SQL SUM(amount) over covering indexes, exact
// piastre parsing of the decimal text, negative => log + audit +
// admin alert (deduped) and 0 spendable (fail-safe, never invents
// credit), balanceAfter derived from the RAW sum clamped only for
// the >= 0 CHECK. API shapes unchanged (numbers, never negative).
import { readFileSync } from 'fs';
import { join } from 'path';
import { CommerceService } from './commerce.module';
import type { EntityManager } from 'typeorm';

const U = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';

type AuditRow = { action?: string; details?: unknown };
type SvcApi = {
  ds: unknown;
  ledger: { find: jest.Mock };
  audit: {
    create: (o: AuditRow) => AuditRow;
    save: (o: AuditRow) => Promise<unknown>;
  };
  notifyAdmins: (...args: unknown[]) => Promise<void>;
  merchantNameOf: () => Promise<string>;
  walletBalance: (userId: string, vendorId: string) => Promise<number>;
  remainingForRequest: (
    requestId: string,
    em?: EntityManager,
  ) => Promise<number>;
  creditWalletForApproved: (
    r: unknown,
    user: unknown,
    em: EntityManager,
    opts: unknown,
  ) => Promise<unknown>;
  applyWalletCreditTx: (
    tx: EntityManager,
    userId: string,
    vendorId: string,
    orderId: string,
    amount: number,
  ) => Promise<number>;
};

function makeSvc(sumRows: Array<{ total: string | null; entries: string }>) {
  const svc = Object.create(CommerceService.prototype) as SvcApi;
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  svc.ds = {
    query: (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return Promise.resolve(sumRows);
    },
  };
  // The old JS path read rows through this repo — it must stay unused.
  svc.ledger = {
    find: jest.fn(() =>
      Promise.reject(new Error('ledger.find must not be used for sums')),
    ),
  };
  const audits: AuditRow[] = [];
  svc.audit = {
    create: (o: AuditRow) => o,
    save: (o: AuditRow) => {
      audits.push(o);
      return Promise.resolve();
    },
  };
  const alerts: unknown[][] = [];
  svc.notifyAdmins = (...args: unknown[]) => {
    alerts.push(args);
    return Promise.resolve();
  };
  svc.merchantNameOf = () => Promise.resolve('نشاط الاختبار');
  return { svc, queries, audits, alerts };
}

describe('D-3 SQL SUM + piastre exactness', () => {
  it('walletBalance sums in SQL (no row load), exact to the piastre', async () => {
    const { svc, queries } = makeSvc([{ total: '12345678.91', entries: '7' }]);
    await expect(svc.walletBalance(U, V)).resolves.toBe(12345678.91);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/SUM\(amount\)/);
    expect(queries[0].sql).toContain('wallet_ledger');
    expect(queries[0].sql).toContain('"userId" = $1');
    expect(queries[0].sql).toContain('"vendorId" = $2');
    expect(queries[0].params).toEqual([U, V]);
    expect(svc.ledger.find).not.toHaveBeenCalled();
  });

  it('0.10 + 0.20 style sums stay exact; empty ledger = 0, no alarm', async () => {
    const a = makeSvc([{ total: '0.30', entries: '2' }]);
    await expect(a.svc.walletBalance(U, V)).resolves.toBe(0.3);
    const b = makeSvc([{ total: '0', entries: '0' }]);
    await expect(b.svc.remainingForRequest(R)).resolves.toBe(0);
    expect(b.audits).toHaveLength(0);
    expect(b.alerts).toHaveLength(0);
  });

  it('remainingForRequest reads inside the caller transaction (em.query)', async () => {
    const { svc, queries } = makeSvc([{ total: '999.99', entries: '3' }]);
    const emQueries: Array<{ sql: string; params: unknown[] }> = [];
    const em = {
      query: (sql: string, params: unknown[]) => {
        emQueries.push({ sql, params });
        return Promise.resolve([{ total: '42.07', entries: '2' }]);
      },
    } as unknown as EntityManager;
    await expect(svc.remainingForRequest(R, em)).resolves.toBe(42.07);
    expect(queries).toHaveLength(0); // never escapes the transaction
    expect(emQueries[0].sql).toContain('"refundRequestId" = $1');
    expect(emQueries[0].params).toEqual([R]);
  });
});

describe('D-3 negative ledger: alarm + fail-safe, never masked', () => {
  let errSpy: jest.SpyInstance;
  beforeEach(() => {
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errSpy.mockRestore());

  it('negative remaining => 0 spendable + log + audit + admin alert, deduped', async () => {
    const { svc, audits, alerts } = makeSvc([
      { total: '-12.34', entries: '5' },
    ]);
    await expect(svc.remainingForRequest(R)).resolves.toBe(0);
    await expect(svc.remainingForRequest(R)).resolves.toBe(0);
    expect(errSpy.mock.calls.flat().join(' ')).toContain(
      '[wallet-ledger-negative]',
    );
    expect(audits).toHaveLength(1); // same scope+sum inside the window: once
    expect(audits[0].action).toBe('wallet.ledger_negative');
    expect(audits[0].details).toMatchObject({
      scope: 'request',
      refundRequestId: R,
      sumPiasters: '-1234',
      entries: 5,
    });
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts[0])).toContain(R);
  });

  it('negative wallet balance => 0 (no invented credit) + alarm with ids', async () => {
    const { svc, audits, alerts } = makeSvc([{ total: '-0.01', entries: '1' }]);
    await expect(svc.walletBalance(U, V)).resolves.toBe(0);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({
      scope: 'wallet',
      userId: U,
      vendorId: V,
      sumPiasters: '-1',
    });
    expect(alerts).toHaveLength(1);
  });

  it('alarm failure never breaks the read (still fail-safe 0)', async () => {
    const { svc } = makeSvc([{ total: '-5.00', entries: '2' }]);
    svc.audit = {
      create: (o: AuditRow) => o,
      save: () => Promise.reject(new Error('audit down')),
    };
    svc.notifyAdmins = () => Promise.reject(new Error('notify down'));
    await expect(svc.walletBalance(U, V)).resolves.toBe(0);
  });

  it('credit on a negative ledger does not overstate balanceAfter', async () => {
    const { svc } = makeSvc([{ total: '-50.00', entries: '4' }]);
    type SavedRow = { amount?: number; balanceAfter?: number };
    const saved: SavedRow[] = [];
    const ledgerRepo = {
      findOne: () => Promise.resolve(null),
      create: (o: SavedRow) => o,
      save: (o: SavedRow) => {
        saved.push(o);
        return Promise.resolve(o);
      },
      find: () => Promise.resolve([{ amount: -50 }]),
    };
    const em = {
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('SUM(amount)')
            ? [{ total: '-50.00', entries: '4' }]
            : [],
        ),
      getRepository: () => ledgerRepo,
    } as unknown as EntityManager;
    const r = {
      id: R,
      userId: U,
      vendorId: V,
      kind: 'order',
      orderId: null,
      amount: 30,
      requestNumber: 'RF-D3',
      ruleLabelAr: 'استرداد',
    };
    await svc.creditWalletForApproved(r, { id: U }, em, {
      markRefunded: false,
    });
    expect(saved).toHaveLength(1);
    expect(saved[0].amount).toBe(30); // the real credit still lands
    // Raw truth is -50 + 30 = -20; snapshot clamps to 0 for the CHECK,
    // it must NOT claim 30 (the old clamped-balance write did).
    expect(saved[0].balanceAfter).toBe(0);
  });

  it('applyWalletCreditTx spends nothing and alarms on a negative balance', async () => {
    const { svc, audits } = makeSvc([]);
    const tx = {
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('SUM(amount)')
            ? [{ total: '-10.00', entries: '3' }]
            : [],
        ),
      find: jest.fn(() => Promise.reject(new Error('must not plan spends'))),
    };
    await expect(
      svc.applyWalletCreditTx(
        tx as unknown as EntityManager,
        U,
        V,
        'order-1',
        100,
      ),
    ).resolves.toBe(0);
    expect(tx.find).not.toHaveBeenCalled();
    expect(audits).toHaveLength(1);
  });
});

describe('D-3 covering indexes: entity + migration + chain', () => {
  const backend = join(__dirname, '..', '..');
  it('entity declares both covering indexes', () => {
    const entities = readFileSync(join(backend, 'src', 'entities.ts'), 'utf8');
    expect(entities).toContain('IDX_wallet_ledger_user_vendor_amount');
    expect(entities).toContain('IDX_wallet_ledger_request_amount');
  });
  it('migration is idempotent, RLS-asserting, non-destructive, wired in run-all', () => {
    const sql = readFileSync(
      join(backend, 'migrations', 'phase4-d3-ledger-sum-indexes.sql'),
      'utf8',
    );
    expect(sql).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_wallet_ledger_user_vendor_amount"',
    );
    expect(sql).toContain('("userId", "vendorId", amount)');
    expect(sql).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_wallet_ledger_request_amount"',
    );
    expect(sql).toContain('("refundRequestId", amount)');
    // No new table; RLS re-asserted on the existing money table.
    expect(sql).toContain(
      'ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY',
    );
    expect(sql).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE|CREATE TABLE/i);
    const runAll = readFileSync(
      join(backend, 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('phase4-d3-ledger-sum-indexes.sql');
  });
});
