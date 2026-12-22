// quotesTruncated option-B delta over 0749e65b (2026-12-22):
// viewer total + scoped endpoint + load-more; sentinel kept.
// The customer must know the
// quote list is truncated, its true total, and how to reach the
// rest — without leaking competitors' quotes to a vendor viewer.
// Synthetic fakes only; no DB, no production data.
import { readFileSync } from 'fs';
import { join } from 'path';
import { ServiceRequestsService } from './service-requests/service-requests.module';

type Row = Record<string, unknown> & { id?: string };
type Svc = { [k: string]: unknown };
const CUST = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const VOWNER = '33333333-3333-4333-8333-333333333333';
const VID = '44444444-4444-4444-8444-444444444444';
const VID2 = '44444444-4444-4444-8444-444444444445';
const CAT = '55555555-5555-4555-8555-555555555555';
const RID = '66666666-6666-4666-8666-666666666666';
const RID2 = '66666666-6666-4666-8666-666666666667';
const PID = '77777777-7777-4777-8777-777777777777';

const dayPlus = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const opValue = (v: unknown): unknown =>
  v && typeof v === 'object' && '_value' in (v as Row) ? (v as Row)._value : v;
function matchWhere(row: Row, where: Row): boolean {
  for (const [k, v] of Object.entries(where)) {
    const val = opValue(v);
    if (Array.isArray(val)) {
      if (!val.includes(row[k])) return false;
    } else if (row[k] !== val) return false;
  }
  return true;
}
const byCreatedDesc = (a: Row, b: Row) =>
  new Date(b.createdAt as string).getTime() -
  new Date(a.createdAt as string).getTime();

function quotesRepo(quotes: Row[]) {
  return {
    find: (opts: Row = {}) => {
      let rows = quotes.filter((q) => matchWhere(q, (opts.where ?? {}) as Row));
      const order = (opts.order ?? {}) as Row;
      rows.sort((a, b) =>
        order.createdAt === 'ASC' ? -byCreatedDesc(a, b) : byCreatedDesc(a, b),
      );
      const skip = typeof opts.skip === 'number' ? opts.skip : 0;
      if (skip) rows = rows.slice(skip);
      if (typeof opts.take === 'number') rows = rows.slice(0, opts.take);
      return Promise.resolve(rows);
    },
    count: (opts: Row = {}) =>
      Promise.resolve(
        quotes.filter((q) => matchWhere(q, (opts.where ?? {}) as Row)).length,
      ),
    createQueryBuilder: () => {
      const params: Row = {};
      let skip = 0;
      let take = 100;
      const qb: Row = {
        where: (_sql: string, p: Row) => (Object.assign(params, p), qb),
        andWhere: (_sql: string, p: Row) => (Object.assign(params, p), qb),
        orderBy: () => qb,
        addOrderBy: () => qb,
        skip: (n: number) => ((skip = n), qb),
        take: (n: number) => ((take = n), qb),
        getManyAndCount: () => {
          let rows = quotes.filter((q) => q.requestId === params.rid);
          if (Array.isArray(params.vids))
            rows = rows.filter((q) =>
              (params.vids as string[]).includes(q.vendorId as string),
            );
          rows.sort(
            (a, b) =>
              (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) ||
              byCreatedDesc(a, b) ||
              String(b.id).localeCompare(String(a.id)),
          );
          return Promise.resolve([rows.slice(skip, skip + take), rows.length]);
        },
      };
      return qb;
    },
  };
}
function makeQuotes(
  n: number,
  over: (i: number) => Row = () => ({}),
  requestId: string = RID,
  base = Date.now() - 1000 * 60000,
): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `q-${requestId.slice(-1)}-${String(i).padStart(4, '0')}`,
    requestId,
    vendorId: VID2,
    productId: PID,
    price: 100 + i,
    note: null,
    status: 'withdrawn',
    createdAt: new Date(base + i * 60000),
    ...over(i),
  }));
}
function srSvc(quotes: Row[], requestOver: Row = {}): Svc {
  const svc = Object.create(ServiceRequestsService.prototype) as Svc;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.auditEvent = jest.fn(() => Promise.resolve(undefined));
  svc.config = { findOne: () => Promise.resolve(null) };
  svc.quotes = quotesRepo(quotes);
  svc.users = {
    find: () =>
      Promise.resolve([
        { id: CUST, fullName: 'عميل', gender: 'male' },
        { id: VOWNER, fullName: 'مقدم', gender: 'male' },
      ]),
    findOne: (opts: Row = {}) => {
      const id = ((opts.where ?? {}) as Row).id;
      return Promise.resolve(
        id === CUST
          ? { id: CUST, role: 'customer' }
          : id === OTHER
            ? { id: OTHER, role: 'customer' }
            : { id, role: 'customer' },
      );
    },
  };
  svc.vendors = {
    find: () =>
      Promise.resolve([
        {
          id: VID,
          ownerId: VOWNER,
          categoryId: CAT,
          nameAr: 'نشاطي',
          status: 'approved',
        },
        {
          id: VID2,
          ownerId: VOWNER,
          categoryId: CAT,
          nameAr: 'منافس',
          status: 'approved',
        },
      ]),
  };
  svc.products = {
    find: () => Promise.resolve([{ id: PID, nameAr: 'سباكة منزلية' }]),
  };
  svc.categories = {
    find: () =>
      Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
  };
  svc.offersFor = () => Promise.resolve([]);
  svc.myServiceVendors = () => Promise.resolve([]);
  svc.ds = {
    query: (sql: string) =>
      sql.includes('service_request_quotes')
        ? Promise.reject(new Error('fake: no window query'))
        : Promise.resolve([]),
    getRepository: () => ({
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(null),
    }),
  };
  const request: Row = {
    id: RID,
    requestNumber: 'SR-TEST',
    userId: CUST,
    type: 'سباكة',
    area: 'ديرب نجم',
    date: dayPlus(2),
    timeHour: 10,
    description: 'تسريب',
    status: 'open',
    vendorId: null,
    ...requestOver,
  };
  svc.requests = {
    findOne: (opts: Row = {}) =>
      Promise.resolve(((opts.where ?? {}) as Row).id === RID ? request : null),
  };
  svc.__request = request;
  return svc;
}
type Present = {
  presentMany: (r: Row[], v?: Row) => Promise<Row[]>;
  listQuotes: (
    u: Row,
    id: string,
    limit?: unknown,
    offset?: unknown,
  ) => Promise<Row>;
};
const asSvc = (s: Svc) => s as never as Present;

describe('quotesTruncated: total + flag are viewer-scoped and exact', () => {
  it('exactly 100 quotes is NOT truncated and total is 100', async () => {
    const svc = srSvc(makeQuotes(100));
    const out = await asSvc(svc).presentMany([svc.__request as Row]);
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTotal).toBe(100);
    expect(out[0].quotesTruncated).toBe(false);
  });
  it('250 quotes: 100 shown, total 250, truncated, open kept', async () => {
    const quotes = makeQuotes(250, (i) =>
      i === 0 ? { status: 'open', vendorId: VID } : {},
    );
    const svc = srSvc(quotes);
    const out = await asSvc(svc).presentMany([svc.__request as Row]);
    const shown = out[0].quotes as Row[];
    expect(shown.length).toBe(100);
    expect(shown.some((q) => q.status === 'open')).toBe(true);
    expect(out[0].quotesTotal).toBe(250);
    expect(out[0].quotesTruncated).toBe(true);
  });
  it('vendor viewer: competitor history neither leaks nor flags', async () => {
    const quotes = makeQuotes(299);
    quotes.push({
      id: 'q-own',
      requestId: RID,
      vendorId: VID,
      productId: PID,
      price: 500,
      note: null,
      status: 'open',
      createdAt: new Date(),
    });
    const svc = srSvc(quotes);
    const out = await asSvc(svc).presentMany([svc.__request as Row], {
      kind: 'vendor',
      vendorIds: new Set([VID]),
    });
    const shown = out[0].quotes as Row[];
    expect(shown.map((q) => q.id)).toEqual(['q-own']);
    expect(out[0].quotesTotal).toBe(1);
    expect(out[0].quotesTruncated).toBe(false);
  });
  it('vendor with 150 own quotes: total is his own 150', async () => {
    const quotes = [
      ...makeQuotes(150, () => ({ vendorId: VID })),
      ...makeQuotes(10, () => ({ vendorId: VID2 })),
    ];
    const svc = srSvc(quotes);
    const out = await asSvc(svc).presentMany([svc.__request as Row], {
      kind: 'vendor',
      vendorIds: new Set([VID]),
    });
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTotal).toBe(150);
    expect(out[0].quotesTruncated).toBe(true);
  });
  it('fallback: one huge history cannot crowd out another request', async () => {
    const now = Date.now();
    const quotes = [
      ...makeQuotes(300, () => ({}), RID, now - 300 * 60000),
      ...makeQuotes(5, () => ({}), RID2, now - 10000 * 60000),
    ];
    const svc = srSvc(quotes);
    const second = { ...(svc.__request as Row), id: RID2 };
    const out = await asSvc(svc).presentMany([svc.__request as Row, second]);
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTotal).toBe(300);
    expect(out[0].quotesTruncated).toBe(true);
    expect((out[1].quotes as Row[]).length).toBe(5);
    expect(out[1].quotesTotal).toBe(5);
    expect(out[1].quotesTruncated).toBe(false);
  });
});

describe('GET :id/quotes pagination reaches the rest, scoped', () => {
  it('owner customer pages through all 250 with no duplicates', async () => {
    const quotes = makeQuotes(250, (i) => (i === 0 ? { status: 'open' } : {}));
    const svc = srSvc(quotes);
    const seen = new Set<string>();
    let offset: unknown = 0;
    for (const [wantLen, wantTrunc] of [
      [100, true],
      [100, true],
      [50, false],
    ] as const) {
      const page = await asSvc(svc).listQuotes({ id: CUST }, RID, 100, offset);
      const items = page.items as Row[];
      expect(items.length).toBe(wantLen);
      expect(page.total).toBe(250);
      expect(page.truncated).toBe(wantTrunc);
      for (const q of items) {
        expect(seen.has(q.id as string)).toBe(false);
        seen.add(q.id as string);
      }
      offset = Number(offset) + items.length;
    }
    expect(seen.size).toBe(250);
    const first = await asSvc(svc).listQuotes({ id: CUST }, RID, 1, 0);
    expect((first.items as Row[])[0].status).toBe('open');
  });
  it('limit clamps to 100 and garbage offset/limit are safe', async () => {
    const svc = srSvc(makeQuotes(250));
    const page = await asSvc(svc).listQuotes({ id: CUST }, RID, 9999, -5);
    expect((page.items as Row[]).length).toBe(100);
    expect(page.limit).toBe(100);
    expect(page.offset).toBe(0);
    const bad = await asSvc(svc).listQuotes({ id: CUST }, RID, 'x', 'y');
    expect((bad.items as Row[]).length).toBe(100);
    expect(bad.offset).toBe(0);
  });
  it('another customer gets 404, never the quotes', async () => {
    const svc = srSvc(makeQuotes(3));
    await expect(
      asSvc(svc).listQuotes({ id: OTHER }, RID),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('vendor sees only his own quotes and his own total', async () => {
    const quotes = [
      ...makeQuotes(120, () => ({ vendorId: VID })),
      ...makeQuotes(80, () => ({ vendorId: VID2 })),
    ];
    const svc = srSvc(quotes);
    svc.myServiceVendors = () => Promise.resolve([{ id: VID }]);
    const page = await asSvc(svc).listQuotes({ id: VOWNER }, RID, 100, 100);
    const items = page.items as Row[];
    expect(page.total).toBe(120);
    expect(items.length).toBe(20);
    expect(page.truncated).toBe(false);
    expect(items.every((q) => q.vendorId === VID)).toBe(true);
  });
  it('broadcast vendor with no own quote cannot probe the request', async () => {
    const svc = srSvc(makeQuotes(3));
    svc.myServiceVendors = () => Promise.resolve([{ id: VID }]);
    await expect(
      asSvc(svc).listQuotes({ id: VOWNER }, RID),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('targeted vendor with no quotes yet gets an honest empty page', async () => {
    const svc = srSvc(makeQuotes(3));
    svc.myServiceVendors = () => Promise.resolve([{ id: VID }]);
    const targeted = srSvc(makeQuotes(3), { vendorId: VID });
    targeted.myServiceVendors = svc.myServiceVendors;
    const page = await asSvc(targeted).listQuotes({ id: VOWNER }, RID);
    expect(page.total).toBe(0);
    expect(page.items).toEqual([]);
    expect(page.truncated).toBe(false);
  });
});

describe('frontend shows truncation, total and a way to the rest', () => {
  const html = readFileSync(
    join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf8',
  );
  it('carries quotesTotal/quotesTruncated from the server row', () => {
    expect(html).toContain('quotesTruncated');
    expect(html).toContain('quotesTotal');
  });
  it('renders a bilingual notice and load-more wired to the API', () => {
    expect(html).toContain('dnLoadMoreSvcQuotes');
    expect(html).toContain('/quotes?limit=100&offset=');
    expect(html).toContain('Show the remaining quotes');
    expect(html.split('function dnQuotesTruncNotice').length - 1).toBe(1);
    expect(html).not.toContain('dnSvcQuotesTruncHTML');
    expect(html).toContain('quotesTotal:');
    expect(html).toContain('quotesOffset:');
  });
});

describe('option-B boundaries 99/100/101 + prefix + IDOR 404', () => {
  it.each([
    [99, 99, false],
    [100, 100, false],
    [101, 100, true],
  ])(
    '%i quotes: shown %i, truncated=%s, total exact',
    async (n, shown, trunc) => {
      const svc = srSvc(makeQuotes(n));
      const out = await asSvc(svc).presentMany([svc.__request as Row]);
      expect((out[0].quotes as Row[]).length).toBe(shown);
      expect(out[0].quotesTotal).toBe(n);
      expect(out[0].quotesTruncated).toBe(trunc);
      expect(out[0].quotesTruncated).toBe(
        (out[0].quotesTotal as number) > (out[0].quotes as Row[]).length,
      );
    },
  );
  it('vendor with exactly 100 own of 250: no flag, total 100 only', async () => {
    const quotes = [
      ...makeQuotes(100, (i) => ({ id: `own-${i}`, vendorId: VID })),
      ...makeQuotes(150, (i) => ({ id: `comp-${i}`, vendorId: VID2 })),
    ];
    const svc = srSvc(quotes);
    const out = await asSvc(svc).presentMany([svc.__request as Row], {
      kind: 'vendor',
      vendorIds: new Set([VID]),
    });
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTotal).toBe(100);
    expect(out[0].quotesTruncated).toBe(false);
  });
  it('first-100 shown set = endpoint page 1; offset 100 = the rest', async () => {
    const quotes = makeQuotes(250, (i) => ({
      id: `u-${String(i).padStart(4, '0')}`,
      status: i % 3 === 0 ? 'open' : 'withdrawn',
    }));
    const svc = srSvc(quotes);
    const out = await asSvc(svc).presentMany([svc.__request as Row]);
    const shownIds = new Set((out[0].quotes as Row[]).map((q) => q.id));
    const page1 = await asSvc(svc).listQuotes({ id: CUST }, RID, 100, 0);
    expect(new Set((page1.items as Row[]).map((q) => q.id))).toEqual(shownIds);
    const rest = await asSvc(svc).listQuotes({ id: CUST }, RID, 100, 100);
    const rest2 = await asSvc(svc).listQuotes({ id: CUST }, RID, 100, 200);
    const all = new Set([
      ...shownIds,
      ...(rest.items as Row[]).map((q) => q.id),
      ...(rest2.items as Row[]).map((q) => q.id),
    ]);
    expect(all.size).toBe(250);
    expect(rest2.truncated).toBe(false);
  });
  it('IDOR: other customer, explorer vendor, nonexistent = same 404', async () => {
    const svc = srSvc(makeQuotes(3));
    const grab = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return null;
      } catch (e) {
        const err = e as { status?: number; message?: string };
        return { status: err.status, message: err.message };
      }
    };
    const other = await grab(() => asSvc(svc).listQuotes({ id: OTHER }, RID));
    svc.myServiceVendors = () => Promise.resolve([{ id: VID }]);
    const explorer = await grab(() =>
      asSvc(svc).listQuotes({ id: VOWNER }, RID),
    );
    const missing = await grab(() =>
      asSvc(svc).listQuotes(
        { id: CUST },
        '66666666-6666-4666-8666-666666666699',
      ),
    );
    const garbage = await grab(() => asSvc(svc).listQuotes({ id: CUST }, 'x'));
    expect(other).toEqual({ status: 404, message: 'طلب الخدمة غير موجود' });
    expect(explorer).toEqual(other);
    expect(missing).toEqual(other);
    expect(garbage).toEqual(other);
  });
  it('offset beyond total: empty page, true total, not truncated', async () => {
    const svc = srSvc(makeQuotes(5));
    const page = await asSvc(svc).listQuotes({ id: CUST }, RID, 100, 999);
    expect(page.items).toEqual([]);
    expect(page.total).toBe(5);
    expect(page.truncated).toBe(false);
  });
});
