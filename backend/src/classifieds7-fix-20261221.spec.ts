// adv7 classifieds/jobs/admin/reports fixes (2026-12-21).
// Behavioral tests for the shared ad-review core (P1-1/2/3) with
// in-memory repository fakes + source pins for the SQL/service
// gates that need a DB to exercise end-to-end (frozen gate e2e).
import { readFileSync } from 'fs';
import { join } from 'path';
import { applyAdReview, adSiblingWhere } from './ad-review-tx';
import { AdCampaign, AdPayment, Category, Vendor } from './entities';
import { ledgerExportCsv } from './finance/budget-export';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

type Row = Record<string, unknown> & { id: string };

function fakeRepo(rows: Row[]) {
  return {
    rows,
    findOne({ where }: { where: Record<string, unknown> }) {
      return Promise.resolve(
        rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ??
          null,
      );
    },
    find({ where }: { where?: Record<string, unknown> } = {}) {
      if (!where) return Promise.resolve([...rows]);
      return Promise.resolve(
        rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)),
      );
    },
    update(where: Record<string, unknown>, patch: Record<string, unknown>) {
      const hit = rows.find((r) =>
        Object.entries(where).every(([k, v]) => r[k] === v),
      );
      if (!hit) return Promise.resolve({ affected: 0 });
      Object.assign(hit, patch);
      return Promise.resolve({ affected: 1 });
    },
    create(x: Record<string, unknown>) {
      return { id: `new-${rows.length + 1}`, ...x };
    },
    save(x: Row) {
      if (!rows.includes(x)) rows.push(x);
      return Promise.resolve(x);
    },
    remove(xs: Row[]) {
      for (const x of xs) {
        const i = rows.indexOf(x);
        if (i >= 0) rows.splice(i, 1);
      }
      return Promise.resolve(xs);
    },
  };
}

function setup(ads: Row[], payments: Row[], vendors: Row[], cats: Row[]) {
  return {
    ads: fakeRepo(ads) as never,
    adPayments: fakeRepo(payments) as never,
    vendors: fakeRepo(vendors) as never,
    categories: fakeRepo(cats) as never,
    _ads: ads,
    _payments: payments,
  };
}

const mergedVendor = {
  id: 'v-merged',
  nameAr: 'الإعلانات المبوبة',
  categoryId: 'cat-classifieds',
  ownerId: 'admin',
};
const classifiedsCat = { id: 'cat-classifieds', slug: 'classifieds' };

describe('adv7 P1-2: banOwner sibling identity', () => {
  it('legacy resident ad (no createdById, merged) has NO siblings', () => {
    expect(
      adSiblingWhere({ createdById: null, vendorId: 'v-merged' }, true),
    ).toBeNull();
  });
  it('createdById wins; real vendor falls back to vendorId', () => {
    expect(
      adSiblingWhere({ createdById: 'u1', vendorId: 'v-merged' }, true),
    ).toEqual({ createdById: 'u1' });
    expect(
      adSiblingWhere({ createdById: null, vendorId: 'v1' }, false),
    ).toEqual({ vendorId: 'v1' });
  });

  it('banning a legacy merged ad with banOwner leaves other residents alone', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v-merged',
        createdById: null,
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R1',
      },
      {
        id: 'ad2',
        vendorId: 'v-merged',
        createdById: 'resident-2',
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R2',
      },
    ];
    const payments: Row[] = [
      { id: 'p1', adId: 'ad1', vendorId: 'v-merged', amount: 200 },
      { id: 'p2', adId: 'ad2', vendorId: 'v-merged', amount: 200 },
    ];
    const env = setup(ads, payments, [{ ...mergedVendor }], [classifiedsCat]);
    const res = await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'banned',
      reviewerId: 'admin',
      banOwner: true,
    });
    expect(res.banOwnerSkippedNoIdentity).toBe(true);
    expect(res.bannedSiblingIds).toEqual([]);
    expect(ads[0].status).toBe('banned');
    expect(ads[1].status).toBe('approved');
    // P1-1: main ad ledger reversed + payment leaves verified;
    // the other resident's ledger untouched.
    expect(payments.map((p) => p.id)).toEqual(['p2']);
    expect(ads[0].paymentStatus).toBe('receipt_submitted');
  });
});

describe('adv7 P1-1/P1-3: ledger moves with status, same-status heals', () => {
  it('banOwner by createdById bans siblings and reverses their ledger', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v-merged',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R1',
      },
      {
        id: 'ad2',
        vendorId: 'v-merged',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R2',
      },
      {
        id: 'ad3',
        vendorId: 'v-merged',
        createdById: 'u2',
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R3',
      },
    ];
    const payments: Row[] = ads.map((a, i) => ({
      id: `p${i + 1}`,
      adId: a.id,
      vendorId: 'v-merged',
      amount: 200,
    }));
    const env = setup(ads, payments, [{ ...mergedVendor }], [classifiedsCat]);
    const res = await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'banned',
      reviewerId: 'admin',
      banOwner: true,
    });
    expect(res.bannedSiblingIds).toEqual(['ad2']);
    expect(ads[2].status).toBe('approved');
    expect(payments.map((p) => p.adId)).toEqual(['ad3']);
  });

  it('same-status re-review heals a banned ad still carrying a ledger row', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'banned',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R1',
      },
    ];
    const payments: Row[] = [
      { id: 'p1', adId: 'ad1', vendorId: 'v1', amount: 200 },
    ];
    const env = setup(ads, payments, [], []);
    const res = await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'banned',
      reviewerId: 'admin',
    });
    expect(res.deduped).toBe(true);
    expect(res.healed).toBe(true);
    expect(payments).toEqual([]);
    expect(ads[0].paymentStatus).toBe('receipt_submitted');
  });

  it('same-status re-review heals an approved paid ad missing its ledger row', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'receipt_submitted',
        paidAmount: 200,
        receiptNumber: 'R1',
        paidAt: new Date('2026-12-01T00:00:00Z'),
      },
    ];
    const payments: Row[] = [];
    const env = setup(ads, payments, [], []);
    const res = await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'approved',
      reviewerId: 'admin',
    });
    expect(res.healed).toBe(true);
    expect(payments).toHaveLength(1);
    expect(payments[0].amount).toBe(200);
    expect(payments[0].source).toBe('live');
    expect(ads[0].paymentStatus).toBe('verified');
    // Idempotent: a second heal changes nothing.
    const again = await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'approved',
      reviewerId: 'admin',
    });
    expect(again.healed).toBe(false);
    expect(payments).toHaveLength(1);
  });

  it('reports ban and ops review share the transactional core', () => {
    const reports = src('reports/reports.module.ts');
    const ops = src('ops/ops.module.ts');
    expect(reports).toContain('applyAdReviewInTx');
    expect(reports).toContain('this.ds.transaction((tx) => applyDecision(tx))');
    expect(ops).toContain('applyAdReview(');
    // No blind dedupe return and no load-all-ads sibling scan remain.
    expect(ops).not.toContain(
      'deduped: true };\n    }\n    // Coverage P2-12: approving',
    );
    expect(reports).not.toContain('this.ads.find({ where: {} })');
  });
});

describe('adv7 P2 pins', () => {
  it('P2-1: jobs board SQL excludes government/news; updateJob checks eligibility + expiry', () => {
    const jobs = src('jobs/jobs.module.ts');
    expect(jobs).toContain(
      "COALESCE(c.slug, '') NOT IN ('government', 'news')",
    );
    expect(jobs).toContain('await this.assertJobVendorEligible(v);');
    expect(jobs).toContain('حدّد تاريخ انتهاء جديد في المستقبل');
  });

  it('P2-2: apply re-proves eligibility inside the tx; updateJob locks the row', () => {
    const jobs = src('jobs/jobs.module.ts');
    expect(jobs).toContain('tx.getRepository(Category)');
    expect(jobs).toContain("setLock('pessimistic_write')");
  });

  it('P2-3: activeAds batches until the serving page fills', () => {
    const ops = src('ops/ops.module.ts');
    // adv8 P2-9 superseded the flat 40-batch cap (need + 20k
    // candidates, explicit scanTruncated).
    expect(ops).toContain('const MAX_CANDIDATES = need + 20000;');
    expect(ops).toContain('collectAll: true');
    expect(ops).not.toContain('pg.skip + pg.take + 2000');
  });

  it('P2-4: listAds honours team grants; listApplications joins in SQL', () => {
    const ops = src('ops/ops.module.ts');
    const jobs = src('jobs/jobs.module.ts');
    expect(ops).toContain("teamRowGrantsWithToggles(this.ds, row, 'ads.view')");
    expect(jobs).toContain('EXISTS (SELECT 1 FROM jobs j');
  });

  it('P2-5: bad report status 400s; self/duplicate reports refused/deduped', () => {
    const reports = src('reports/reports.module.ts');
    expect(reports).toContain('حالة البلاغ لازم تكون');
    expect(reports).toContain('ماينفعش تبلّغ عن إعلانك أو نشاطك أنت');
    expect(reports).toContain('deduped: true');
  });

  it('P2-6: ledger scan cap is explicit on screen and in the export file', () => {
    const fin = src('finance/finance.module.ts');
    expect(fin).toContain('LEDGER_SCAN_CAP = 20000');
    expect(fin).toContain('scanTruncated');
    const csv = ledgerExportCsv([], {
      truncatedWarningAr: 'تحذير قطع البيانات: اختبار',
    });
    expect(csv).toContain('تحذير قطع البيانات');
    const admin = src('admin/admin.module.ts');
    expect(admin).toContain('courierFilterActive');
    expect(admin).not.toContain(
      'const users = await this.users.find({\n      select: { id: true, fullName: true, gender: true },\n    });',
    );
  });

  it('P2-7: dues confined by team membership like dashboard counters', () => {
    const admin = src('admin/admin.module.ts');
    expect(admin).toContain('adv7 P2-7');
    expect(admin).toContain('this.people.duesSummary(active)');
  });

  it('P2-8: seeker phone binding, reply validation before limiter, targeted receipt query', () => {
    const jobs = src('jobs/jobs.module.ts');
    const ops = src('ops/ops.module.ts');
    expect(jobs).toContain('ملف الباحث لازم يكون برقم حسابك المسجل');
    const reply = ops.slice(ops.indexOf('async replyAd'));
    expect(reply.indexOf('اكتب ردك الأول')).toBeLessThan(
      reply.indexOf('this.limiter.reserve'),
    );
    // adv8 P1-1 superseded the SQL translate() candidate query
    // (exotic-digit evasion) with the stored receiptNumberNorm.
    expect(ops).toContain('a."receiptNumberNorm" = :norm');
  });

  it('proof races: heal insert is ON CONFLICT; report dedupe rechecked in-tx', () => {
    // Live proof 2026-12-21: heal x8 gave one 500 (catching the UQ
    // violation aborted the PG tx) and dup reports x6 minted 6
    // open rows (check-then-insert). Both are pinned here; the
    // live race proof is in the classifieds7 proof report.
    const core = src('ad-review-tx.ts');
    expect(core).toContain('.orIgnore()');
    // tsc regression (2026-12-22): the heal row must stay typed
    // against AdPayment so `source` keeps its 'live'|'backfill'
    // union on both insert paths — jest transpiles without
    // type-checking, so only tsc + this pin catch a widening.
    expect(core).toContain(
      "'adId' | 'vendorId' | 'amount' | 'paidAt' | 'source'",
    );
    const reports = src('reports/reports.module.ts');
    // adv8 P2-6 superseded the racedDup catch-return: dedupe is
    // now an advisory lock + in-tx recheck with UQ backstop.
    // Pin that stronger union, and that racedDup is gone.
    expect(reports).toContain(
      'user-report-open:${user.id}:${dto.kind}:${targetId}',
    );
    expect(reports).toContain('pg_advisory_xact_lock(hashtext($1))');
    expect(reports).toContain(
      'if (dup) return { report: dup, deduped: true };',
    );
    expect(reports).toContain('UQ_reports_open_dup');
    expect(reports).not.toContain('racedDup');
  });

  it('entities referenced by the shared core exist', () => {
    expect(AdCampaign).toBeDefined();
    expect(AdPayment).toBeDefined();
    expect(Vendor).toBeDefined();
    expect(Category).toBeDefined();
  });
});
