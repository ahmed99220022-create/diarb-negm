// Coverage-service recruiter-uuid convergence (2026-12-22):
// regression pins for the reliability7-proof defect — a
// synchronize-built (pre-backup7 entity) vendor_recruiter_history
// carried varchar vendorId/employeeId/createdById, so the applied
// coverage-service-20261221.sql backfill died on varchar = uuid.
// The fix is a NEW migration chained BEFORE it that converts the
// columns to uuid fail-closed; the applied file is untouched and
// the entity already declares uuid. DB behaviour (legacy/fresh/
// migration schemas, non-uuid refusal, idempotent re-run) is
// proven on isolated Postgres in the fix report, not here.
import { readFileSync } from 'fs';
import { join } from 'path';

const MIGRATIONS = join(__dirname, '..', 'migrations');
const read = (p: string) => readFileSync(p, 'utf8');
const NEW_FILE = 'coverage-service-recruiter-uuid-20261222.sql';
const APPLIED_FILE = 'coverage-service-20261221.sql';

describe('coverage-service recruiter-uuid convergence', () => {
  const sql = read(join(MIGRATIONS, NEW_FILE));

  it('is chained immediately before the applied coverage-service file in both runners', () => {
    for (const script of ['run-all.sh', 'verify-chain.sh']) {
      const chain = [
        ...read(join(MIGRATIONS, script)).matchAll(
          /^\s{2}([a-z0-9-]+\.sql)$/gm,
        ),
      ].map((m) => m[1]);
      const at = chain.indexOf(NEW_FILE);
      expect(at).toBeGreaterThan(-1);
      expect(chain[at + 1]).toBe(APPLIED_FILE);
      expect(chain.filter((f) => f === NEW_FILE)).toHaveLength(1);
    }
  });

  it('converts all three drifted columns to uuid, fail-closed', () => {
    for (const col of ['vendorId', 'employeeId', 'createdById']) {
      expect(sql).toContain(`'${col}'`);
    }
    expect(sql).toMatch(/ALTER COLUMN %I TYPE uuid USING %I::uuid/);
    // Non-uuid values and NULL vendorId abort with a count; the
    // file never deletes, NULLs or rewrites a value to get past.
    expect(sql).toMatch(/RAISE EXCEPTION[\s\S]*not well-formed uuids/);
    expect(sql).toMatch(/RAISE EXCEPTION[\s\S]*NULL "vendorId"/);
    expect(sql).not.toMatch(/\bDELETE\b|\bUPDATE\b/);
    // Strict uuid shape, not the applied file's loose 36-char one.
    expect(sql).toContain(
      '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}',
    );
  });

  it('is a no-op when the table is absent or already uuid, and re-asserts RLS', () => {
    expect(sql).toMatch(/to_regclass\('public\.vendor_recruiter_history'\)/);
    expect(sql).toMatch(/col_type <> 'uuid'/);
    expect(sql).toMatch(
      /ALTER TABLE vendor_recruiter_history ENABLE ROW LEVEL SECURITY/,
    );
    expect(sql).not.toMatch(/^CREATE TABLE/m);
    // The recruiter-history indexes are created by the applied
    // file immediately after this one; re-declaring them here
    // duplicated the names across the chain and failed
    // verify-chain's static duplicate-index check (388/1).
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX/);
    const applied = read(join(MIGRATIONS, APPLIED_FILE));
    expect(applied).toContain('IDX_vendor_recruiter_history_vendor_from');
    expect(applied).toContain('IDX_vendor_recruiter_history_employee');
  });

  it('entity and applied migration already agree on uuid (no drift left in code)', () => {
    const entities = read(join(__dirname, 'entities.ts'));
    const history = entities.slice(
      entities.indexOf('export class VendorRecruiterHistory'),
    );
    expect(history).toMatch(/@Column\(\{ type: 'uuid' \}\) vendorId/);
    expect(history).toMatch(
      /@Column\(\{ type: 'uuid', nullable: true \}\) employeeId/,
    );
    expect(history).toMatch(
      /@Column\(\{ type: 'uuid', nullable: true \}\) createdById/,
    );
    const applied = read(join(MIGRATIONS, APPLIED_FILE));
    expect(applied).toMatch(/"vendorId" uuid NOT NULL/);
  });

  it('README documents the new file and its position hazard', () => {
    const readme = read(join(MIGRATIONS, 'README.md'));
    expect(readme).toContain(NEW_FILE);
    expect(readme.indexOf(NEW_FILE)).toBeLessThan(readme.indexOf(APPLIED_FILE));
  });
});
