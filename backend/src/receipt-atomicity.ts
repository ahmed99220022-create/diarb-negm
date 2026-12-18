// R3 fix F1a — ذرّية الإيصالات والمدفوعات (R3-D114/D115/D116/D117/
// D126/D127/D128/D204/D301/D402).
//
// Root cause of every defect in this family: check-then-act with no
// serialisation. Two concurrent requests both read «pending», both
// passed the gate, and both ran the side effects — subscription
// paidUntil extended per winner, delivery creation hit the unique
// index as a bare 500, confirm-vs-reject both «succeeded» and left
// an inconsistent state, and the customer notification fired once
// per racer.
//
// The fix has two layers, mirroring the R2-D201 invitation pattern
// (row lock inside a transaction, loser gets a clear Arabic 409,
// notification only from the winner):
//
// 1. `runReceiptSerialized` — a per-entity in-process mutex. Every
//    receipt/payment transition for one order / booking /
//    subscription receipt (submit, confirm, reject, cancel,
//    status PATCH) runs one-at-a-time, INCLUDING its notifications,
//    so exactly one winner produces exactly one notification set.
//    A caller that arrived while another transition for the same
//    entity was in flight is flagged `contended`: when it then
//    finds the state already decided it gets a clear Arabic 409 —
//    while a genuinely sequential repeat (nothing in flight) keeps
//    the documented idempotent contract (order/booking confirm
//    replay returns as-is, same-number receipt re-submit returns
//    the pending receipt, subscription re-confirm stays 409).
//    Reference-keyed submits also take a `receipt-ref:<norm>` key
//    (R4-D409: method deliberately NOT in the key — codes differ per
//    surface, 'wallet' vs 'vodafone_cash') so the same reference
//    racing across DIFFERENT records AND types (order/booking/
//    subscription/ad, the S4 anti-fraud rule) serialises too. The
//    cross-table check + DB claim live in payment-reference.ts.
//
// 2. Conditional DB claims at each transition (UPDATE … WHERE the
//    pre-state still holds, affected-row check) in the callers —
//    the multi-instance backstop: even if two processes race, one
//    claim wins and the loser is mapped to the same Arabic 409
//    before any money/notification side effect runs. The existing
//    partial unique indexes (live receipt reference/photo,
//    deliveries.orderId) stay as the final backstop and their
//    23505s are mapped to 409 / existing-row, never a bare 500.

interface LockEntry {
  tail: Promise<void>;
  count: number;
}

const locks = new Map<string, LockEntry>();

/**
 * Run `fn` holding every key in `keys` (acquired in the given
 * order — callers always pass entity key first, reference key
 * second, so no lock-order cycle exists). `contended` is true when
 * at least one key was already held/queued at arrival time, i.e.
 * this call raced another transition for the same entity.
 */
export async function runReceiptSerialized<T>(
  keys: string[],
  fn: (contended: boolean) => Promise<T>,
): Promise<T> {
  const uniq = [...new Set(keys.filter(Boolean))];
  if (!uniq.length) return fn(false);
  // Contention is judged at ARRIVAL, before queueing: a burst of N
  // simultaneous calls sees exactly one uncontended winner.
  const contended = uniq.some((k) => (locks.get(k)?.count ?? 0) > 0);
  const releases: Array<() => void> = [];
  try {
    // Register on EVERY key synchronously at arrival (before any
    // await), so a racer arriving a microtask later already sees
    // this call on the shared reference key too — then queue on the
    // previous holders in key order.
    const prevs: Promise<void>[] = [];
    for (const key of uniq) {
      let entry = locks.get(key);
      if (!entry) {
        entry = { tail: Promise.resolve(), count: 0 };
        locks.set(key, entry);
      }
      entry.count += 1;
      prevs.push(entry.tail);
      let release!: () => void;
      entry.tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      releases.push(() => {
        entry.count -= 1;
        if (entry.count <= 0 && locks.get(key) === entry) locks.delete(key);
        release();
      });
    }
    for (const prev of prevs) await prev;
    return await fn(contended);
  } finally {
    // Release in reverse acquisition order.
    for (const release of releases.reverse()) release();
  }
}

/** Arabic 409 messages for the receipt-decision races. */
export const RECEIPT_CONFLICT_AR = {
  orderAlreadyConfirmed:
    'إيصال الطلب ده اتأكد خلاص — التأكيد بيحصل مرة واحدة بس',
  orderAlreadyDecided:
    'إيصال الطلب ده اتاخد فيه قرار خلاص — راجع حالة الطلب قبل ما تحاول تاني',
  bookingAlreadyConfirmed:
    'إيصال الحجز ده اتأكد خلاص — التأكيد بيحصل مرة واحدة بس',
  bookingAlreadyDecided:
    'إيصال الحجز ده اتاخد فيه قرار خلاص — راجع حالة الحجز قبل ما تحاول تاني',
  receiptAlreadySubmitted:
    'الإيصال ده اتبعت خلاص وهو بانتظار تأكيد التاجر — مفيش داعي تبعته تاني',
  subscriptionReceiptDecided: (statusAr: string) =>
    `إيصال الاشتراك ده ${statusAr} خلاص — القرار بيحصل مرة واحدة بس`,
  subscriptionReceiptPending:
    'في إيصال اشتراك معلّق بانتظار تأكيد المالك — استنى القرار عليه الأول',
  commissionReceiptPending:
    'في إيصال عمولة معلّق بانتظار تأكيد المالك — استنى القرار عليه الأول',
  duplicateReference:
    'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
  orderCancelled: 'الطلب ده اتلغى خلاص — مفيش إجراء تاني عليه',
  orderAlreadyCancelled: 'الطلب ده ملغي خلاص — الإلغاء بيحصل مرة واحدة بس',
} as const;
