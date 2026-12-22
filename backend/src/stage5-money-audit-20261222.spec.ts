// Independent post-merge money audit on stage5 cb3841b2 (2026-12-22).
// Union defects: individually-correct branch fixes whose merged
// system was weaker than either side's gate.
import { readFileSync } from 'fs';
import { join } from 'path';
import { applyAdReview } from './ad-review-tx';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

type Row = Record<string, unknown> & { id: string };
function fakeRepo(rows: Row[]) {
  return {
    rows,
    findOne({
      where,
    }: {
      where: Record<string, unknown>;
    }): Promise<Row | null> {
      return Promise.resolve(
        rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ??
          null,
      );
    },
    find({ where }: { where?: Record<string, unknown> } = {}): Promise<Row[]> {
      if (!where) return Promise.resolve([...rows]);
      return Promise.resolve(
        rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)),
      );
    },
    update(
      where: Record<string, unknown>,
      patch: Record<string, unknown>,
    ): Promise<{ affected: number }> {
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
    save(x: Row): Promise<Row> {
      if (!rows.includes(x)) rows.push(x);
      return Promise.resolve(x);
    },
    remove(xs: Row[]): Promise<Row[]> {
      for (const x of xs) {
        const i = rows.indexOf(x);
        if (i >= 0) rows.splice(i, 1);
      }
      return Promise.resolve(xs);
    },
  };
}

describe('stage5 money union: ad heal must not bypass the approval payment gate', () => {
  it('same-status approved heal with partial payment inserts no ledger and does not verify', async () => {
    // ops.reviewAd approval gate (A2-05): paidAmount < price can
    // never approve. The classifieds7 same-status heal ran before
    // that gate and booked the partial amount as verified revenue.
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'receipt_submitted',
        price: 200,
        paidAmount: 1,
        receiptNumber: 'R1',
      },
    ];
    const payments: Row[] = [];
    const res = await applyAdReview(
      null,
      {
        ads: fakeRepo(ads) as never,
        adPayments: fakeRepo(payments) as never,
        vendors: fakeRepo([
          { id: 'v1', nameAr: 'نشاط', categoryId: 'c1' },
        ]) as never,
        categories: fakeRepo([{ id: 'c1', slug: 'food' }]) as never,
      },
      { adId: 'ad1', status: 'approved', reviewerId: 'admin' },
    );
    expect(res.deduped).toBe(true);
    expect(payments).toEqual([]);
    expect(ads[0].paymentStatus).toBe('receipt_submitted');
  });

  it('full payment still heals (ledger + verified)', async () => {
    const ads: Row[] = [
      {
        id: 'ad1',
        vendorId: 'v1',
        createdById: 'u1',
        status: 'approved',
        paymentStatus: 'receipt_submitted',
        price: 200,
        paidAmount: 200,
        receiptNumber: 'R1',
      },
    ];
    const payments: Row[] = [];
    await applyAdReview(
      null,
      {
        ads: fakeRepo(ads) as never,
        adPayments: fakeRepo(payments) as never,
        vendors: fakeRepo([
          { id: 'v1', nameAr: 'نشاط', categoryId: 'c1' },
        ]) as never,
        categories: fakeRepo([{ id: 'c1', slug: 'food' }]) as never,
      },
      { adId: 'ad1', status: 'approved', reviewerId: 'admin' },
    );
    expect(payments).toHaveLength(1);
    expect(ads[0].paymentStatus).toBe('verified');
  });
});

describe('stage5 money union: confinement lookup failure must not widen scope', () => {
  it('dues + dashboard counters propagate team-lookup errors (no fail-open to platform-wide)', () => {
    const admin = src('admin/admin.module.ts');
    // Both confinement sites: a swallowed error read as "no team
    // rows" = unscoped platform delegate = every vendor's dues.
    const dues = admin.slice(admin.indexOf('async duesSummaryViaPeople'));
    expect(dues.slice(0, 1600)).not.toContain('.catch(() => [])');
    const counters = admin.slice(
      admin.indexOf('Dynamic-API audit P2-6'),
      admin.indexOf('Dynamic-API audit P2-6') + 1200,
    );
    expect(counters).not.toContain('.catch(() => [])');
  });

  it('customerName report candidates fold whitespace like normName and are not silently capped', () => {
    const admin = src('admin/admin.module.ts');
    const seg = admin.slice(
      admin.indexOf('if (opts.customerName?.trim())'),
      admin.indexOf(
        'const userById',
        admin.indexOf('if (opts.customerName?.trim())'),
      ),
    );
    // normName collapses \s+ to one space; the SQL prefilter must
    // be a superset of nameMatches or a double-spaced stored name
    // silently drops out of the money report.
    expect(seg).toContain("'\\\\s+', ' '");
    // An unordered take(5000) silently drops exact matches beyond
    // the cut — the report then undercounts with no flag.
    expect(seg).not.toContain('.take(5000)');
  });
});
