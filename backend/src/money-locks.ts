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
