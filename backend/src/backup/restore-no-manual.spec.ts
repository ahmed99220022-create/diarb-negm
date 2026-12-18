// Regression (Hassan item 1, 2026-12-18): the two backup-storage
// tables are excluded from every backup by design
// (EXCLUDED_TABLES in backup.service.ts), so a restore onto an empty
// DB used to leave the app unable to boot in production — the RLS
// boot gate refused with "platform_backup_chunks: missing;
// platform_backups: missing", and re-running migrations/run-all.sh
// did NOT fix it because the restored schema_migrations already
// records platform-backup.sql as applied (SKIP). The only way out
// was applying migrations/platform-backup.sql by hand, undocumented
// in the restore tool's output. Restore -> boot must need NO manual
// step: the restore tool itself recreates the excluded tables
// (empty, RLS on) inside the restore transaction, and
// platform-backup.sql is convergent in run-all.sh so any later
// migration run re-asserts them too.
import { readFileSync } from 'fs';
import { join } from 'path';

const {
  PLATFORM_BACKUP_TABLES,
  PLATFORM_BACKUP_DDL,
  backupStorageTablesToCreate,
} =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../tools/restore-backup.js') as {
    PLATFORM_BACKUP_TABLES: string[];
    PLATFORM_BACKUP_DDL: string;
    backupStorageTablesToCreate: (manifestTableNames: string[]) => string[];
  };

/** Statement set of a SQL file/string: comments stripped,
 *  whitespace collapsed, so formatting drift cannot hide real drift. */
function statements(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .sort();
}

describe('restore recreates the excluded backup-storage tables', () => {
  it('names exactly the two excluded tables', () => {
    expect(PLATFORM_BACKUP_TABLES).toEqual([
      'platform_backups',
      'platform_backup_chunks',
    ]);
  });

  it('creates both when the backup manifest lacks them (the normal case)', () => {
    expect(backupStorageTablesToCreate(['users', 'orders'])).toEqual([
      'platform_backups',
      'platform_backup_chunks',
    ]);
    expect(backupStorageTablesToCreate([])).toEqual([
      'platform_backups',
      'platform_backup_chunks',
    ]);
  });

  it('creates none when the manifest already carries them', () => {
    expect(
      backupStorageTablesToCreate([
        'users',
        'platform_backups',
        'platform_backup_chunks',
      ]),
    ).toEqual([]);
  });

  it('DDL is idempotent, enables RLS on both, and matches the migration', () => {
    expect(PLATFORM_BACKUP_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS public.platform_backups',
    );
    expect(PLATFORM_BACKUP_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS public.platform_backup_chunks',
    );
    expect(PLATFORM_BACKUP_DDL).toContain(
      'ALTER TABLE public.platform_backups ENABLE ROW LEVEL SECURITY',
    );
    expect(PLATFORM_BACKUP_DDL).toContain(
      'ALTER TABLE public.platform_backup_chunks ENABLE ROW LEVEL SECURITY',
    );
    // Single source of truth: the embedded DDL must not drift from
    // migrations/platform-backup.sql (the synchronize/migration
    // convergence contract documented at the top of that file).
    const migration = readFileSync(
      join(__dirname, '..', '..', 'migrations', 'platform-backup.sql'),
      'utf8',
    );
    expect(statements(PLATFORM_BACKUP_DDL)).toEqual(statements(migration));
  });
});

describe('platform-backup.sql is convergent in run-all.sh', () => {
  const runAll = readFileSync(
    join(__dirname, '..', '..', 'migrations', 'run-all.sh'),
    'utf8',
  );
  const convergentBlock =
    runAll.match(/CONVERGENT=\(\n([\s\S]*?)\n\)/)?.[1] ?? '';
  const convergentFiles = convergentBlock
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter((l) => l.endsWith('.sql'));

  it('re-runs on every invocation (a restored registry cannot skip it)', () => {
    expect(convergentFiles).toContain('platform-backup.sql');
  });

  it('verify-chain.sh convergent count matches run-all.sh', () => {
    const verifyChain = readFileSync(
      join(__dirname, '..', '..', 'migrations', 'verify-chain.sh'),
      'utf8',
    );
    const declared = Number(
      verifyChain.match(/^CONVERGENT_COUNT=(\d+)$/m)?.[1],
    );
    expect(declared).toBe(convergentFiles.length);
  });
});
