// Jobs + service-requests remaining-4 slice (2026-12-22): the
// quotesTruncated flag must be TRUE only when quotes were actually
// hidden from THIS viewer, and the frontend must carry + show it.
// Synthetic fakes only — no DB, no production data.
import { readFileSync } from 'fs';
import { join } from 'path';
import { ServiceRequestsService } from './service-requests/service-requests.module';

type Row = Record<string, unknown> & { id?: string };
type Svc = { [k: string]: unknown };
const CUST = '11111111-1111-4111-8111-111111111111';
const VOWNER = '33333333-3333-4333-8333-333333333333';
const VID = '44444444-4444-4444-8444-444444444444';
const VID2 = '44444444-4444-4444-8444-444444444445';
const CAT = '55555555-5555-4555-8555-555555555555';
const RID = '66666666-6666-4666-8666-666666666666';
const PID = '77777777-7777-4777-8777-777777777777';
const QID = '99999999-9999-4999-8999-999999999999';

const dayPlus = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function setup(quotes: Row[]) {
  const svc = Object.create(ServiceRequestsService.prototype) as Svc;
  svc.quotes = {
    find: (opts: Row = {}) => {
      let rows = [...quotes].sort(
        (a, b) =>
          new Date(b.createdAt as string).getTime() -
          new Date(a.createdAt as string).getTime(),
      );
      if (typeof opts.take === 'number') rows = rows.slice(0, opts.take);
      return Promise.resolve(rows);
    },
  };
  svc.users = {
    find: () =>
      Promise.resolve([
        { id: CUST, fullName: 'عميل', gender: 'male' },
        { id: VOWNER, fullName: 'تاجر', gender: 'male' },
      ]),
  };
  svc.vendors = {
    find: () =>
      Promise.resolve([
        {
          id: VID,
          ownerId: VOWNER,
          categoryId: CAT,
          nameAr: 'نشاط سباكة',
          status: 'approved',
          activityFrozen: false,
          activationState: 'active',
        },
        {
          id: VID2,
          ownerId: VOWNER,
          categoryId: CAT,
          nameAr: 'نشاط منافس',
          status: 'approved',
          activityFrozen: false,
          activationState: 'active',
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
  svc.ds = {
    query: (sql: string) =>
      sql.includes('service_request_quotes')
        ? Promise.reject(new Error('fake: no window query'))
        : Promise.resolve([]),
    getRepository: () => ({ find: () => Promise.resolve([]) }),
  };
  const row: Row = {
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
  };
  return (viewer: Row) =>
    (
      svc as never as {
        presentMany: (r: Row[], v: Row) => Promise<Row[]>;
      }
    ).presentMany([row], viewer);
}

const mkQuotes = (n: number, vendorId: string, status = 'open'): Row[] => {
  const base = Date.now() - n * 60000;
  return Array.from({ length: n }, (_, i) => ({
    id: `q-${vendorId.slice(-1)}-${i}`,
    requestId: RID,
    vendorId,
    productId: PID,
    price: 100 + i,
    note: null,
    status,
    createdAt: new Date(base + i * 60000),
  }));
};

describe('remaining4: quotesTruncated is truthful per viewer', () => {
  it('exactly 100 quotes: nothing hidden, flag false, all shown', async () => {
    const out = await setup(mkQuotes(100, VID2))({ kind: 'full' });
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTruncated).toBe(false);
  });
  it('101 quotes: flag true, exactly 100 shown', async () => {
    const out = await setup(mkQuotes(101, VID2))({ kind: 'full' });
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTruncated).toBe(true);
  });
  it('vendor viewer: competitor flood does not set his flag nor hide his own quote', async () => {
    const quotes = [
      ...mkQuotes(299, VID2, 'withdrawn'),
      {
        id: QID,
        requestId: RID,
        vendorId: VID,
        productId: PID,
        price: 500,
        note: null,
        status: 'open',
        createdAt: new Date(),
      },
    ];
    const out = await setup(quotes)({
      kind: 'vendor',
      vendorIds: new Set([VID]),
    });
    const presented = out[0].quotes as Row[];
    expect(presented.map((q) => q.id)).toEqual([QID]);
    expect(out[0].quotesTruncated).toBe(false);
  });
  it('vendor viewer with >100 own quotes: flag true, 100 shown', async () => {
    const out = await setup(mkQuotes(120, VID))({
      kind: 'vendor',
      vendorIds: new Set([VID]),
    });
    expect((out[0].quotes as Row[]).length).toBe(100);
    expect(out[0].quotesTruncated).toBe(true);
  });
});

describe('remaining4: frontend carries and shows quotesTruncated', () => {
  const fe = readFileSync(
    join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf8',
  );
  it('server mapper keeps the flag (not dropped on sync)', () => {
    expect(fe).toContain('quotesTruncated:!!s.quotesTruncated');
  });
  it('customer + owner + vendor views render the truncation notice', () => {
    expect(fe).toContain('ADV9-JS-R4 quotes-truncated-notice');
    const hits = fe.split('dnQuotesTruncNotice(r)').length - 1;
    expect(hits).toBeGreaterThanOrEqual(3);
  });
  it('notice has an English dictionary entry (language switch in place)', () => {
    expect(fe).toContain('Showing the latest 100 price quotes');
  });
});
