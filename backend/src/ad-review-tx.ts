// adv7 P1-1/P1-2/P1-3 (2026-12-21): ONE transactional ad-review
// core shared by ops.reviewAd and reports.actionReport(ban).
// Before this, banning through a user report only flipped the ad
// status: the ad_payments ledger row and paymentStatus='verified'
// survived, so the finance ledger/cashflow counted a banned ad as
// revenue while the finance report excluded it — the two screens
// disagreed by the banned amount. reviewAd itself was also
// non-atomic (CAS claim, then ledger, then paymentStatus as
// separate writes) and a same-status re-review was a blind no-op,
// so a failure mid-way left money/status inconsistent forever with
// no healing path. And banOwner on a legacy resident ad
// (createdById NULL) fell back to the SHARED merged-ads vendorId,
// banning every resident's ads under «الإعلانات المبوبة».
//
// This module is the single place that moves an ad (and, for
// banOwner, its true siblings) between statuses TOGETHER with the
// ledger row and paymentStatus, inside the caller's transaction
// when one is supplied (reports) or its own transaction otherwise
// (ops). Same-status application HEALS the ledger/payment state
// instead of no-oping.
import { ConflictException, NotFoundException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import type { DataSource, EntityManager, Repository } from 'typeorm';
import { AdCampaign, AdPayment, AuditLog, Category, Vendor } from './entities';
import { freeTwoAuditRow, isFreeTwoConsuming } from './free-listings';

export type AdReviewStatus = 'approved' | 'rejected' | 'stopped' | 'banned';

export interface AdReviewTxResult {
  ad: AdCampaign;
  bannedSiblingIds: string[];
  bannedSiblings: { id: string; vendorId: string }[];
  /** True when the ad already carried the requested status (the
   *  call healed ledger/payment state, it did not re-decide). */
  deduped: boolean;
  /** True when healing actually changed ledger/payment rows. */
  healed: boolean;
  /** banOwner was requested but no sibling identity exists (legacy
   *  resident ad under the shared merged activity) — siblings were
   *  deliberately NOT touched. */
  banOwnerSkippedNoIdentity: boolean;
}

type Mgr = Pick<EntityManager, 'getRepository'> &
  Partial<Pick<EntityManager, 'query' | 'queryRunner'>>;

/** Merged classifieds identity: name AND classifieds category —
 *  the same rule ops.isMergedAdsActivity applies (a same-named
 *  vendor in another section is a real advertiser). */
export async function isMergedAdsVendor(
  mgr: Mgr,
  v: Vendor | null | undefined,
): Promise<boolean> {
  if (!v || (v.nameAr ?? '').trim() !== 'الإعلانات المبوبة') return false;
  const cat = await mgr
    .getRepository(Category)
    .findOne({ where: { slug: 'classifieds' } });
  return !!cat && v.categoryId === cat.id;
}

/** Which ads are "the same advertiser" for banOwner?
 *  - createdById present → that user's ads (resident listings).
 *  - no createdById under the SHARED merged activity → NO identity:
 *    the vendorId key is every resident at once, so there are no
 *    siblings to ban (adv7 P1-2). Returns null.
 *  - no createdById under a real vendor → that vendor's ads. */
export function adSiblingWhere(
  ad: Pick<AdCampaign, 'createdById' | 'vendorId'>,
  vendorIsMerged: boolean,
): { createdById: string } | { vendorId: string } | null {
  if (ad.createdById) return { createdById: ad.createdById };
  if (vendorIsMerged) return null;
  return { vendorId: ad.vendorId };
}

const LEDGER_BEARING: AdReviewStatus[] = ['approved', 'stopped'];

/** Bring ledger + paymentStatus in line with `status` for one ad
 *  whose status column already reads `status`. Idempotent; returns
 *  whether anything changed. */
async function healLedger(
  mgr: Mgr,
  ad: AdCampaign,
  status: AdReviewStatus,
): Promise<boolean> {
  const payments = mgr.getRepository(AdPayment);
  const ads = mgr.getRepository(AdCampaign);
  let changed = false;
  if (LEDGER_BEARING.includes(status)) {
    const rows = await payments.find({ where: { adId: ad.id } });
    const cardVerified =
      ad.paymentMethod === 'card_gateway' && ad.paymentStatus === 'verified';
    // Stage5 money audit: heal must not be weaker than the
    // approval gate (ops A2-05) — a partial payment (paidAmount
    // below the package price) never books verified revenue via
    // same-status re-review, which runs before that gate.
    const paid =
      ad.paidAmount != null &&
      Number(ad.paidAmount) > 0 &&
      Number(ad.paidAmount) >= Number(ad.price ?? 0) &&
      (!!ad.receiptNumber || cardVerified || rows.length > 0);
    // Insert only on approval: rejected→stopped must not resurrect
    // revenue; stopped keeps whatever approval recorded.
    if (status === 'approved' && paid && !rows.length) {
      // Typed against the entity so `source` stays the
      // 'live' | 'backfill' union on BOTH insert paths below
      // (QueryBuilder values + save(create())); an untyped row
      // widens it to string and breaks tsc (2026-12-22).
      const row: Pick<
        AdPayment,
        'adId' | 'vendorId' | 'amount' | 'paidAt' | 'source'
      > = {
        adId: ad.id,
        vendorId: ad.vendorId,
        amount: Number(ad.paidAmount),
        // Revenue belongs to when the money was paid, not to
        // the healing date (adv5 P2-14).
        paidAt: ad.paidAt ? new Date(ad.paidAt) : new Date(),
        source: 'live',
      };
      if (typeof payments.createQueryBuilder === 'function') {
        // Proof race (2026-12-21): catching the UQ violation from
        // save() inside a Postgres transaction leaves the tx
        // ABORTED — the next statement 500s ("current transaction
        // is aborted") even though exactly-once held. ON CONFLICT
        // DO NOTHING is the same exactly-once outcome with the
        // transaction still alive.
        const res = await payments
          .createQueryBuilder()
          .insert()
          .into(AdPayment)
          .values(row)
          .orIgnore()
          .execute();
        rows.push({ adId: ad.id } as AdPayment);
        if (res.identifiers?.length) changed = true;
      } else {
        // Fallback insert (no QueryBuilder on the repo): catching a
        // 23505 from save() inside a live Postgres transaction leaves
        // the tx ABORTED, so the next statement 500s even though
        // exactly-once held. Guard the insert with a SAVEPOINT when
        // the caller supplied an active transaction, and roll back
        // to it on failure so the tx stays usable (adv8 P2-1).
        const savepoint: ((sql: string) => Promise<unknown>) | null =
          typeof mgr.query === 'function' &&
          mgr.queryRunner?.isTransactionActive
            ? (sql: string) => mgr.query!(sql)
            : null;
        if (savepoint) await savepoint('SAVEPOINT ad_ledger_heal');
        try {
          await payments.save(payments.create(row));
          if (savepoint) await savepoint('RELEASE SAVEPOINT ad_ledger_heal');
          rows.push({ adId: ad.id } as AdPayment);
          changed = true;
        } catch (e) {
          // UQ_ad_payments_ad_id: a concurrent writer recorded the
          // row first — that IS the exactly-once outcome.
          const code =
            (e as { driverError?: { code?: string } }).driverError?.code ??
            (e as { code?: string }).code;
          if (savepoint) {
            await savepoint('ROLLBACK TO SAVEPOINT ad_ledger_heal');
            await savepoint('RELEASE SAVEPOINT ad_ledger_heal');
          }
          if (!(e instanceof QueryFailedError && code === '23505')) throw e;
          rows.push({ adId: ad.id } as AdPayment);
        }
      }
    }
    // adv8 P2-2(a): 'verified' must never claim confirmed payment
    // with no ledger row behind it (rejected→stopped used to set
    // verified while inserting nothing — confirmed on screen, zero
    // revenue recorded). Verify only when a ledger row exists (or
    // was just inserted above); a stopped ad with paid evidence but
    // no row keeps 'receipt_submitted' until re-approval books it.
    if (paid && rows.length > 0 && ad.paymentStatus !== 'verified') {
      await ads.update({ id: ad.id, status }, { paymentStatus: 'verified' });
      ad.paymentStatus = 'verified';
      changed = true;
    }
  } else if (status === 'rejected' || status === 'banned') {
    const rows = await payments.find({ where: { adId: ad.id } });
    if (rows.length) {
      await payments.remove(rows);
      changed = true;
    }
    // adv8 P2-2(b): a card_gateway ad has NO manual receipt number —
    // downgrading verified→receipt_submitted on reject/ban erased
    // the only proof the money was collected, and reviewAd's
    // cardVerified gate then refused re-approval forever. The card
    // settlement stays 'verified' (money collected; the ledger row
    // above is what reverses revenue), so re-approval can book it.
    // Manual-receipt ads keep the downgrade: their receiptNumber is
    // the re-approval evidence.
    if (
      ad.paymentStatus === 'verified' &&
      ad.paymentMethod !== 'card_gateway'
    ) {
      await ads.update(
        { id: ad.id, status },
        { paymentStatus: 'receipt_submitted' },
      );
      ad.paymentStatus = 'receipt_submitted';
      changed = true;
    }
  }
  return changed;
}

export interface ApplyAdReviewOpts {
  adId: string;
  status: AdReviewStatus;
  reviewerId: string;
  note?: string;
  banOwner?: boolean;
  /** Window minted/shifted by the caller on approval. */
  startsAt?: string | null;
  endsAt?: string | null;
  /** Status the caller read; a concurrent change 409s. Omit to
   *  re-read inside the transaction (reports path). */
  expectedPrevStatus?: string;
  /** Note stamped on banned siblings (defaults to `note`). */
  siblingNote?: string;
}

/** Apply the review inside `mgr` (caller owns the transaction). */
export async function applyAdReviewInTx(
  mgr: Mgr,
  opts: ApplyAdReviewOpts,
): Promise<AdReviewTxResult> {
  const ads = mgr.getRepository(AdCampaign);
  const ad = await ads.findOne({ where: { id: opts.adId } });
  if (!ad) throw new NotFoundException('الإعلان غير موجود');
  const prevStatus = ad.status;
  if (
    opts.expectedPrevStatus !== undefined &&
    prevStatus !== opts.expectedPrevStatus
  ) {
    throw new ConflictException(
      'حالة الإعلان اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تقرر',
    );
  }
  const deduped = prevStatus === opts.status;
  let healed = false;
  if (!deduped) {
    // CAS claim on the status just read — one winner proceeds.
    const claim = await ads.update(
      { id: ad.id, status: prevStatus },
      {
        status: opts.status,
        reviewedBy: opts.reviewerId,
        reviewNote: opts.note ?? undefined,
        ...(opts.startsAt !== undefined ? { startsAt: opts.startsAt } : {}),
        ...(opts.endsAt !== undefined ? { endsAt: opts.endsAt } : {}),
      },
    );
    if (!claim.affected) {
      throw new ConflictException(
        'حالة الإعلان اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تقرر',
      );
    }
    ad.status = opts.status;
    ad.reviewedBy = opts.reviewerId;
    if (opts.note !== undefined) ad.reviewNote = opts.note;
    if (opts.startsAt !== undefined) ad.startsAt = opts.startsAt;
    if (opts.endsAt !== undefined) ad.endsAt = opts.endsAt;
  }
  // Ledger + paymentStatus move WITH the status (same tx), and a
  // same-status re-review heals a half-landed earlier attempt
  // instead of blindly deduping (adv7 P1-3).
  healed = (await healLedger(mgr, ad, opts.status)) || healed;

  // Free-two consumed marker: approved/stopped -> rejected/banned
  // must not hand the slot back (the ad was published/consuming).
  // Pending -> rejected/banned frees it (never published, the
  // documented rule). Written inside this transaction, fail-closed;
  // assertFreeListingsLimit dedupes by ad id against live rows and
  // delete tombstones. kind=null legacy rows count like 'listing'.
  const markConsumed = async (
    row: AdCampaign,
    rowPrevStatus: string,
  ): Promise<void> => {
    if (
      (rowPrevStatus !== 'approved' && rowPrevStatus !== 'stopped') ||
      (opts.status !== 'rejected' && opts.status !== 'banned') ||
      !row.createdById ||
      (row.kind != null && row.kind !== 'listing')
    )
      return;
    const cats = mgr.getRepository(Category);
    const estateCat =
      typeof cats?.findOne === 'function'
        ? await cats.findOne({ where: { slug: 'real-estate' } })
        : null;
    const carsCat =
      typeof cats?.findOne === 'function'
        ? await cats.findOne({ where: { slug: 'cars' } })
        : null;
    if (
      !isFreeTwoConsuming(
        { ...row, status: rowPrevStatus },
        estateCat?.id,
        carsCat?.id,
      )
    )
      return;
    const auditRepo = mgr.getRepository(AuditLog);
    await auditRepo.save(
      auditRepo.create(
        freeTwoAuditRow(
          opts.reviewerId,
          { ...row, status: rowPrevStatus },
          'ad.free_two_consumed',
        ),
      ),
    );
  };
  if (!deduped) await markConsumed(ad, prevStatus);

  const bannedSiblings: { id: string; vendorId: string }[] = [];
  let banOwnerSkippedNoIdentity = false;
  if (opts.status === 'banned' && opts.banOwner) {
    const vendor = ad.vendorId
      ? await mgr.getRepository(Vendor).findOne({ where: { id: ad.vendorId } })
      : null;
    const merged = await isMergedAdsVendor(mgr, vendor);
    const where = adSiblingWhere(ad, merged);
    if (!where) {
      // Legacy resident ad, no creator identity, shared vendor key:
      // banning "siblings" would ban every resident (adv7 P1-2).
      banOwnerSkippedNoIdentity = true;
    } else {
      // adv8 P2-8: siblings are processed in bounded keyset batches
      // (200 by id) instead of loading every ad the advertiser ever
      // posted into one transaction. Status changes do not move a
      // row out of the sibling set, and the id cursor is stable
      // under concurrent inserts. Unit fakes without a query
      // builder keep the single find() path.
      const SIB_BATCH = 200;
      const siblingBatches = async function* (): AsyncGenerator<AdCampaign[]> {
        if (typeof ads.createQueryBuilder !== 'function') {
          yield await ads.find({ where });
          return;
        }
        let lastId: string | null = null;
        for (;;) {
          const qb = ads.createQueryBuilder('a');
          if ('createdById' in where)
            qb.where('a."createdById" = :k', { k: where.createdById });
          else qb.where('a."vendorId" = :k', { k: where.vendorId });
          if (lastId) qb.andWhere('a.id > :lastId', { lastId });
          const batch = await qb
            .orderBy('a.id', 'ASC')
            .take(SIB_BATCH)
            .getMany();
          if (!batch.length) return;
          yield batch;
          if (batch.length < SIB_BATCH) return;
          lastId = batch[batch.length - 1].id;
        }
      };
      for await (const sibs of siblingBatches()) {
        for (const sib of sibs) {
          if (
            sib.id === ad.id ||
            sib.status === 'banned' ||
            sib.status === 'rejected'
          ) {
            // Already-banned siblings still heal (a report-ban before
            // this fix left their ledger rows behind).
            if (sib.id !== ad.id && sib.status === 'banned') {
              healed = (await healLedger(mgr, sib, 'banned')) || healed;
            }
            continue;
          }
          const sibPrev = sib.status;
          const sibNote =
            opts.siblingNote ?? opts.note ?? 'banned with the advertiser';
          const sibClaim = await ads.update(
            { id: sib.id, status: sibPrev },
            {
              status: 'banned',
              reviewedBy: opts.reviewerId,
              reviewNote: sibNote,
            },
          );
          if (!sibClaim.affected) continue;
          sib.status = 'banned';
          sib.reviewedBy = opts.reviewerId;
          sib.reviewNote = sibNote;
          await healLedger(mgr, sib, 'banned');
          await markConsumed(sib, sibPrev);
          bannedSiblings.push({ id: sib.id, vendorId: sib.vendorId });
        }
      }
    }
  }
  return {
    ad,
    bannedSiblingIds: bannedSiblings.map((s) => s.id),
    bannedSiblings,
    deduped,
    healed,
    banOwnerSkippedNoIdentity,
  };
}

/** Run applyAdReviewInTx in its own transaction when the
 *  DataSource supports it; unit fakes without transaction() fall
 *  back to the supplied repositories (same code path, no tx). */
export async function applyAdReview(
  ds: DataSource | null | undefined,
  fallback: {
    ads: Repository<AdCampaign>;
    adPayments: Repository<AdPayment>;
    vendors: Repository<Vendor>;
    categories?: Repository<Category>;
    audit?: Repository<AuditLog>;
  },
  opts: ApplyAdReviewOpts,
): Promise<AdReviewTxResult> {
  if (ds && typeof ds.transaction === 'function') {
    return ds.transaction((tx) => applyAdReviewInTx(tx, opts));
  }
  const byEntity = new Map<unknown, unknown>([
    [AdCampaign, fallback.ads],
    [AdPayment, fallback.adPayments],
    [Vendor, fallback.vendors],
    [Category, fallback.categories],
    [AuditLog, fallback.audit],
  ]);
  const mgr: Mgr = {
    getRepository: ((entity: unknown) => {
      const repo = byEntity.get(entity);
      if (!repo) throw new Error('ad-review-tx: no fallback repository');
      return repo;
    }) as Mgr['getRepository'],
  };
  return applyAdReviewInTx(mgr, opts);
}
