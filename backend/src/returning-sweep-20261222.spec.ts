import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { returningRows } from './auth/session-revoke';

// RETURNING sweep 2026-12-22 (whole backend/src, base 2a5d6a52).
// TypeORM 1.1.3 pg driver (PostgresQueryRunner.query): UPDATE/DELETE
// resolve as [rows, rowCount] ALWAYS (RETURNING or not); INSERT and
// SELECT resolve as the rows array. Proven on a real synthetic PG:
//   INSERT..RETURNING miss -> []
//   UPDATE..RETURNING miss -> [[], 0]   (length 2, never 0)
//   DELETE..RETURNING miss -> [[], 0]
// Every site that treated an UPDATE/DELETE..RETURNING result as the
// rows array therefore saw length===2 forever: CAS/lease checks
// always "succeeded", counts were a constant 2, batch prunes broke
// after the first batch, rows[0] was the rows array itself (fields
// undefined), and consumePreviewApproval never refused a missing
// one-time preview approval. Fix: returningRows() at every
// consumption site (INSERT sites wrapped too, for uniformity).
describe('returning sweep 2026-12-22', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
  const count = (src: string, needle: string) => src.split(needle).length - 1;

  it('returningRows unwraps tuple, passes rows, empties junk', () => {
    expect(returningRows([[{ id: 'a' }], 1])).toEqual([{ id: 'a' }]);
    expect(returningRows([[], 0])).toEqual([]);
    expect(returningRows([{ id: 'a' }, { id: 'b' }])).toEqual([
      { id: 'a' },
      { id: 'b' },
    ]);
    expect(returningRows([])).toEqual([]);
    expect(returningRows(undefined)).toEqual([]);
    expect(returningRows(null)).toEqual([]);
    expect(returningRows('x')).toEqual([]);
  });

  // Per-file consumption-site counts (import line excluded by
  // counting call sites with the generic argument or parenthesis).
  const pins: Array<[string, number]> = [
    // insert claim + stale CAS takeover + preview-approval consume
    ['action-registry/action-executor.service.ts', 3],
    ['audit-hash-chain.ts', 1],
    // 2 revoke (dynmig5) + otp prune + session-prune batch helper
    ['auth/auth.module.ts', 4],
    // reap + finish lease + fail lease + delete + chunk insert
    ['backup/backup.service.ts', 5],
    // 2 stock restock + waitlist orphan sweep
    ['commerce/commerce.module.ts', 3],
    // orphan-notification delete + retention delete
    ['people/people.module.ts', 2],
    ['reviews/reviews.module.ts', 2],
    // reserve + release + claimOnce
    ['scale/shared-limiter.ts', 3],
    ['mail/mailer.service.ts', 2],
    ['whatsapp/whatsapp.module.ts', 2],
  ];
  it.each(pins)('%s unwraps >= %i RETURNING results', (rel, min) => {
    const src = read(rel);
    const calls = count(src, 'returningRows<') + count(src, 'returningRows(');
    expect(calls).toBeGreaterThanOrEqual(min);
  });

  it('no RETURNING site in backend/src consumes the raw result', () => {
    const offenders: string[] = [];
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    for (const file of walk(__dirname)) {
      if (!file.endsWith('.ts') || file.endsWith('.spec.ts')) continue;
      const src = readFileSync(file, 'utf8');
      const lines = src.split('\n');
      lines.forEach((line, i) => {
        if (!line.includes('RETURNING')) return;
        const trimmed = line.trim();
        if (
          trimmed.startsWith('//') ||
          trimmed.startsWith('*') ||
          trimmed.startsWith('/*')
        )
          return;
        const rel = file.slice(__dirname.length + 1);
        // auth session-prune: the 7 DELETE..RETURNING statements are
        // passed to the local batch() helper, which unwraps once
        // (pinned by the auth count above: helper + otp + 2 revoke).
        if (rel === 'auth/auth.module.ts' && i + 1 >= 733 && i + 1 <= 810)
          return;
        const before = src
          .split('\n')
          .slice(Math.max(0, i - 40), i + 1)
          .join('\n');
        const after = lines.slice(i, i + 40).join('\n');
        const ok =
          before.includes('returningRows') ||
          /\]:\s*\[/.test(before) || // tuple destructure const [rows]: [T[], number]
          after.includes('returningRows') ||
          after.includes('.rows'); // pg-client {rows} contract (reliability)
        if (!ok) offenders.push(`${rel}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  // Real-PG proof, synthetic only. Runs when RET_SWEEP_TEST_DB_URL
  // points at a disposable Postgres (local throwaway / Actions
  // service); otherwise skipped and NOT a pass (see sweep report).
  const url = process.env.RET_SWEEP_TEST_DB_URL;
  const pgIt = url ? it : it.skip;
  pgIt(
    'real PG: driver shapes + returningRows on miss/hit per verb',
    async () => {
      const { DataSource } = await import('typeorm');
      const ds = new DataSource({
        type: 'postgres',
        url,
        synchronize: false,
      });
      await ds.initialize();
      try {
        await ds.query('DROP TABLE IF EXISTS ret_sweep_probe');
        await ds.query(
          'CREATE TABLE ret_sweep_probe (id int PRIMARY KEY, n int NOT NULL)',
        );
        // INSERT..RETURNING: rows array (claim-style consumption).
        const insHit: unknown = await ds.query(
          'INSERT INTO ret_sweep_probe VALUES (1, 10) ON CONFLICT DO NOTHING RETURNING id',
        );
        expect(insHit).toEqual([{ id: 1 }]);
        const insMiss: unknown = await ds.query(
          'INSERT INTO ret_sweep_probe VALUES (1, 10) ON CONFLICT DO NOTHING RETURNING id',
        );
        expect(insMiss).toEqual([]);
        expect(returningRows(insMiss)).toEqual([]);
        // UPDATE..RETURNING (stock/lease/CAS style): tuple.
        const updHit: unknown = await ds.query(
          'UPDATE ret_sweep_probe SET n = n + 5 WHERE id = 1 RETURNING n',
        );
        expect(updHit).toEqual([[{ n: 15 }], 1]);
        expect(returningRows<{ n: number }>(updHit)).toEqual([{ n: 15 }]);
        const updMiss: unknown = await ds.query(
          'UPDATE ret_sweep_probe SET n = n + 5 WHERE id = 99 RETURNING n',
        );
        expect(updMiss).toEqual([[], 0]);
        // The pre-fix bug: length was 2 on a miss, so every
        // `if (!rows.length)` guard passed.
        expect((updMiss as unknown[]).length).toBe(2);
        expect(returningRows(updMiss)).toEqual([]);
        // DELETE..RETURNING (preview-approval consume style): tuple.
        const delMiss: unknown = await ds.query(
          'DELETE FROM ret_sweep_probe WHERE id = 99 RETURNING id',
        );
        expect(delMiss).toEqual([[], 0]);
        expect(returningRows(delMiss)).toEqual([]);
        const delHit: unknown = await ds.query(
          'DELETE FROM ret_sweep_probe WHERE id = 1 RETURNING id',
        );
        expect(returningRows<{ id: number }>(delHit)).toEqual([{ id: 1 }]);
        await ds.query('DROP TABLE IF EXISTS ret_sweep_probe');
      } finally {
        await ds.destroy();
      }
    },
    60_000,
  );
});
