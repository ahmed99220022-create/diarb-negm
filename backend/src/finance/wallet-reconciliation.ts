// Global money slice (2026-12-15, local only): wallet-ledger
// reconciliation — a READ-ONLY integrity audit over wallet_ledger.
// The ledger balance is the SUM of rows per (userId, vendorId) and
// the remaining on a refund request is the SUM per refundRequestId
// (entities.ts); nothing ever verified those sums, the balanceAfter
// chain, sign conventions, or duplicate idempotency keys after the
// fact — the negative-ledger alarm only fires on a live read/spend.
// This pure function (no Nest, no DB — finance-buckets pattern)
// reports every anomaly it can prove from the rows alone; it never
// repairs money. Amounts are compared in piasters (bigint) so a
// 0.01 drift is a finding, not float noise.
import { toPiasters, fromPiasters } from '../money';

export interface WalletLedgerRow {
  id: string;
  userId: string;
  vendorId: string;
  refundRequestId?: string | null;
  orderId?: string | null;
  bookingId?: string | null;
  kind: string;
  amount: number | string;
  balanceAfter: number | string;
  createdAt: Date | string;
}

export type WalletIssueKind =
  | 'negative_wallet'
  | 'negative_request_remaining'
  | 'duplicate_refund_credit'
  | 'duplicate_wallet_spend'
  | 'duplicate_spend_reversal'
  | 'balance_after_drift'
  | 'zero_amount'
  | 'sign_mismatch'
  | 'missing_request_link'
  | 'unknown_kind';

export interface WalletIssue {
  kind: WalletIssueKind;
  userId: string | null;
  vendorId: string | null;
  refundRequestId: string | null;
  orderId: string | null;
  entryIds: string[];
  /** EGP, signed where meaningful (sum / drift delta). */
  amount: number | null;
}

const CREDIT_KINDS = new Set(['refund_credit', 'spend_reversal']);
const DEBIT_KINDS = new Set(['wallet_spend', 'cash_payout', 'vendor_payout']);

export function reconcileWalletLedger(rows: WalletLedgerRow[], issueCap = 200) {
  const issues: WalletIssue[] = [];
  const issueCounts: Record<string, number> = {};
  const add = (i: WalletIssue) => {
    issueCounts[i.kind] = (issueCounts[i.kind] ?? 0) + 1;
    if (issues.length < issueCap) issues.push(i);
  };
  const byTime = [...rows].sort((a, b) => {
    const t = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    return t !== 0 ? t : String(a.id).localeCompare(String(b.id));
  });
  // Gap 2026-12-17: rows written in ONE transaction share the tx
  // timestamp (now()) and uuid ids are random, so uuid order
  // scrambled the balanceAfter chain and flagged false drift on a
  // healthy ledger. Within one timestamp, order each wallet's rows
  // by the only chain that can be real: the next row is the one
  // whose balanceAfter = clamp(running + amount). If no row fits,
  // keep uuid order and the drift check below flags it as before.
  const sorted: WalletLedgerRow[] = [];
  {
    const runningByWallet = new Map<string, bigint>();
    let i = 0;
    while (i < byTime.length) {
      const t = new Date(byTime[i].createdAt).getTime();
      let j = i;
      while (j < byTime.length && new Date(byTime[j].createdAt).getTime() === t)
        j++;
      const group = byTime.slice(i, j);
      while (group.length) {
        const idx = group.findIndex((r) => {
          const run =
            (runningByWallet.get(`${r.userId}|${r.vendorId}`) ?? 0n) +
            toPiasters(r.amount);
          return toPiasters(r.balanceAfter) === (run < 0n ? 0n : run);
        });
        const [next] = group.splice(idx >= 0 ? idx : 0, 1);
        const key = `${next.userId}|${next.vendorId}`;
        runningByWallet.set(
          key,
          (runningByWallet.get(key) ?? 0n) + toPiasters(next.amount),
        );
        sorted.push(next);
      }
      i = j;
    }
  }

  const wallets = new Map<
    string,
    {
      userId: string;
      vendorId: string;
      sum: bigint;
      running: bigint;
      ids: string[];
    }
  >();
  const requests = new Map<
    string,
    { sum: bigint; ids: string[]; userId: string; vendorId: string }
  >();
  const dupKeys = new Map<string, WalletLedgerRow[]>();
  let totalCredit = 0n;
  let totalDebit = 0n;

  for (const r of sorted) {
    const amt = toPiasters(r.amount);
    if (amt > 0n) totalCredit += amt;
    else if (amt < 0n) totalDebit += -amt;
    const base = {
      userId: r.userId ?? null,
      vendorId: r.vendorId ?? null,
      refundRequestId: r.refundRequestId ?? null,
      orderId: r.orderId ?? null,
      entryIds: [r.id],
    };
    if (!CREDIT_KINDS.has(r.kind) && !DEBIT_KINDS.has(r.kind)) {
      add({ ...base, kind: 'unknown_kind', amount: fromPiasters(amt) });
    } else if (amt === 0n) {
      add({ ...base, kind: 'zero_amount', amount: 0 });
    } else if (
      (CREDIT_KINDS.has(r.kind) && amt < 0n) ||
      (DEBIT_KINDS.has(r.kind) && amt > 0n)
    ) {
      add({ ...base, kind: 'sign_mismatch', amount: fromPiasters(amt) });
    }
    if (!r.refundRequestId)
      add({ ...base, kind: 'missing_request_link', amount: fromPiasters(amt) });

    // Idempotency keys that must be unique by construction:
    // one refund_credit per request (DB partial unique already),
    // one wallet_spend / spend_reversal per (order, request) —
    // applyWalletCreditTx plans one row per request per order and
    // reverseWalletSpend reverses each spend once. Payout kinds are
    // deliberately NOT unique: a reversal can reopen a settled
    // request and a second payout is then legitimate.
    const dupKind =
      r.kind === 'refund_credit' && r.refundRequestId
        ? `duplicate_refund_credit:${r.refundRequestId}`
        : (r.kind === 'wallet_spend' || r.kind === 'spend_reversal') &&
            (r.orderId || r.bookingId) &&
            r.refundRequestId
          ? `duplicate_${r.kind}:${r.orderId ?? r.bookingId}:${r.refundRequestId}`
          : null;
    if (dupKind) {
      const list = dupKeys.get(dupKind) ?? [];
      list.push(r);
      dupKeys.set(dupKind, list);
    }

    const wKey = `${r.userId}|${r.vendorId}`;
    const w = wallets.get(wKey) ?? {
      userId: r.userId,
      vendorId: r.vendorId,
      sum: 0n,
      running: 0n,
      ids: [],
    };
    w.sum += amt;
    w.running += amt;
    w.ids.push(r.id);
    wallets.set(wKey, w);
    // balanceAfter is the running sum clamped at 0 for its CHECK
    // (commerce balanceAfterOf) — anything else is drift/tampering.
    const expected = w.running < 0n ? 0n : w.running;
    const actual = toPiasters(r.balanceAfter);
    if (actual !== expected) {
      add({
        ...base,
        kind: 'balance_after_drift',
        amount: fromPiasters(actual - expected),
      });
    }

    if (r.refundRequestId) {
      const q = requests.get(r.refundRequestId) ?? {
        sum: 0n,
        ids: [],
        userId: r.userId,
        vendorId: r.vendorId,
      };
      q.sum += amt;
      q.ids.push(r.id);
      requests.set(r.refundRequestId, q);
    }
  }

  for (const [key, list] of dupKeys) {
    if (list.length < 2) continue;
    const kind = key.startsWith('duplicate_refund_credit')
      ? 'duplicate_refund_credit'
      : key.startsWith('duplicate_wallet_spend')
        ? 'duplicate_wallet_spend'
        : 'duplicate_spend_reversal';
    add({
      kind: kind,
      userId: list[0].userId,
      vendorId: list[0].vendorId,
      refundRequestId: list[0].refundRequestId ?? null,
      orderId: list[0].orderId ?? null,
      entryIds: list.map((x) => x.id),
      amount: fromPiasters(
        list.reduce((s, x) => s + toPiasters(x.amount as never), 0n),
      ),
    });
  }
  let negativeWallets = 0;
  for (const w of wallets.values()) {
    if (w.sum < 0n) {
      negativeWallets += 1;
      add({
        kind: 'negative_wallet',
        userId: w.userId,
        vendorId: w.vendorId,
        refundRequestId: null,
        orderId: null,
        entryIds: w.ids.slice(0, 20),
        amount: fromPiasters(w.sum),
      });
    }
  }
  for (const [refundRequestId, q] of requests) {
    if (q.sum < 0n) {
      add({
        kind: 'negative_request_remaining',
        userId: q.userId,
        vendorId: q.vendorId,
        refundRequestId,
        orderId: null,
        entryIds: q.ids.slice(0, 20),
        amount: fromPiasters(q.sum),
      });
    }
  }

  const issueTotal = Object.values(issueCounts).reduce((s, n) => s + n, 0);
  return {
    ok: issueTotal === 0,
    entries: sorted.length,
    wallets: wallets.size,
    requests: requests.size,
    negativeWallets,
    totalCredit: fromPiasters(totalCredit),
    totalDebit: fromPiasters(totalDebit),
    totalBalance: fromPiasters(totalCredit - totalDebit),
    issueTotal,
    issueCounts,
    issues,
    issuesTruncated: issueTotal > issues.length,
  };
}

/** ADM-018 wallet-accounts overview (batch gaps): per-(customer,
 *  activity) accounts derived ONLY from real wallet_ledger rows —
 *  balance is the signed SUM, never a stored/invented figure.
 *  Totals reconcile by construction: Σ balances = credits − debits
 *  (piastre-exact). Negative balances are flagged, never clamped
 *  away in the overview (the spendable clamp lives in commerce). */
export function walletAccountsOverview(rows: WalletLedgerRow[]) {
  const accounts = new Map<
    string,
    {
      userId: string;
      vendorId: string;
      balance: bigint;
      credits: bigint;
      debits: bigint;
      entries: number;
      lastEntryAt: string | null;
    }
  >();
  let totalCredit = 0n;
  let totalDebit = 0n;
  for (const r of rows) {
    const amt = toPiasters(r.amount);
    const key = `${r.userId}|${r.vendorId}`;
    const a = accounts.get(key) ?? {
      userId: r.userId,
      vendorId: r.vendorId,
      balance: 0n,
      credits: 0n,
      debits: 0n,
      entries: 0,
      lastEntryAt: null,
    };
    a.balance += amt;
    if (amt > 0n) {
      a.credits += amt;
      totalCredit += amt;
    } else if (amt < 0n) {
      a.debits += -amt;
      totalDebit += -amt;
    }
    a.entries += 1;
    const at =
      r.createdAt instanceof Date
        ? r.createdAt.toISOString()
        : String(r.createdAt ?? '');
    if (at && (!a.lastEntryAt || at > a.lastEntryAt)) a.lastEntryAt = at;
    accounts.set(key, a);
  }
  const list = [...accounts.values()]
    .sort((x, y) =>
      y.balance > x.balance
        ? 1
        : y.balance < x.balance
          ? -1
          : `${x.userId}|${x.vendorId}`.localeCompare(
              `${y.userId}|${y.vendorId}`,
            ),
    )
    .map((a) => ({
      userId: a.userId,
      vendorId: a.vendorId,
      balance: fromPiasters(a.balance),
      credits: fromPiasters(a.credits),
      debits: fromPiasters(a.debits),
      entries: a.entries,
      lastEntryAt: a.lastEntryAt,
      negative: a.balance < 0n,
    }));
  return {
    accounts: list,
    totals: {
      accounts: list.length,
      entries: rows.length,
      totalCredit: fromPiasters(totalCredit),
      totalDebit: fromPiasters(totalDebit),
      totalBalance: fromPiasters(totalCredit - totalDebit),
      negativeAccounts: list.filter((a) => a.negative).length,
    },
  };
}
