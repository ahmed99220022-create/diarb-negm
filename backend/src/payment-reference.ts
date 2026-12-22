// R4-D409 — فرادة مرجع الدفع عبر الأنواع (طلب/حجز/اشتراك/عمولة/إعلان).
//
// Root cause: the S4 duplicate-reference rule was enforced per TABLE.
// payment_receipts (order/booking/ad receipts), subscription_payment_
// receipts and ad_campaigns each checked only themselves (people also
// checked payment_receipts one-way), so the same method+reference was
// accepted twice across types — sequentially when the subscription
// landed first, and in every cross-type race (4/4 reproductions:
// subscription always won + one of order/booking).
//
// The fix has three layers, mirroring the R3 receipt-atomicity pattern:
//  1. ONE in-process lock key per normalised reference
//     (`receipt-ref:<norm>`, method deliberately NOT in the key: the
//     method codes differ per surface — 'wallet' vs 'vodafone_cash' —
//     so a method-keyed lock never serialised the cross-type race.
//     Same number under a different method serialises briefly and is
//     still allowed with the soft warning; the check decides).
//  2. `assertPaymentReferenceFree` — the complete cross-table check,
//     run by every submit path against the OTHER tables (each path
//     keeps its own same-table check with its idempotency exclusions).
//  3. `claimPaymentReference` — a DB claim row per canonical method
//     (payment_reference_claims, unique (method, norm)) inserted
//     immediately before the receipt/ad row: the multi-instance
//     backstop no per-table partial index can provide across tables.
//     'wallet' claims all three cash wallets and 'bank' claims
//     'bank_transfer', matching the compatibility rule below, while
//     vodafone-vs-etisalat stay distinct claims (soft warning only).
//     A claim is held by its submitter: after a rejection the SAME
//     submitter may re-submit the number (existing S4 rule); anyone
//     else is refused forever, exactly like the rejected-row rule.
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  AdCampaign,
  PaymentReceipt,
  PaymentReferenceClaim,
  SubscriptionPaymentReceipt,
} from './entities';
import {
  isValidReceiptRef,
  normalizeReceiptRef,
  RECEIPT_REF_INVALID_AR,
} from './receipt-antifraud';
import { RECEIPT_CONFLICT_AR } from './receipt-atomicity';

export const WALLET_METHODS = [
  'vodafone_cash',
  'etisalat_cash',
  'orange_cash',
] as const;

/** Canonical claim methods for a surface method code. */
export function canonicalClaimMethods(method: string): string[] {
  const m = String(method ?? '').trim();
  if (m === 'wallet') return [...WALLET_METHODS];
  if (m === 'bank') return ['bank_transfer'];
  return m ? [m] : [];
}

/** Same real payment channel? Exact match, wallet↔cash-wallet, or
 *  bank↔bank_transfer. vodafone vs etisalat are DIFFERENT methods
 *  (soft warning, never a rejection — Ahmed's S4 rule). */
export function paymentMethodsCompatible(a: string, b: string): boolean {
  const ca = canonicalClaimMethods(a);
  const cb = new Set(canonicalClaimMethods(b));
  return ca.some((m) => cb.has(m));
}

/** The one lock key every reference-bearing submit takes. */
export function receiptRefLockKey(norm: string): string {
  return `receipt-ref:${norm}`;
}

export function duplicateReferenceConflict(): ConflictException {
  return new ConflictException({
    error: 'DUPLICATE_RECEIPT_NUMBER',
    message: RECEIPT_CONFLICT_AR.duplicateReference,
  });
}

export type PaymentReferenceTable = 'payment' | 'subscription' | 'ad';

/** Stage6 audit: candidate rows for a normalised reference —
 *  norm-column matches PLUS legacy NULL-norm rows (JS-verified),
 *  mirroring the ad-campaign scan. Payment/subscription checks
 *  read the norm column only, so a pre-column row (or one whose
 *  boot heal collided and was left for a human) was invisible to
 *  dedupe and its reference could evidence a second payment.
 *  Production repos expose createQueryBuilder; unit fakes without
 *  it keep the plain norm find (their rows carry norms). */
export async function receiptCandidateRows<
  T extends { id?: string; receiptNumber?: string | null },
>(
  repo: {
    find: (o: { where: { receiptNumberNorm: string } }) => Promise<T[]>;
    createQueryBuilder?: (alias: string) => {
      where: (
        w: string,
        p: Record<string, unknown>,
      ) => {
        getMany: () => Promise<T[]>;
      };
    };
  },
  norm: string,
): Promise<T[]> {
  const rows = await repo.find({ where: { receiptNumberNorm: norm } });
  if (typeof repo.createQueryBuilder !== 'function') return rows;
  const legacy = await repo
    .createQueryBuilder('r')
    .where(
      '(r."receiptNumberNorm" IS NULL AND r."receiptNumber" IS NOT NULL)',
      {},
    )
    .getMany();
  const seen = new Set(rows.map((r) => r.id));
  for (const r of legacy) {
    if (r.id && seen.has(r.id)) continue;
    if (normalizeReceiptRef(r.receiptNumber) === norm) rows.push(r);
  }
  return rows;
}

/** Boot norm-heal (extracted from main.ts 2026-12-22 so the exact
 *  SQL is provable on real PG): rows stored before Unicode-digit
 *  folding — or with a NULL norm (pre-column rows; regex on NULL
 *  is not true, so they were skipped) — get their norm recomputed
 *  across every receipt-bearing table, ad_campaigns included. A
 *  row whose healed norm collides with an existing live row is
 *  left untouched and reported via onCollision: that duplicate is
 *  a human decision, never a boot failure or silent rewrite. */
export async function healReceiptNumberNorms(
  client: {
    query: <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ) => Promise<{ rows: T[] }>;
  },
  opts: {
    onCollision?: (table: string, id: string, norm: string, e: unknown) => void;
    onHealed?: (table: string, healed: number) => void;
  } = {},
): Promise<Record<string, number>> {
  const healedByTable: Record<string, number> = {};
  for (const table of [
    'payment_receipts',
    'subscription_payment_receipts',
    'payment_reference_claims',
    // Stage6 audit: ad campaign receipts carry the same norm
    // column and were never healed.
    'ad_campaigns',
  ]) {
    const legacy = await client
      .query<{
        id: string;
        receiptNumber: string | null;
        receiptNumberNorm: string | null;
      }>(
        table === 'payment_reference_claims'
          ? `SELECT id, NULL AS "receiptNumber", "receiptNumberNorm" FROM ${table}
              WHERE "receiptNumberNorm" ~ '[^A-Za-z0-9]'`
          : // Stage6 audit: NULL-norm rows with a raw number were
            // skipped (regex on NULL is not true) and stayed
            // invisible to every norm-column dedupe check.
            `SELECT id, "receiptNumber", "receiptNumberNorm" FROM ${table}
              WHERE "receiptNumberNorm" ~ '[^A-Za-z0-9]'
                 OR ("receiptNumberNorm" IS NULL
                     AND "receiptNumber" IS NOT NULL)`,
      )
      .catch(() => ({ rows: [] as never[] }));
    let healed = 0;
    for (const r of legacy.rows) {
      const norm = normalizeReceiptRef(r.receiptNumber ?? r.receiptNumberNorm);
      if (!norm || norm === r.receiptNumberNorm) continue;
      try {
        await client.query(
          `UPDATE ${table} SET "receiptNumberNorm" = $1 WHERE id = $2`,
          [norm, r.id],
        );
        healed++;
      } catch (e) {
        opts.onCollision?.(table, r.id, norm, e);
      }
    }
    healedByTable[table] = healed;
    if (healed) opts.onHealed?.(table, healed);
  }
  return healedByTable;
}

export interface PaymentReferenceCheckOpts {
  method: string;
  receiptNumber: string;
  submitterId: string;
  /** Tables to check (callers pass the OTHER tables; their own table
   *  keeps its existing check + idempotency exclusions). */
  tables: PaymentReferenceTable[];
  excludePaymentRecord?: { kind: 'order' | 'booking' | 'ad'; id: string };
  excludeSubscription?: {
    vendorId: string;
    kind: 'subscription' | 'commission';
  };
  excludeAdId?: string;
}

/**
 * Cross-table duplicate-reference check (S4 semantics everywhere):
 * a live (pending/confirmed, or non-rejected ad) row under a
 * COMPATIBLE method is a 409; a rejected row frees the number for
 * its own submitter only; the same number under an incompatible
 * method never rejects — it returns { crossMethod: true } so the
 * caller can store the soft warning flag.
 */
export async function assertPaymentReferenceFree(
  manager: EntityManager,
  opts: PaymentReferenceCheckOpts,
): Promise<{ crossMethod: boolean }> {
  if (!isValidReceiptRef(opts.receiptNumber))
    throw new BadRequestException(RECEIPT_REF_INVALID_AR);
  const norm = normalizeReceiptRef(opts.receiptNumber)!;
  let crossMethod = false;

  if (opts.tables.includes('payment')) {
    const rows = await receiptCandidateRows(
      manager.getRepository(PaymentReceipt),
      norm,
    );
    for (const r of rows) {
      const ex = opts.excludePaymentRecord;
      if (
        ex &&
        r.kind === ex.kind &&
        ((ex.kind === 'order' && r.orderId === ex.id) ||
          (ex.kind === 'booking' && r.bookingId === ex.id) ||
          (ex.kind === 'ad' && r.adId === ex.id))
      )
        continue;
      if (!paymentMethodsCompatible(opts.method, r.method)) {
        crossMethod = true;
        continue;
      }
      if (r.status !== 'rejected') throw duplicateReferenceConflict();
      if (r.userId !== opts.submitterId) throw duplicateReferenceConflict();
    }
  }

  if (opts.tables.includes('subscription')) {
    const rows = await receiptCandidateRows(
      manager.getRepository(SubscriptionPaymentReceipt),
      norm,
    );
    for (const r of rows) {
      const ex = opts.excludeSubscription;
      if (ex && r.vendorId === ex.vendorId && r.kind === ex.kind) continue;
      if (!paymentMethodsCompatible(opts.method, r.method)) {
        crossMethod = true;
        continue;
      }
      if (r.status !== 'rejected') throw duplicateReferenceConflict();
      if (r.submittedBy !== opts.submitterId)
        throw duplicateReferenceConflict();
    }
  }

  if (opts.tables.includes('ad')) {
    // adv8 P1-1: campaign receipts carry a stored normalised column
    // now — candidates are the norm match plus legacy NULL-norm rows
    // (JS-verified below), never a whole-table scan and never a
    // SQL-only digit folding that exotic digits evade.
    const adRepo = manager.getRepository(AdCampaign);
    const rows =
      typeof adRepo.createQueryBuilder === 'function'
        ? await adRepo
            .createQueryBuilder('a')
            .select([
              'a.id',
              'a.receiptNumber',
              'a.receiptNumberNorm',
              'a.paymentMethod',
              'a.status',
              'a.createdById',
            ])
            .where(
              '(a."receiptNumberNorm" = :norm OR (a."receiptNumberNorm" IS NULL AND a."receiptNumber" IS NOT NULL))',
              { norm },
            )
            .getMany()
        : await adRepo.find({
            select: {
              id: true,
              receiptNumber: true,
              receiptNumberNorm: true,
              paymentMethod: true,
              status: true,
              createdById: true,
            },
          });
    for (const a of rows) {
      if (!a.receiptNumber || normalizeReceiptRef(a.receiptNumber) !== norm)
        continue;
      if (opts.excludeAdId && a.id === opts.excludeAdId) continue;
      if (
        !a.paymentMethod ||
        !paymentMethodsCompatible(opts.method, a.paymentMethod)
      ) {
        crossMethod = true;
        continue;
      }
      if (a.status !== 'rejected') throw duplicateReferenceConflict();
      if (a.createdById !== opts.submitterId)
        throw duplicateReferenceConflict();
    }
  }

  return { crossMethod };
}

export interface PaymentReferenceClaimHandle {
  /** Undo the claim rows THIS call inserted (receipt save failed).
   *  Pre-existing own claims are never released. Best-effort: a
   *  claim left behind blocks the reference (safe side) and its
   *  owner can still re-submit it. */
  release: () => Promise<void>;
}

/**
 * Atomically claim (canonical method, norm) for this submitter.
 * Throws the Arabic duplicate-reference 409 when another submitter
 * already holds any compatible claim. Call immediately before the
 * receipt/ad insert, after every validation, so a claim is never
 * taken for a submission that then fails validation.
 */
export async function claimPaymentReference(
  manager: EntityManager,
  opts: {
    method: string;
    receiptNumber: string;
    ownerId: string;
    kind: string;
    recordId?: string | null;
  },
): Promise<PaymentReferenceClaimHandle> {
  if (!isValidReceiptRef(opts.receiptNumber))
    throw new BadRequestException(RECEIPT_REF_INVALID_AR);
  const norm = normalizeReceiptRef(opts.receiptNumber)!;
  const insertedIds: string[] = [];
  const release = async () => {
    if (!insertedIds.length) return;
    await manager
      .getRepository(PaymentReferenceClaim)
      .delete(insertedIds)
      .catch(() => undefined);
    insertedIds.length = 0;
  };
  const repo = manager.getRepository(PaymentReferenceClaim);
  // Inside a caller transaction (ad create) a 23505 aborts the whole
  // transaction in Postgres, so each claim insert runs under a
  // savepoint: rolling back to it keeps the transaction usable for
  // the owner lookup below and for the caller's own insert.
  const inTx = !!manager.queryRunner?.isTransactionActive;
  try {
    for (const method of canonicalClaimMethods(opts.method)) {
      if (inTx) await manager.query('SAVEPOINT payment_ref_claim');
      try {
        const saved = await repo.save(
          repo.create({
            method,
            receiptNumberNorm: norm,
            ownerId: opts.ownerId,
            kind: opts.kind,
            recordId: opts.recordId ?? null,
          }),
        );
        insertedIds.push(saved.id);
        if (inTx) await manager.query('RELEASE SAVEPOINT payment_ref_claim');
      } catch (e) {
        if (inTx) {
          await manager
            .query('ROLLBACK TO SAVEPOINT payment_ref_claim')
            .catch(() => undefined);
          await manager
            .query('RELEASE SAVEPOINT payment_ref_claim')
            .catch(() => undefined);
        }
        const code =
          (e as { code?: string; driverError?: { code?: string } }).driverError
            ?.code ?? (e as { code?: string }).code;
        if (code !== '23505') throw e;
        const existing = await repo.findOne({
          where: { method, receiptNumberNorm: norm },
        });
        // Own claim (rejected-then-resubmit, or an idempotent retry):
        // already held, nothing to insert for this method.
        if (existing && existing.ownerId === opts.ownerId) continue;
        throw duplicateReferenceConflict();
      }
    }
  } catch (e) {
    await release();
    throw e;
  }
  return { release };
}
