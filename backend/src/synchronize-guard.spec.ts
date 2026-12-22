import * as fs from 'fs';
import * as path from 'path';
import {
  classifySynchronizeTarget,
  guardSynchronizeWithQuery,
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

  it('synchronize-built DB (entity baseline FK 5 / CHECK 17) stays bootable', () => {
    expect(
      classifySynchronizeTarget(
        probe({
          publicTables: 101,
          fkCount: 5,
          checkCount: 17,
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

  it('main.ts guards before boot-leader/pre-boot mutations and NestFactory', () => {
    const guardAt = main.indexOf('await assertSynchronizeTargetSafe()');
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(main.indexOf('acquireBootLeaderLock()'));
    expect(guardAt).toBeLessThan(main.indexOf('await dedupeDuplicateEmails()'));
    expect(guardAt).toBeLessThan(
      main.indexOf('NestFactory.create<NestExpressApplication>'),
    );
  });

  it('app.module resolves TypeORM options through the guard (direct boot covered)', () => {
    expect(appModule).toContain('TypeOrmModule.forRootAsync');
    expect(appModule).toContain('await assertSynchronizeTargetSafe()');
    expect(appModule).not.toContain('synchronize: resolveSynchronize()');
  });
});
