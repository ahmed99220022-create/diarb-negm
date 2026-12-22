import * as fs from 'fs';
import * as path from 'path';
import {
  acquireSynchronizeLock,
  classifySynchronizeTarget,
  guardSynchronizeWithQuery,
  runGuardedSynchronize,
  SYNCHRONIZE_LOCK_NAME,
  type SynchronizeLockClient,
  type SynchronizeProbe,
  type SynchronizeQuery,
} from './synchronize-guard';

/** Synchronize drift guard (2026-12-22): one synchronize boot on a
 *  migrated DB dropped FK 46->5 / CHECK 223->17 / indexes 435->396
 *  silently. These specs pin the fail-closed decision; the live
 *  throwaway-PG proof (empty boots, migrated refused with counts
 *  unchanged) is in the stage6 synchronize-guard report. */

const probe = (over: Partial<SynchronizeProbe> = {}): SynchronizeProbe => ({
  registryExists: false,
  registryRows: 0,
  publicTables: 0,
  fkCount: 0,
  checkCount: 0,
  indexCount: 0,
  ...over,
});

/** Fake query answering the probe SQL + optional registry count. */
function fakeQuery(p: SynchronizeProbe): SynchronizeQuery {
  return (sql: string) => {
    if (sql.includes('FROM public.schema_migrations'))
      return Promise.resolve({ rows: [{ n: p.registryRows }] });
    return Promise.resolve({
      rows: [
        {
          registry_exists: p.registryExists,
          public_tables: p.publicTables,
          fk_count: p.fkCount,
          check_count: p.checkCount,
          index_count: p.indexCount,
        },
      ],
    });
  };
}

const migrated = probe({
  registryExists: true,
  registryRows: 131,
  publicTables: 108,
  fkCount: 46,
  checkCount: 223,
  indexCount: 435,
});

describe('classifySynchronizeTarget', () => {
  it('empty DB is empty (fresh dev/CI boot unbroken)', () => {
    expect(classifySynchronizeTarget(probe())).toBe('empty');
  });

  it('synchronize-built DB (entity baseline FK 5 / CHECK 15) stays bootable', () => {
    expect(
      classifySynchronizeTarget(
        probe({
          publicTables: 101,
          fkCount: 5,
          checkCount: 15,
          indexCount: 368,
        }),
      ),
    ).toBe('sync-managed');
  });

  it('registry present = migrated, even with 0 rows (interrupted chain)', () => {
    expect(classifySynchronizeTarget(migrated)).toBe('migrated');
    expect(
      classifySynchronizeTarget(
        probe({ registryExists: true, publicTables: 1 }),
      ),
    ).toBe('migrated');
  });

  it('hardening fingerprint catches a migrated DB whose registry was dropped', () => {
    expect(
      classifySynchronizeTarget(
        probe({
          publicTables: 108,
          fkCount: 46,
          checkCount: 223,
          indexCount: 435,
        }),
      ),
    ).toBe('migrated');
    expect(
      classifySynchronizeTarget(probe({ publicTables: 108, fkCount: 20 })),
    ).toBe('migrated');
    expect(
      classifySynchronizeTarget(probe({ publicTables: 108, checkCount: 60 })),
    ).toBe('migrated');
    // just under both fingerprints and no registry: still sync-managed
    expect(
      classifySynchronizeTarget(
        probe({ publicTables: 101, fkCount: 19, checkCount: 59 }),
      ),
    ).toBe('sync-managed');
  });
});

describe('guardSynchronizeWithQuery', () => {
  it('synchronize OFF never probes (production boot unchanged)', async () => {
    const query = jest.fn(() =>
      Promise.reject(new Error('must not be called')),
    );
    await expect(
      guardSynchronizeWithQuery(query, { DB_SYNCHRONIZE: 'false' }),
    ).resolves.toBe(false);
    await expect(
      guardSynchronizeWithQuery(query, { NODE_ENV: 'production' }),
    ).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('empty DB boots with synchronize ON (explicit and default)', async () => {
    const logs: string[] = [];
    await expect(
      guardSynchronizeWithQuery(
        fakeQuery(probe()),
        { DB_SYNCHRONIZE: 'true' },
        (m) => logs.push(m),
      ),
    ).resolves.toBe(true);
    await expect(
      guardSynchronizeWithQuery(fakeQuery(probe()), {}, () => undefined),
    ).resolves.toBe(true);
    expect(logs[0]).toContain('empty database');
  });

  it('migrated DB is REFUSED with counts and remedy, before any DDL', async () => {
    await expect(
      guardSynchronizeWithQuery(fakeQuery(migrated), {
        DB_SYNCHRONIZE: 'true',
      }),
    ).rejects.toThrow(/REFUSING to boot.*MIGRATED/);
    await expect(
      guardSynchronizeWithQuery(fakeQuery(migrated), {
        DB_SYNCHRONIZE: 'true',
      }),
    ).rejects.toThrow(/FK=46 CHECK=223 indexes=435/);
    await expect(
      guardSynchronizeWithQuery(fakeQuery(migrated), {
        DB_SYNCHRONIZE: 'true',
      }),
    ).rejects.toThrow(/DB_SYNCHRONIZE=false/);
  });

  it('the production double opt-in does NOT override a migrated DB', async () => {
    await expect(
      guardSynchronizeWithQuery(fakeQuery(migrated), {
        DB_SYNCHRONIZE: 'true',
        DB_ALLOW_PROD_SYNCHRONIZE: 'true',
        NODE_ENV: 'production',
      }),
    ).rejects.toThrow(/No opt-in overrides this/);
  });

  it('default-on dev env pointed at a migrated DB is refused too', async () => {
    await expect(
      guardSynchronizeWithQuery(fakeQuery(migrated), {}),
    ).rejects.toThrow(/REFUSING/);
  });

  it('probe failure fails closed instead of booting blind', async () => {
    const query: SynchronizeQuery = () =>
      Promise.reject(new Error('connection refused'));
    await expect(
      guardSynchronizeWithQuery(query, { DB_SYNCHRONIZE: 'true' }),
    ).rejects.toThrow(/could not probe/);
  });
});

describe('guard wiring (no bypass path)', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'src/main.ts'), 'utf8');
  const appModule = fs.readFileSync(
    path.join(root, 'src/app.module.ts'),
    'utf8',
  );

  it('main.ts takes the synchronize lock before boot-leader/pre-ORM/NestFactory, releases after', () => {
    const guardAt = main.indexOf('await acquireSynchronizeLock()');
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(main.indexOf('acquireBootLeaderLock()'));
    expect(guardAt).toBeLessThan(main.indexOf('await dedupeDuplicateEmails()'));
    const nestAt = main.indexOf('NestFactory.create<NestExpressApplication>');
    expect(guardAt).toBeLessThan(nestAt);
    expect(main.indexOf('await syncLock.release();', nestAt)).toBeGreaterThan(
      nestAt,
    );
    expect(main).not.toContain('assertSynchronizeTargetSafe');
  });

  it('app.module runs synchronize DDL through the guard (direct boot covered)', () => {
    expect(appModule).toContain('TypeOrmModule.forRootAsync');
    expect(appModule).toContain(
      'synchronize: await runGuardedSynchronize(ALL_ENTITIES)',
    );
    expect(appModule).not.toContain('synchronize: resolveSynchronize()');
    expect(appModule).not.toContain('assertSynchronizeTargetSafe');
  });

  it('lock key is the same key run-all.sh holds (sync vs migrations exclude)', () => {
    const runAll = fs.readFileSync(
      path.join(root, 'migrations/run-all.sh'),
      'utf8',
    );
    expect(SYNCHRONIZE_LOCK_NAME).toBe('dn-run-all-migrations');
    expect(runAll).toContain(
      "pg_try_advisory_lock(hashtext('dn-run-all-migrations'))",
    );
  });
});

/** Fake lock client: scripted try-lock + probe, records order. */
function fakeLockFactory(
  opts: {
    probe?: SynchronizeProbe;
    tryLocked?: boolean;
    blockError?: Error;
  } = {},
) {
  const clients: {
    queries: string[];
    ended: boolean;
    emitError: () => void;
  }[] = [];
  const factory = (): SynchronizeLockClient => {
    const rec: { queries: string[]; ended: boolean; emitError: () => void } = {
      queries: [],
      ended: false,
      emitError: () => undefined,
    };
    let onError: ((e: Error) => void) | undefined;
    rec.emitError = () => onError?.(new Error('lock connection terminated'));
    clients.push(rec);
    const p = opts.probe ?? probe();
    return {
      connect: () => Promise.resolve(),
      end: () => {
        rec.ended = true;
        return Promise.resolve();
      },
      on: (_event, listener) => {
        onError = listener;
      },
      query: (sql: string) => {
        rec.queries.push(sql);
        if (sql.includes('pg_try_advisory_lock'))
          return Promise.resolve({
            rows: [{ locked: opts.tryLocked ?? true }],
          });
        if (sql.includes('pg_advisory_lock(')) {
          if (opts.blockError) return Promise.reject(opts.blockError);
          return Promise.resolve({ rows: [{ pg_advisory_lock: '' }] });
        }
        if (sql.includes('pg_advisory_unlock'))
          return Promise.resolve({ rows: [{ unlocked: true }] });
        if (sql.includes('FROM public.schema_migrations'))
          return Promise.resolve({ rows: [{ n: p.registryRows }] });
        if (sql.includes('registry_exists'))
          return Promise.resolve({
            rows: [
              {
                registry_exists: p.registryExists,
                public_tables: p.publicTables,
                fk_count: p.fkCount,
                check_count: p.checkCount,
                index_count: p.indexCount,
              },
            ],
          });
        return Promise.resolve({ rows: [] });
      },
    };
  };
  return { factory, clients };
}

const ON = { DB_SYNCHRONIZE: 'true' };

describe('acquireSynchronizeLock (multi-instance serialization)', () => {
  it('synchronize OFF: no lock, no connection (production untouched)', async () => {
    const { factory, clients } = fakeLockFactory();
    await expect(
      acquireSynchronizeLock({ DB_SYNCHRONIZE: 'false' }, factory),
    ).resolves.toBeNull();
    expect(clients).toHaveLength(0);
  });

  it('probe runs INSIDE the lock; release unlocks and ends the session', async () => {
    const { factory, clients } = fakeLockFactory();
    const handle = await acquireSynchronizeLock(ON, factory, () => undefined);
    expect(handle?.target).toBe('empty');
    const q = clients[0].queries;
    const lockAt = q.findIndex((x) => x.includes('pg_try_advisory_lock'));
    const probeAt = q.findIndex((x) => x.includes('registry_exists'));
    expect(q[0]).toContain('lock_timeout');
    expect(lockAt).toBeGreaterThan(-1);
    expect(probeAt).toBeGreaterThan(lockAt);
    await handle?.release();
    expect(q.some((x) => x.includes('pg_advisory_unlock'))).toBe(true);
    expect(clients[0].ended).toBe(true);
    await handle?.release(); // idempotent
  });

  it('one hold per process: main + factory share, no self-deadlock', async () => {
    const { factory, clients } = fakeLockFactory();
    const a = await acquireSynchronizeLock(ON, factory, () => undefined);
    const b = await acquireSynchronizeLock(ON, factory, () => undefined);
    expect(b).toBe(a);
    expect(clients).toHaveLength(1);
    await a?.release();
  });

  it('waits behind another holder, then re-probes under the lock', async () => {
    const { factory, clients } = fakeLockFactory({
      tryLocked: false,
      probe: probe({ publicTables: 101, fkCount: 5, checkCount: 15 }),
    });
    const logs: string[] = [];
    const handle = await acquireSynchronizeLock(ON, factory, (m) =>
      logs.push(m),
    );
    expect(handle?.target).toBe('sync-managed');
    expect(logs[0]).toContain('waiting to serialize');
    const q = clients[0].queries;
    expect(q.findIndex((x) => x.includes('registry_exists'))).toBeGreaterThan(
      q.findIndex((x) => x.includes('pg_advisory_lock(')),
    );
    await handle?.release();
  });

  it('migrated target refused under lock; session ended; retry not poisoned', async () => {
    const bad = fakeLockFactory({ probe: migrated });
    await expect(
      acquireSynchronizeLock(ON, bad.factory, () => undefined),
    ).rejects.toThrow(/REFUSING to boot.*MIGRATED/);
    expect(bad.clients[0].ended).toBe(true);
    const good = fakeLockFactory();
    const handle = await acquireSynchronizeLock(
      ON,
      good.factory,
      () => undefined,
    );
    expect(handle?.target).toBe('empty');
    await handle?.release();
  });

  it('lock wait timeout fails closed (no ungated synchronize)', async () => {
    const { factory, clients } = fakeLockFactory({
      tryLocked: false,
      blockError: new Error('canceling statement due to lock timeout'),
    });
    await expect(
      acquireSynchronizeLock(ON, factory, () => undefined),
    ).rejects.toThrow(/REFUSING synchronize boot.*lock timeout/);
    expect(clients[0].ended).toBe(true);
  });

  it('transaction-mode pooler refused: session lock cannot hold there', async () => {
    const { factory, clients } = fakeLockFactory();
    await expect(
      acquireSynchronizeLock(
        { ...ON, DB_POOL_MODE: 'transaction' },
        factory,
        () => undefined,
      ),
    ).rejects.toThrow(/transaction-mode pooler/);
    await expect(
      acquireSynchronizeLock(
        { ...ON, DATABASE_URL: 'postgres://u:p@host:6543/db' },
        factory,
        () => undefined,
      ),
    ).rejects.toThrow(/transaction-mode pooler/);
    expect(clients).toHaveLength(0);
  });
});

describe('runGuardedSynchronize (DDL under the lock)', () => {
  it('OFF: returns false, runner and lock untouched', async () => {
    const { factory, clients } = fakeLockFactory();
    const runner = jest.fn(() => Promise.resolve());
    await expect(
      runGuardedSynchronize(
        [],
        { DB_SYNCHRONIZE: 'false' },
        { factory, runner },
      ),
    ).resolves.toBe(false);
    expect(runner).not.toHaveBeenCalled();
    expect(clients).toHaveLength(0);
  });

  it('direct AppModule boot: DDL under lock, released after, options false', async () => {
    const { factory, clients } = fakeLockFactory();
    const runner = jest.fn(() => Promise.resolve());
    await expect(
      runGuardedSynchronize([], ON, { factory, runner, log: () => undefined }),
    ).resolves.toBe(false);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(
      clients[0].queries.some((x) => x.includes('pg_advisory_unlock')),
    ).toBe(true);
    expect(clients[0].ended).toBe(true);
  });

  it('under main hold: DDL once, lock NOT released by the factory', async () => {
    const { factory, clients } = fakeLockFactory();
    const handle = await acquireSynchronizeLock(ON, factory, () => undefined);
    const runner = jest.fn(() => Promise.resolve());
    await runGuardedSynchronize([], ON, {
      factory,
      runner,
      log: () => undefined,
    });
    await runGuardedSynchronize([], ON, {
      factory,
      runner,
      log: () => undefined,
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(clients).toHaveLength(1);
    expect(clients[0].ended).toBe(false);
    await handle?.release();
    expect(clients[0].ended).toBe(true);
  });

  it('DDL failure propagates and still releases a directly-held lock', async () => {
    const { factory, clients } = fakeLockFactory();
    const runner = jest.fn(() => Promise.reject(new Error('ddl boom')));
    await expect(
      runGuardedSynchronize([], ON, { factory, runner, log: () => undefined }),
    ).rejects.toThrow('ddl boom');
    expect(clients[0].ended).toBe(true);
  });

  it('lock connection death during DDL refuses to serve', async () => {
    const { factory, clients } = fakeLockFactory();
    const runner = jest.fn(() => {
      clients[0].emitError();
      return Promise.resolve();
    });
    await expect(
      runGuardedSynchronize([], ON, { factory, runner, log: () => undefined }),
    ).rejects.toThrow(/REFUSING to serve.*died during synchronize DDL/);
    expect(clients[0].ended).toBe(true);
  });
});
