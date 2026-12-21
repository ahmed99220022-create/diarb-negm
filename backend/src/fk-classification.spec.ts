// DB hardening — every relationship column must be classified in
// backend/migrations/fk-classification.json (target table, FK class,
// delete policy) before it ships. The app has 203 relationship
// columns, 5 entity FKs + 31 hardening FKs (class B); the classification is the plan that
// stops the next column from becoming another unexamined dangling
// reference. Metadata-only, no DB connection.
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { ALL_ENTITIES } from './entities';

interface FkRow {
  table: string;
  column: string;
  target: string | null;
  class: string;
  deletePolicy: string;
}

describe('fk-classification manifest', () => {
  it('covers every *Id / *By column, with no stale rows', async () => {
    const manifest = JSON.parse(
      readFileSync(
        join(__dirname, '..', 'migrations', 'fk-classification.json'),
        'utf8',
      ),
    ) as { columns: FkRow[] };
    const classified = new Map(
      manifest.columns.map((r) => [`${r.table}.${r.column}`, r]),
    );

    const ds = new DataSource({
      type: 'postgres',
      entities: ALL_ENTITIES,
      synchronize: false,
    });
    await (
      ds as unknown as { buildMetadatas(): Promise<void> }
    ).buildMetadatas();
    const live = new Set<string>();
    for (const meta of ds.entityMetadatas) {
      for (const col of meta.columns) {
        if (
          col.propertyName.endsWith('Id') ||
          col.propertyName.endsWith('By')
        ) {
          live.add(`${meta.tableName}.${col.databaseName}`);
        }
      }
    }

    const unclassified = [...live].filter((k) => !classified.has(k)).sort();
    const stale = [...classified.keys()].filter((k) => !live.has(k)).sort();
    expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] });
    expect(live.size).toBe(220); // +wallet_ledger.reversesEntryId +6 stage3 columns classified late (semantic2)

    // Every row carries a decision, and only D-non-fk may lack a target.
    for (const r of manifest.columns) {
      expect(r.deletePolicy).toBeTruthy();
      if (r.class !== 'D-non-fk') expect(r.target).toBeTruthy();
    }
    const byClass = (c: string) =>
      manifest.columns.filter((r) => r.class === c).length;
    expect(byClass('A-existing-fk')).toBe(5);
    expect(byClass('B-uuid-ready')).toBe(36); // +wallet_ledger.reversesEntryId +orders.couponId (semantic2)
    expect(byClass('D-non-fk')).toBe(24); // +support_tickets.disputeRefId polymorphic
    expect(byClass('C-varchar-convert-first')).toBe(112); // +job_application_attempts (2) +vendor_recruiter_history vendor/employee (semantic2)
    expect(byClass('E-actor')).toBe(43); // +vendor_recruiter_history.createdById (semantic2)
  });
});
