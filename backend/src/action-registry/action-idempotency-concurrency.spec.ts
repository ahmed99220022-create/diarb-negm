// Idempotency under concurrency + interruption (Hassan P0 follow-up,
// 2026-12-21). Two executor instances sharing one durable store model
// two replicas; the store's INSERT/UPDATE/DELETE are the same atomic
// primitives the PG queries rely on (ON CONFLICT DO NOTHING, CAS on
// stale lease, conditional delete). A claim delay forces interleaving
// so races actually overlap instead of running sequentially.
import { ActionExecutorService } from './action-executor.service';
import { previewHash } from './action-registry';
import type { AuthedUser } from '../common';

const OWNER_ID = 'owner-1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = Record<string, unknown>;

function makeReplica(
  store: Map<string, Row>,
  handler: () => Promise<unknown>,
  opts: { claimDelayMs?: number; failSettleOnce?: boolean } = {},
) {
  let settleFailed = false;
  const ds = {
    query: async (sql: string, params: unknown[] = []) => {
      if (!sql.includes('action_idempotency_records'))
        return [
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'admin',
          },
        ];
      const k = `${String(params[0])}:${String(params[1])}:${String(params[2])}`;
      if (sql.startsWith('INSERT')) {
        if (opts.claimDelayMs) await sleep(opts.claimDelayMs);
        // Atomic check-and-set: no await between has() and set(),
        // mirroring INSERT ... ON CONFLICT DO NOTHING in PG.
        if (store.has(k)) return [];
        store.set(k, {
          fingerprint: params[3],
          status: 'in_progress',
          result: null,
          expired: false,
          stale: false,
        });
        return [{ status: 'in_progress' }];
      }
      if (sql.startsWith('SELECT')) {
        const row = store.get(k);
        return row ? [row] : [];
      }
      if (sql.startsWith('DELETE')) {
        const row = store.get(k);
        if (
          row &&
          (sql.includes('expires_at <= now()')
            ? row.expired === true
            : row.fingerprint === params[3] && row.status === 'in_progress')
        )
          store.delete(k);
        return [];
      }
      if (sql.startsWith('UPDATE')) {
        const row = store.get(k);
        if (!row || row.fingerprint !== params[3]) return [];
        if (sql.includes("'completed'")) {
          if (opts.failSettleOnce && !settleFailed) {
            settleFailed = true;
            throw new Error('crash before settle');
          }
          if (row.status !== 'in_progress') return [];
          row.status = 'completed';
          row.result = JSON.parse(String(params[4])) as unknown;
          return [{ status: 'completed' }];
        }
        // Stale-lease CAS takeover.
        if (row.stale === true && row.status === 'in_progress') {
          row.stale = false;
          return [{ status: 'in_progress' }];
        }
        return [];
      }
      return [];
    },
    getRepository: () => ({
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
    }),
  };
  const auditRows: Array<{ action: string }> = [];
  const auditRepo = {
    create: (x: { action: string }) => x,
    save: (x: { action: string }) => {
      auditRows.push(x);
      return Promise.resolve(x);
    },
  };
  const userRepo = {
    findOne: () =>
      Promise.resolve({
        id: OWNER_ID,
        role: 'admin',
        email: 'ahmed99220022@gmail.com',
        fullName: 'Ahmed',
      }),
  };
  const executor = new ActionExecutorService(
    ds as never,
    auditRepo as never,
    userRepo as never,
  );
  executor.registerHandler('provider.status', { execute: handler });
  const owner = { id: OWNER_ID, sid: 'sess-1' } as unknown as AuthedUser;
  return { executor, owner, auditRows };
}

const env = (k: string) => ({ input: {}, idempotencyKey: k });
const fp = () => previewHash('provider.status', {}, { previewHash: null });
const rowKey = (k: string) => `${OWNER_ID}:provider.status:${k}`;

describe('idempotency: concurrency across replicas', () => {
  it('two replicas, same key, overlapping: handler once, loser 409, retry replays', async () => {
    const store = new Map<string, Row>();
    let runs = 0;
    const handler = async () => {
      runs++;
      await sleep(50);
      return { runs };
    };
    const a = makeReplica(store, handler, { claimDelayMs: 5 });
    const b = makeReplica(store, handler, { claimDelayMs: 5 });
    const settled = await Promise.allSettled([
      a.executor.execute(a.owner, 'provider.status', env('race-1')),
      b.executor.execute(b.owner, 'provider.status', env('race-1')),
    ]);
    const ok = settled.filter((s) => s.status === 'fulfilled');
    const bad = settled.filter((s) => s.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(String(bad[0].status === 'rejected' ? bad[0].reason : '')).toMatch(
      /لسه شغال/,
    );
    expect(runs).toBe(1);
    // Retry after completion: durable replay, still one run.
    const replay = await b.executor.execute(
      b.owner,
      'provider.status',
      env('race-1'),
    );
    expect(replay.result).toEqual({ runs: 1 });
    expect(runs).toBe(1);
  });

  it('20 concurrent retries on one replica join: handler once, all same result', async () => {
    const store = new Map<string, Row>();
    let runs = 0;
    const a = makeReplica(store, async () => {
      runs++;
      await sleep(40);
      return { runs };
    });
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        a.executor.execute(a.owner, 'provider.status', env('join-20')),
      ),
    );
    expect(runs).toBe(1);
    for (const r of results) expect(r.result).toEqual({ runs: 1 });
  });

  it('same key, different input, concurrent: one wins, other conflicts, handler once', async () => {
    const store = new Map<string, Row>();
    let runs = 0;
    const a = makeReplica(
      store,
      async () => {
        runs++;
        await sleep(30);
        return { runs };
      },
      { claimDelayMs: 5 },
    );
    const b = makeReplica(
      store,
      () => {
        runs++;
        return Promise.resolve({ runs });
      },
      { claimDelayMs: 5 },
    );
    const settled = await Promise.allSettled([
      a.executor.execute(a.owner, 'provider.status', env('mix-1')),
      b.executor.execute(b.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'mix-1',
        previewHash: 'different-preview',
      }),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    expect(runs).toBe(1);
  });

  it('different keys concurrent: both run (no false sharing)', async () => {
    const store = new Map<string, Row>();
    let runs = 0;
    const handler = async () => {
      const mine = ++runs;
      await sleep(20);
      return { mine };
    };
    const a = makeReplica(store, handler);
    const b = makeReplica(store, handler);
    const [r1, r2] = await Promise.all([
      a.executor.execute(a.owner, 'provider.status', env('k-a')),
      b.executor.execute(b.owner, 'provider.status', env('k-b')),
    ]);
    expect(runs).toBe(2);
    expect(r1.result).not.toEqual(r2.result);
  });

  it('two replicas race a stale-lease takeover: CAS admits exactly one', async () => {
    const store = new Map<string, Row>();
    store.set(rowKey('stale-race'), {
      fingerprint: fp(),
      status: 'in_progress',
      result: null,
      expired: false,
      stale: true,
    });
    let runs = 0;
    const handler = async () => {
      runs++;
      await sleep(40);
      return { runs };
    };
    const a = makeReplica(store, handler, { claimDelayMs: 5 });
    const b = makeReplica(store, handler, { claimDelayMs: 5 });
    const settled = await Promise.allSettled([
      a.executor.execute(a.owner, 'provider.status', env('stale-race')),
      b.executor.execute(b.owner, 'provider.status', env('stale-race')),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    expect(runs).toBe(1);
  });

  it('two replicas race an expired record re-claim: handler once', async () => {
    const store = new Map<string, Row>();
    store.set(rowKey('exp-race'), {
      fingerprint: fp(),
      status: 'completed',
      result: { runs: 0 },
      expired: true,
      stale: false,
    });
    let runs = 0;
    const handler = async () => {
      runs++;
      await sleep(40);
      return { runs };
    };
    const a = makeReplica(store, handler, { claimDelayMs: 5 });
    const b = makeReplica(store, handler, { claimDelayMs: 5 });
    const settled = await Promise.allSettled([
      a.executor.execute(a.owner, 'provider.status', env('exp-race')),
      b.executor.execute(b.owner, 'provider.status', env('exp-race')),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(runs).toBe(1);
  });
});

describe('idempotency: interruption', () => {
  it('handler failure releases the claim: joined retry rejects, later retry runs', async () => {
    const store = new Map<string, Row>();
    let runs = 0;
    const a = makeReplica(store, async () => {
      runs++;
      await sleep(20);
      if (runs === 1) throw new Error('handler blew up mid-run');
      return { runs };
    });
    const settled = await Promise.allSettled([
      a.executor.execute(a.owner, 'provider.status', env('fail-1')),
      a.executor.execute(a.owner, 'provider.status', env('fail-1')),
    ]);
    // Leader + joiner share the one failed run; neither re-executes.
    expect(settled.every((s) => s.status === 'rejected')).toBe(true);
    expect(runs).toBe(1);
    expect(store.has(rowKey('fail-1'))).toBe(false); // claim released
    const retry = await a.executor.execute(
      a.owner,
      'provider.status',
      env('fail-1'),
    );
    expect(retry.result).toEqual({ runs: 2 });
    expect(runs).toBe(2);
  });

  it('crash after handler, before settle: result returned, immediate retry 409 (no double effect)', async () => {
    const store = new Map<string, Row>();
    let runs = 0;
    const handler = () => Promise.resolve({ runs: ++runs });
    const a = makeReplica(store, handler, { failSettleOnce: true });
    const first = await a.executor.execute(
      a.owner,
      'provider.status',
      env('crash-settle'),
    );
    expect(first.result).toEqual({ runs: 1 });
    // Row is still in_progress (settle never landed): a retry on
    // another replica must refuse, not re-run the effect.
    expect(store.get(rowKey('crash-settle'))?.status).toBe('in_progress');
    const b = makeReplica(store, handler);
    await expect(
      b.executor.execute(b.owner, 'provider.status', env('crash-settle')),
    ).rejects.toThrow(/لسه شغال/);
    expect(runs).toBe(1);
  });

  it('crashed replica leaves fresh in-progress: 409 until lease goes stale, then one takeover', async () => {
    const store = new Map<string, Row>();
    // Replica died mid-handler: claim taken, never settled.
    store.set(rowKey('crash-mid'), {
      fingerprint: fp(),
      status: 'in_progress',
      result: null,
      expired: false,
      stale: false,
    });
    let runs = 0;
    const b = makeReplica(store, () => Promise.resolve({ runs: ++runs }));
    await expect(
      b.executor.execute(b.owner, 'provider.status', env('crash-mid')),
    ).rejects.toThrow(/لسه شغال/);
    expect(runs).toBe(0);
    // Lease passes (2 min in PG): takeover runs exactly once,
    // then the completed record replays.
    store.get(rowKey('crash-mid'))!.stale = true;
    const taken = await b.executor.execute(
      b.owner,
      'provider.status',
      env('crash-mid'),
    );
    expect(taken.result).toEqual({ runs: 1 });
    const replay = await b.executor.execute(
      b.owner,
      'provider.status',
      env('crash-mid'),
    );
    expect(replay.result).toEqual({ runs: 1 });
    expect(runs).toBe(1);
  });
});
