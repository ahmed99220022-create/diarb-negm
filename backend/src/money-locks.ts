import { AsyncLocalStorage } from 'async_hooks';
import type { DataSource, EntityManager } from 'typeorm';

// Money-adversarial-3 (2026-12-21) — ONE shared parent lock for
// every money exit on an order/booking: wallet refund approve /
// direct / cancel-auto-approve / partial-offer, card-gateway
// createRefund + refund/dispute webhook, and settlement compute
// (create + mark-paid fingerprint). Each path used to lock only
// its own key (card-refund:<session>, parent row, settlement:
// <vendor>), so approve x card-create and settlement x pending
// card refund raced past each other's cap/reserve reads.
//
// Lock ORDER (global, deadlock-free):
//   settlement:<vendor> / commission-pay:<vendor>
//     -> refund-parent:<kind>:<id>   (this file)
//       -> card-refund:<sessionId>
//         -> wallet:<user>:<vendor> / parent row locks
// Commerce paths never take the settlement lock; card paths take
// settlement (when the vendor is known) BEFORE the parent lock;
// settlement compute takes parent locks (sorted) inside its tx
// after the vendor locks. The advisory lock is transaction-scoped
// (pg_advisory_xact_lock): it is held until the caller's tx
// commits, so a racer that waits re-reads committed state.

/** commission-pay:<vendor> — the lock auto-unfreeze holds across
 *  its eligibility recheck + claim, and every door that RAISES
 *  derived commission owed (commerce collection, card order/
 *  booking settle, commission-refund reversal) must commit under
 *  it, or a collection landing inside the unfreeze transaction
 *  unfreezes a debtor. */
export function commissionPayLockKey(vendorId: string): string {
  return `commission-pay:${vendorId}`;
}

/** Take commission-pay:<vendor> for one or more vendors (sorted,
 *  deduplicated) inside the caller's transaction.
 *  FAIL-CLOSED on empty keys (2026-12-24): an unresolved vendorId
 *  used to filter to zero ids and silently take NO lock while the
 *  caller settled as if locked — that now throws, so the money
 *  transition does not complete unlocked. Legacy unit fakes whose
 *  manager has no query() still get a no-op for a KNOWN vendor
 *  (production always passes a real transaction manager). */
export async function lockCommissionPay(
  em:
    | { query?: (sql: string, params?: unknown[]) => Promise<unknown> }
    | null
    | undefined,
  vendorIds: string | Array<string | null | undefined> | null | undefined,
): Promise<void> {
  const ids = [
    ...new Set(
      (Array.isArray(vendorIds) ? vendorIds : [vendorIds]).filter(
        (v): v is string => !!v,
      ),
    ),
  ].sort();
  if (ids.length === 0) throw new Error('commission-pay-lock-vendor-missing');
  if (!em || typeof em.query !== 'function') return;
  for (const id of ids)
    await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      commissionPayLockKey(id),
    ]);
}

export function refundParentLockKey(
  kind: 'order' | 'booking',
  id: string,
): string {
  return `refund-parent:${kind}:${id}`;
}

/** Take the parent advisory lock inside the caller's transaction.
 *  Legacy unit fakes whose manager has no query() get a no-op —
 *  their in-process mutexes still serialize the scenario. */
export async function lockRefundParent(
  em: { query?: (sql: string, params?: unknown[]) => Promise<unknown> },
  kind: 'order' | 'booking',
  id: string,
): Promise<void> {
  if (!id || typeof em?.query !== 'function') return;
  await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    refundParentLockKey(kind, id),
  ]);
}

// Money-adversarial-4 P1-1/P1-4 — ONE transaction context for a
// money transition. The adv3 locks were advisory-only: the lock
// lived in a ds.transaction while the effects (session save,
// refund marker, ledger row, parent update) committed on OTHER
// connections one by one, so a crash between two saves stranded
// half-applied money (refundedMinor saved, marker missing — the
// retry then capped at 0 and settlement paid the vendor on top
// of the customer's refund). Now the outermost money door opens
// the transaction, publishes its EntityManager here, and every
// nested moneyTx / vendor lock / card lock JOINS it instead of
// opening a sibling transaction: marker + effect + session save
// commit or roll back together. Notifications registered via
// afterMoneyCommit fire only after the outermost commit.
interface MoneyTxContext {
  em: EntityManager;
  afterCommit: Array<() => Promise<void>>;
}
const moneyTxAls = new AsyncLocalStorage<MoneyTxContext>();

export function currentMoneyEm(): EntityManager | null {
  return moneyTxAls.getStore()?.em ?? null;
}

/** Run fn inside the ambient money transaction if one exists,
 *  else open one on ds (legacy fakes without ds.transaction run
 *  fn(null) — their injected repos keep legacy behaviour). */
export async function joinMoneyTx<T>(
  ds: DataSource | null | undefined,
  fn: (em: EntityManager | null) => Promise<T>,
): Promise<T> {
  const ambient = moneyTxAls.getStore();
  if (ambient) return fn(ambient.em);
  if (!ds || typeof ds.transaction !== 'function') return fn(null);
  const ctx: MoneyTxContext = {
    em: null as unknown as EntityManager,
    afterCommit: [],
  };
  const out = await ds.transaction(async (tx) => {
    ctx.em = tx;
    return moneyTxAls.run(ctx, () => fn(tx));
  });
  for (const cb of ctx.afterCommit) {
    try {
      await cb();
    } catch {
      /* best-effort side effect; the money already committed */
    }
  }
  return out;
}

/** Defer a side effect (notification/push) until the ambient
 *  money transaction commits; run it now when there is none. */
export async function afterMoneyCommit(cb: () => Promise<void>): Promise<void> {
  const ambient = moneyTxAls.getStore();
  if (ambient) {
    ambient.afterCommit.push(cb);
    return;
  }
  await cb();
}

/** Advisory xact lock on the ambient transaction's connection
 *  when joining one (held to the OUTER commit — a sibling lock
 *  transaction would release before the joined writes commit and
 *  reopen the race), else a dedicated lock transaction as before. */
export async function withAdvisoryMoneyLock<T>(
  ds: DataSource | null | undefined,
  keys: string[],
  fn: (em: EntityManager | null) => Promise<T>,
): Promise<T> {
  const ambient = moneyTxAls.getStore();
  if (ambient) {
    for (const k of keys)
      await ambient.em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [k]);
    return fn(ambient.em);
  }
  if (!ds || typeof ds.transaction !== 'function') return fn(null);
  return joinMoneyTx(ds, async (em) => {
    for (const k of keys)
      await em!.query('SELECT pg_advisory_xact_lock(hashtext($1))', [k]);
    return fn(em);
  });
}

/** Wallet (customer x vendor) advisory lock key — one namespace
 *  for commerce credit/spend and card-gateway compensation. */
export function walletLockKey(userId: string, vendorId: string): string {
  return `wallet:${userId}:${vendorId}`;
}

// Money-adversarial-4 P2-5 — targeted audit-marker lookup. The
// refund_applied marker check used to load EVERY marker row into
// memory on every webhook/reversal (inside money locks). Query
// details->>'marker' directly (expression index in
// migrations/money-adv4-audit-marker-index.sql); legacy unit
// fakes without a query builder fall back to the in-memory scan
// over their seeded rows.
export interface AuditLike {
  details?: Record<string, unknown> | null;
  resourceId?: string | null;
  actorId?: string | null;
  createdAt?: Date | string | null;
}
interface AuditRepoLike {
  createQueryBuilder?: (alias: string) => {
    where: (sql: string, params?: Record<string, unknown>) => never;
  };
  find: (opts?: unknown) => Promise<AuditLike[]>;
}

export async function auditRowsByDetail(
  repo: AuditRepoLike,
  action: string,
  detailKey: string,
  detailValue: string,
): Promise<AuditLike[]> {
  // detailKey is interpolated as a JSON key literal — only a
  // plain identifier may reach SQL (callers pass literals).
  if (!/^[A-Za-z0-9_]+$/.test(detailKey))
    throw new Error('invalid audit detail key');
  const qbFactory = repo?.createQueryBuilder;
  if (typeof qbFactory === 'function') {
    try {
      const qb = qbFactory.call(repo, 'a') as unknown as {
        where: (sql: string, params: Record<string, unknown>) => unknown;
        andWhere: (sql: string, params: Record<string, unknown>) => unknown;
        getMany: () => Promise<AuditLike[]>;
      };
      qb.where('a.action = :action', { action });
      // gap-security: the detail key is a bound parameter, never
      // interpolated (a future caller passing request data as the
      // key must not become SQL). 'marker' keeps its literal form
      // so the expression index on (details ->> 'marker') matches.
      if (detailKey === 'marker')
        qb.andWhere("a.details ->> 'marker' = :v", { v: detailValue });
      else
        qb.andWhere('a.details ->> :k = :v', {
          k: detailKey,
          v: detailValue,
        });
      return await qb.getMany();
    } catch {
      /* fall through to the scan (fake QB shapes) */
    }
  }
  const rows = await repo
    .find({ where: { action } })
    .catch(() => [] as AuditLike[]);
  return rows.filter((a) => {
    const v = a.details?.[detailKey];
    return (typeof v === 'string' ? v : '') === detailValue;
  });
}

export async function auditMarkerExists(
  repo: AuditRepoLike,
  action: string,
  marker: string,
): Promise<boolean> {
  const rows = await auditRowsByDetail(repo, action, 'marker', marker);
  return rows.length > 0;
}

/** Savepoint guard for deferred side effects: snapshot the
 *  after-commit queue before a savepoint-scoped effect and drop
 *  anything it registered if the effect rolls back. */
export function snapshotAfterMoneyCommit(): number {
  return moneyTxAls.getStore()?.afterCommit.length ?? 0;
}
export function rollbackAfterMoneyCommit(snapshot: number): void {
  const ambient = moneyTxAls.getStore();
  if (ambient)
    ambient.afterCommit.length = Math.min(snapshot, ambient.afterCommit.length);
}
