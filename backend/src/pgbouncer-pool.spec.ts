// PgBouncer transaction-mode pool/503 fixes (2026-12-22, proven
// synthetic against real PgBouncer 1.26.2 + two replicas):
// session advisory locks leaked onto the pooler server session,
// vanilla pooler rejected the app's startup timeout parameters,
// and pooler queueing errors were not classified as the graceful
// 503 + Retry-After overload contract.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  isDbUnavailable,
  isPoolCheckoutTimeout,
} from './http-exception-filter';
import { resolveDbPoolConfig } from './scale/scale-config';
import { trySessionAdvisoryLock } from './session-advisory-lock';

const src = (rel: string): string => readFileSync(join(__dirname, rel), 'utf8');

describe('pgbouncer transaction-mode pool contract', () => {
  it('classifies pooler queueing as pool-timeout 503', () => {
    expect(
      isPoolCheckoutTimeout(
        new Error('query_wait_timeout: client waiting too long'),
      ),
    ).toBe(true);
    expect(
      isPoolCheckoutTimeout(
        new Error('timeout exceeded when trying to connect'),
      ),
    ).toBe(true);
    expect(isPoolCheckoutTimeout(new Error('syntax error'))).toBe(false);
  });

  it('classifies pooler cap/startup errors as DB-unavailable 503', () => {
    expect(
      isDbUnavailable(
        new Error('no more connections allowed (max_client_conn)'),
      ),
    ).toBe(true);
    expect(
      isDbUnavailable(
        new Error('unsupported startup parameter: statement_timeout'),
      ),
    ).toBe(true);
    expect(isDbUnavailable(new Error('duplicate key value'))).toBe(false);
  });

  it('transaction mode warns about required track_extra_parameters', () => {
    const cfg = resolveDbPoolConfig({
      DB_POOL_MODE: 'transaction',
      SCHEDULER_LOCK_DATABASE_URL: 'postgres://u:p@db.internal:5432/app',
    });
    expect(
      cfg.warnings.some(
        (w) =>
          w.includes(
            'track_extra_parameters=statement_timeout,lock_timeout,' +
              'idle_in_transaction_session_timeout',
          ) && w.includes('query_wait_timeout'),
      ),
    ).toBe(true);
    const session = resolveDbPoolConfig({});
    expect(
      session.warnings.some((w) => w.includes('track_extra_parameters')),
    ).toBe(false);
  });

  it('email-code lock rides the helper, never pooled session/SET', () => {
    const auth = src('auth/auth.module.ts');
    const lock = auth.slice(
      auth.indexOf('private async withEmailCodeLock'),
      auth.indexOf('private canonicalInbox'),
    );
    expect(lock).toContain('trySessionAdvisoryLock');
    expect(lock).toContain('blocking: true');
    expect(lock).not.toContain('pg_advisory_lock(');
    expect(lock).not.toContain('pg_advisory_unlock');
    expect(lock).not.toContain('"SET lock_timeout');
    const helper = src('session-advisory-lock.ts');
    expect(helper).toContain('pg_advisory_xact_lock');
    expect(helper).toContain('SET LOCAL lock_timeout');
  });

  it('session locks ride the helper, not pooled runners', () => {
    for (const rel of [
      'single-flight.ts',
      'audit-hash-chain.ts',
      'backup/backup.service.ts',
      'backup/backup-restore.ts',
    ]) {
      const body = src(rel);
      expect(body).toContain('trySessionAdvisoryLock');
      expect(body).not.toContain('pg_try_advisory_lock');
    }
    const scheduler = src('people/subscription-scheduler.service.ts');
    expect(scheduler).toContain('transactionPoolMode()');
  });

  it('transaction mode without dedicated lock URL fails closed', async () => {
    await expect(
      trySessionAdvisoryLock({ createQueryRunner: () => ({}) }, 'dn-test', {
        env: { DB_POOL_MODE: 'transaction' },
      }),
    ).rejects.toThrow('SCHEDULER_LOCK_DATABASE_URL');
  });

  it('transaction mode uses the dedicated client for lock/unlock', async () => {
    const queries: string[] = [];
    let ended = false;
    const handle = await trySessionAdvisoryLock(null, 'dn-test', {
      env: {
        DB_POOL_MODE: 'transaction',
        SCHEDULER_LOCK_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/app',
      },
      factory: () => ({
        connect: () => Promise.resolve(),
        query: (sql: string) => {
          queries.push(sql);
          return Promise.resolve({
            rows: [{ locked: true, unlocked: true }],
          });
        },
        end: () => {
          ended = true;
          return Promise.resolve();
        },
      }),
    });
    expect(handle?.locked).toBe(true);
    await handle?.release();
    await handle?.release();
    expect(queries).toEqual([
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
    ]);
    expect(ended).toBe(true);
  });

  it('session mode keeps pooled runner; unlock miss terminates', async () => {
    const queries: string[] = [];
    let released = false;
    const ds = {
      createQueryRunner: () => ({
        connect: () => Promise.resolve(),
        query: (sql: string) => {
          queries.push(sql);
          if (sql.includes('pg_try_advisory_lock'))
            return Promise.resolve([{ locked: true }]);
          if (sql.includes('pg_advisory_unlock'))
            return Promise.resolve([{ unlocked: false }]);
          return Promise.resolve([]);
        },
        release: () => {
          released = true;
          return Promise.resolve();
        },
      }),
    };
    const handle = await trySessionAdvisoryLock(ds, 20261220, { env: {} });
    expect(handle?.locked).toBe(true);
    await handle?.release();
    expect(queries[0]).toContain('$1::bigint');
    expect(queries.some((q) => q.includes('pg_terminate_backend'))).toBe(true);
    expect(released).toBe(true);
  });

  it('session-mode fake without runner stays no-lock (undefined)', async () => {
    await expect(
      trySessionAdvisoryLock({}, 'dn-test', { env: {} }),
    ).resolves.toBeUndefined();
  });
});
