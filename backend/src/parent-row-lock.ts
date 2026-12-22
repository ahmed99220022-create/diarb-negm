// Legacy-delete child-insert window (2026-12-22) — the delete
// paths lock the parent row FOR UPDATE and recount children inside
// the delete transaction, but a child inserted AFTER the recount
// still orphaned when the child column has no FK (varchar *Id
// columns: vendors.categoryId, job_applications.jobId,
// employees.departmentId/managerId, users.customRoleId,
// delivery_company_payments.companyId, deliveries.companyIdSnapshot)
// — proven live on synthetic PG: parent FOR UPDATE held, recount 0,
// child insert commits, delete commits, 1 orphan.
//
// The shared lock is the parent ROW itself: the creator locks the
// parent FOR SHARE (pessimistic_read) inside the same transaction
// that inserts/repoints the child and re-proves the parent still
// exists under that lock. Creator-first: the delete's FOR UPDATE
// waits, then its recount sees the committed child and refuses.
// Delete-first: the creator's FOR SHARE waits, then finds no row
// and refuses the insert. FK-backed children (uuid columns added
// by ultimate-db-hardening.sql) already get this from Postgres —
// the FK insert takes KEY SHARE on the parent, which conflicts
// with FOR UPDATE, and the loser fails the FK check — so those
// paths need no code here. Paths that already lock the parent
// FOR UPDATE in their insert transaction (order/booking vs
// product, delivery accept/assign vs courier) are likewise
// already closed.
//
// Unit fakes: only a real, initialized DataSource takes the lock
// transaction; fakes without isInitialized run fn(null) and the
// caller falls back to its injected repositories, exactly like
// the money-lock helpers.
import type { DataSource, EntityManager, EntityTarget } from 'typeorm';

export interface ParentRef {
  entity: EntityTarget<never>;
  id: string | null | undefined;
  /** Error thrown when the parent vanished under the lock. */
  missing: () => Error;
}

/**
 * Run fn inside a transaction holding FOR SHARE on every listed
 * parent row (locked in a stable entity+id order so multi-parent
 * creators cannot deadlock each other), after re-proving each
 * parent exists. fn receives the transaction manager and the
 * locked parent rows aligned with `parents` (null entries for
 * skipped refs). With no real DataSource, fn(null, []) runs
 * unlocked — legacy unit fakes only.
 */
export async function withParentRowsAlive<T>(
  ds: DataSource | null | undefined,
  parents: ParentRef[],
  fn: (
    tx: EntityManager | null,
    locked: Array<Record<string, unknown> | null>,
  ) => Promise<T>,
): Promise<T> {
  const refs = parents.filter((p) => !!p.id);
  if (
    !refs.length ||
    !ds ||
    (ds as { isInitialized?: boolean }).isInitialized !== true ||
    typeof ds.transaction !== 'function'
  ) {
    return fn(null, parents.map(() => null));
  }
  const order = [...refs].sort((a, b) => {
    const ka = `${(a.entity as { name?: string }).name ?? ''}:${a.id}`;
    const kb = `${(b.entity as { name?: string }).name ?? ''}:${b.id}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return ds.transaction(async (tx) => {
    const locked: Array<Record<string, unknown> | null> = parents.map(
      () => null,
    );
    for (const p of order) {
      const row = await tx.findOne(p.entity, {
        where: { id: p.id } as never,
        lock: { mode: 'pessimistic_read' },
      });
      if (!row) throw p.missing();
      // Map back to the caller's original index (refs may be a
      // filtered subset of parents).
      locked[parents.indexOf(p)] = row as Record<string, unknown>;
    }
    return fn(tx, locked);
  });
}
