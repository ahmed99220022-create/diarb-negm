// adv8 classifieds fixes (2026-12-22): P1x3 + P2x11.
// Behavioral tests for the ad-review core + reports self-dealing +
// seeker name binding; source pins for SQL/service gates that need
// a DB (synthetic PG proof is recorded in the fix report).
import { readFileSync } from 'fs';
import { join } from 'path';
import { QueryFailedError } from 'typeorm';
import { applyAdReview, applyAdReviewInTx } from './ad-review-tx';
import { normalizeReceiptRef } from './receipt-antifraud';
import { ReportsService } from './reports/reports.module';
import { JobsService } from './jobs/jobs.module';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
const mig = (rel: string) =>
  readFileSync(join(__dirname, '..', 'migrations', rel), 'utf8');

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

function setup(
  ads: Row[],
  payments: Row[],
  vendors: Row[] = [],
  cats: Row[] = [],
) {
  return {
    ads: fakeRepo(ads) as never,
    adPayments: fakeRepo(payments) as never,
    vendors: fakeRepo(vendors) as never,
    categories: fakeRepo(cats) as never,
  };
}

describe('adv8 P1-1: exotic-digit receipt dedup key', () => {
  it('Devanagari/circled digits fold to the ASCII reference', () => {
    expect(normalizeReceiptRef('१२३४५६')).toBe('123456');
    expect(normalizeReceiptRef('①②③④⑤⑥')).toBe('123456');
    expect(normalizeReceiptRef('123456')).toBe('123456');
  });
  it('dedup queries use the stored norm column + legacy NULL scan', () => {
    const ops = src('ops/ops.module.ts');
    const pay = src('payment-reference.ts');
    expect(ops).toContain('a."receiptNumberNorm" = :norm');
    expect(ops).toContain('a."receiptNumberNorm" IS NULL');
    expect(ops).toContain('receiptNumberNorm:');
    expect(ops).not.toContain('translate(a."receiptNumber"');
    expect(pay).toContain('a."receiptNumberNorm" = :norm');
    const ent = src('entities.ts');
    expect(ent).toContain('IDX_ad_campaigns_receipt_norm');
    const m = mig('classifieds8-20261222.sql');
    expect(m).toContain('ADD COLUMN IF NOT EXISTS "receiptNumberNorm"');
    expect(m).toContain('ENABLE ROW LEVEL SECURITY');
    expect(mig('run-all.sh')).toContain('classifieds8-20261222.sql');
  });
});

describe('adv8 P2-1/P2-2: ledger heal edges', () => {
  it('rejected→stopped does not claim verified without a ledger row', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'rejected',
        paymentStatus: 'receipt_submitted',
        paidAmount: 200,
        receiptNumber: 'R123456',
        paymentMethod: 'wallet',
      },
    ];
    const payments: Row[] = [];
    const res = await applyAdReview(null, setup(ads, payments), {
      adId: 'ad1',
      status: 'stopped',
      reviewerId: 'admin',
    });
    expect(ads[0].status).toBe('stopped');
    expect(ads[0].paymentStatus).toBe('receipt_submitted');
    expect(payments).toEqual([]);
    expect(res.healed).toBe(false);
  });

  it('card ad rejected keeps verified and can be re-approved + booked', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: null,
        paymentMethod: 'card_gateway',
        paidAt: new Date(),
      },
    ];
    const payments: Row[] = [
      { id: 'p1', adId: 'ad1', vendorId: 'v1', amount: 200 },
    ];
    const env = setup(ads, payments);
    await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'rejected',
      reviewerId: 'admin',
    });
    expect(payments).toEqual([]);
    expect(ads[0].paymentStatus).toBe('verified');
    await applyAdReview(null, env, {
      adId: 'ad1',
      status: 'approved',
      reviewerId: 'admin',
    });
    expect(payments).toHaveLength(1);
    expect(ads[0].paymentStatus).toBe('verified');
  });

  it('23505 on heal insert rolls back to the savepoint, tx stays usable', async () => {
    const queries: string[] = [];
    const ad: Row = {
      id: 'ad1',
      vendorId: 'v1',
      createdById: 'u1',
      status: 'approved',
      paymentStatus: 'receipt_submitted',
      paidAmount: 200,
      receiptNumber: 'R123456',
      paymentMethod: 'wallet',
    };
    const adsRepo = fakeRepo([ad]);
    const paymentsRepo = {
      ...fakeRepo([]),
      async save() {
        await Promise.resolve();
        const e = new QueryFailedError('insert', [], new Error('dup'));
        (e as { driverError?: unknown }).driverError = { code: '23505' };
        throw e;
      },
    };
    const byName = new Map<string, unknown>();
    const mgr = {
      queryRunner: { isTransactionActive: true },
      query(sql: string) {
        queries.push(sql);
        return Promise.resolve([]);
      },
      getRepository(entity: { name: string }) {
        if (!byName.has(entity.name)) {
          byName.set(
            entity.name,
            entity.name === 'AdCampaign' ? adsRepo : paymentsRepo,
          );
        }
        return byName.get(entity.name);
      },
    };
    const res = await applyAdReviewInTx(mgr as never, {
      adId: 'ad1',
      status: 'approved',
      reviewerId: 'admin',
    });
    expect(queries).toContain('SAVEPOINT ad_ledger_heal');
    expect(queries).toContain('ROLLBACK TO SAVEPOINT ad_ledger_heal');
    expect(queries).toContain('RELEASE SAVEPOINT ad_ledger_heal');
    // Concurrent row exists => verified is truthful.
    expect(ad.paymentStatus).toBe('verified');
    expect(res.deduped).toBe(true);
  });
});

describe('adv8 P2-8: banOwner bounded batches', () => {
  it('450 siblings banned in keyset batches of at most 200', async () => {
    const ads: Row[] = [
      {
        id: 'ad-0000',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'verified',
        paidAmount: 200,
        receiptNumber: 'R0',
      },
    ];
    for (let i = 1; i <= 450; i++) {
      ads.push({
        id: `ad-${String(i).padStart(4, '0')}`,
        vendorId: 'v1',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'receipt_submitted',
        paidAmount: null,
        receiptNumber: null,
      });
    }
    const payments: Row[] = [
      { id: 'p0', adId: 'ad-0000', vendorId: 'v1', amount: 200 },
    ];
    const batchSizes: number[] = [];
    const adsRepo = {
      ...fakeRepo(ads),
      createQueryBuilder() {
        let lastId: string | null = null;
        let takeN = 0;
        const qb = {
          where() {
            return qb;
          },
          andWhere(_sql: string, params: { lastId: string }) {
            lastId = params.lastId;
            return qb;
          },
          orderBy() {
            return qb;
          },
          take(n: number) {
            takeN = n;
            return qb;
          },
          getMany() {
            const rows = ads
              .filter((a) => a.createdById === 'u1')
              .filter((a) => !lastId || a.id > lastId)
              .sort((a, b) => a.id.localeCompare(b.id))
              .slice(0, takeN);
            batchSizes.push(rows.length);
            return Promise.resolve(rows);
          },
        };
        return qb;
      },
    };
    const env = {
      ads: adsRepo as never,
      adPayments: fakeRepo(payments) as never,
      vendors: fakeRepo([
        { id: 'v1', nameAr: 'نشاط', categoryId: 'c1', ownerId: 'o1' },
      ]) as never,
      categories: fakeRepo([{ id: 'c-class', slug: 'classifieds' }]) as never,
    };
    const res = await applyAdReview(null, env, {
      adId: 'ad-0000',
      status: 'banned',
      reviewerId: 'admin',
      banOwner: true,
    });
    expect(res.bannedSiblingIds).toHaveLength(450);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(200);
    expect(ads.every((a) => a.status === 'banned')).toBe(true);
    expect(payments).toEqual([]);
  });
});

describe('adv8 P1-3/P2-6: reports', () => {
  const uuid = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  function reportsSvc(opts: {
    report?: Row;
    ad: Row;
    vendor: Row;
    cats: Row[];
  }) {
    const svc = Object.create(ReportsService.prototype) as ReportsService &
      Record<string, unknown>;
    svc.reports = fakeRepo(opts.report ? [opts.report] : []);
    svc.ads = fakeRepo([opts.ad]);
    svc.vendors = fakeRepo([opts.vendor]);
    svc.users = fakeRepo([
      { id: 'creator', fullName: 'منشئ', role: 'customer', email: 'c@x' },
      { id: 'owner1', fullName: 'صاحب', role: 'vendor', email: 'o@x' },
      { id: 'reporter', fullName: 'مبلّغ', role: 'customer', email: 'r@x' },
    ]);
    svc.notifications = fakeRepo([]);
    svc.audit = fakeRepo([]);
    svc.subs = fakeRepo([]);
    svc.push = { sendToUser: () => Promise.resolve(undefined) };
    svc.ds = {
      getRepository(entity: { name: string }) {
        if (entity.name === 'Category') return fakeRepo(opts.cats);
        if (entity.name === 'User') return svc.users;
        return fakeRepo([]);
      },
    };
    return svc;
  }

  it('creator with manage grant cannot dismiss a report on his own ad', async () => {
    const svc = reportsSvc({
      report: {
        id: uuid(1),
        no: 'RP-101',
        kind: 'ad',
        targetId: uuid(2),
        reporterId: 'reporter',
        reporterName: 'مبلّغ',
        status: 'new',
        reason: 'x',
        targetLabel: 'إعلان',
      },
      ad: {
        id: uuid(2),
        vendorId: uuid(3),
        createdById: 'creator',
        titleAr: 'إعلان',
        status: 'approved',
      },
      vendor: {
        id: uuid(3),
        nameAr: 'الإعلانات المبوبة',
        categoryId: 'cat-class',
        ownerId: 'platform',
      },
      cats: [{ id: 'cat-class', slug: 'classifieds' }],
    });
    await expect(
      svc.actionReport(uuid(1), { id: 'creator', role: 'employee' } as never, {
        action: 'dismiss',
      }),
    ).rejects.toThrow(/ماينفعش تقرّر/);
  });

  it('same-named vendor outside classifieds may not report his own ad', async () => {
    const svc = reportsSvc({
      ad: {
        id: uuid(2),
        vendorId: uuid(3),
        createdById: 'someone',
        titleAr: 'إعلان',
        status: 'approved',
      },
      vendor: {
        id: uuid(3),
        nameAr: 'الإعلانات المبوبة',
        categoryId: 'cat-food',
        ownerId: 'owner1',
      },
      cats: [{ id: 'cat-class', slug: 'classifieds' }],
    });
    await expect(
      svc.createReport({ id: 'owner1', role: 'vendor' } as never, {
        kind: 'ad',
        targetId: uuid(2),
        reason: 'بلاغ ذاتي',
      }),
    ).rejects.toThrow(/ماينفعش تبلّغ/);
  });

  it('open-duplicate re-check inside tx + unique index backstop', () => {
    const reports = src('reports/reports.module.ts');
    expect(reports).toContain('user-report-open:');
    expect(reports).toContain('mintDeduped');
    expect(src('entities.ts')).toContain('UQ_reports_open_dup');
    expect(mig('classifieds8-20261222.sql')).toContain('UQ_reports_open_dup');
  });
});

describe('adv8 P2-11: seeker name bound to account', () => {
  it('dto.name is never stored; account name wins', async () => {
    const svc = Object.create(JobsService.prototype) as JobsService &
      Record<string, unknown>;
    const seekers: Row[] = [];
    svc.seekers = fakeRepo(seekers);
    svc.users = fakeRepo([
      { id: 'u1', fullName: 'الاسم الحقيقي', phone: '01012345678' },
    ]);
    svc.ds = {
      getRepository(entity: { name: string }) {
        if (entity.name === 'Category')
          return fakeRepo([{ id: 'cj', slug: 'jobs', isActive: true }]);
        return fakeRepo([]);
      },
    };
    svc.notifyAdmins = () => Promise.resolve(undefined);
    const out = (await svc.createSeeker(
      { id: 'u1', role: 'customer' } as never,
      {
        name: 'اسم شخص آخر',
        specialization: 'كهرباء',
        phone: '01012345678',
      },
    )) as { name: string };
    expect(out.name).toBe('الاسم الحقيقي');
    expect(seekers[0].name).toBe('الاسم الحقيقي');
  });
});

describe('adv8 source pins: finance/admin/ops/jobs', () => {
  it('P1-2 ledger uses the report rule (existing approved/stopped only)', () => {
    const fin = src('finance/finance.module.ts');
    expect(fin).toContain(
      "if (!camp || !['approved', 'stopped'].includes(camp.status))",
    );
    expect(fin).not.toContain(
      "if (camp && ['banned', 'rejected'].includes(camp.status)) continue;",
    );
  });
  it('P2-5 date range pushed into every ledger source', () => {
    const fin = src('finance/finance.module.ts');
    expect(fin).toContain("coalesceDateWhere(w, ['confirmedAt', 'createdAt'])");
    expect(fin).toContain("['reviewedAt', 'createdAt']");
    expect(fin).toContain('coalesceDateWhere');
    expect(fin).toContain("'balancePaidAt',");
    expect(fin).toContain("'paidAt',");
    expect(fin).toContain("'createdAt',");
    expect(fin).toContain('deliveredInRange');
    expect(fin).toContain('paidCashAmount: MoreThan(0)');
  });
  it('P2-3 dues/counters fail closed', () => {
    const admin = src('admin/admin.module.ts');
    const dues = admin.slice(admin.indexOf('async duesSummaryViaPeople'));
    expect(dues.slice(0, 1600)).not.toContain('.catch(() => [])');
    expect(dues.slice(0, 1600)).toContain('المستخدم غير معروف');
    const counters = admin.slice(admin.indexOf('async dashboardCounters'));
    expect(counters.slice(0, 3200)).not.toContain('.catch(() => [])');
  });
  it('P2-4 name filter: whitespace fold + batched exact scan', () => {
    const admin = src('admin/admin.module.ts');
    expect(admin).toContain('nameMatches(c.fullName, opts.customerName)');
    expect(admin).toContain(".orderBy('u.id', 'ASC')");
    expect(admin).not.toContain('.take(5000)\n          .getMany()');
  });
  it('P2-7 jobs eligibility locks + patch-only update', () => {
    const jobs = src('jobs/jobs.module.ts');
    expect(jobs).toContain('lockJobEligibilityRows');
    expect(jobs).toContain('const patch: Partial<Job> = {};');
    expect(jobs).toContain('Object.assign(locked, patch)');
    expect(jobs).not.toContain(
      'Object.assign(locked, {\n          title: j.title,',
    );
  });
  it('P2-9 activeAds truncation is explicit', () => {
    const ops = src('ops/ops.module.ts');
    expect(ops).toContain('scanTruncated');
    expect(ops).toContain('X-Ads-Scan-Truncated');
    expect(ops).toContain('const MAX_CANDIDATES = need + 20000;');
  });
  it('P2-10 listAds sanitizes team/scoped rows', () => {
    const ops = src('ops/ops.module.ts');
    const list = ops.slice(ops.indexOf('async listAds('));
    expect(list.slice(0, 3400)).toContain('adv8 P2-10');
    expect(list.slice(0, 3400)).toContain('receiptNumberNorm: _rnn');
  });
});
