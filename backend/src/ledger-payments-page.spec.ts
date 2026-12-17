// Integration fix (final consolidation): the global-scale
// 1000-row ledger cap must never truncate silently. The paged
// service method reports totalRows/truncated/hasMore/nextOffset,
// the array-shaped method stays compatible, and the controller
// mirrors the metadata in headers (+ ?meta=1 body).
import { PeopleService, SubscriptionsController } from './people/people.module';

interface PaymentRow {
  id: string;
  vendorId: string;
  kind: string;
  amount: string;
  method: string;
  paidAt: Date;
  periodStart: null;
  periodEnd: null;
  source: string;
}
interface MockPeopleService {
  payments: {
    findAndCount: (opts: { take: number }) => Promise<[PaymentRow[], number]>;
  };
  vendors: {
    find: () => Promise<Array<{ id: string; nameAr: string; ownerId: string }>>;
  };
  users: {
    find: () => Promise<Array<{ id: string; fullName: string }>>;
  };
}
interface MockSubscriptionsController {
  svc: PeopleService;
  ledgerPayments: SubscriptionsController['ledgerPayments'];
}

function svcWith(total: number, pageRows: number) {
  const svc = Object.create(
    PeopleService.prototype,
  ) as unknown as MockPeopleService;
  const rows: PaymentRow[] = Array.from({ length: pageRows }, (_, i) => ({
    id: `p${i}`,
    vendorId: 'v1',
    kind: 'subscription',
    amount: '10',
    method: 'cash',
    paidAt: new Date(),
    periodStart: null,
    periodEnd: null,
    source: 'manual',
  }));
  svc.payments = {
    findAndCount: (opts: { take: number }) => {
      expect(opts.take).toBeLessThanOrEqual(1000);
      return Promise.resolve<[PaymentRow[], number]>([
        rows.slice(0, opts.take),
        total,
      ]);
    },
  };
  svc.vendors = {
    find: () => Promise.resolve([{ id: 'v1', nameAr: 'نشاط', ownerId: 'u1' }]),
  };
  svc.users = {
    find: () => Promise.resolve([{ id: 'u1', fullName: 'مالك' }]),
  };
  return svc as unknown as PeopleService;
}

describe('ledger payments page metadata (no silent 1000 truncation)', () => {
  it('reports truncated/hasMore/nextOffset when total exceeds the page', async () => {
    const { items, page } = await svcWith(2500, 1000).listLedgerPaymentsPage(
      {},
    );
    expect(items).toHaveLength(1000);
    expect(page).toEqual({
      limit: 1000,
      offset: 0,
      totalRows: 2500,
      truncated: true,
      hasMore: true,
      nextOffset: 1000,
    });
  });

  it('last page is not truncated and has no next offset', async () => {
    const { page } = await svcWith(2500, 500).listLedgerPaymentsPage({
      limit: '1000',
      offset: '2000',
    });
    expect(page.truncated).toBe(false);
    expect(page.hasMore).toBe(false);
    expect(page.nextOffset).toBeNull();
    expect(page.totalRows).toBe(2500);
  });

  it('empty page still reports the true total', async () => {
    const { items, page } = await svcWith(2500, 0).listLedgerPaymentsPage({
      offset: '9999',
    });
    expect(items).toEqual([]);
    expect(page.totalRows).toBe(2500);
  });

  it('array-shaped listLedgerPayments stays compatible', async () => {
    const items = await svcWith(3, 3).listLedgerPayments({});
    expect(Array.isArray(items)).toBe(true);
    expect(items).toHaveLength(3);
    expect(items[0].vendorName).toBe('نشاط');
  });

  it('controller sets metadata headers and ?meta=1 body', async () => {
    const ctl = Object.create(
      SubscriptionsController.prototype,
    ) as unknown as MockSubscriptionsController;
    ctl.svc = svcWith(2500, 1000);
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    };
    const body = await ctl.ledgerPayments(undefined, undefined, undefined, res);
    expect(Array.isArray(body)).toBe(true);
    expect(headers['X-Total-Count']).toBe('2500');
    expect(headers['X-Ledger-Truncated']).toBe('true');
    expect(headers['X-Ledger-Next-Offset']).toBe('1000');
    const metaBody = await ctl.ledgerPayments(undefined, undefined, '1', res);
    if (Array.isArray(metaBody)) throw new Error('expected meta body');
    expect(metaBody.page.totalRows).toBe(2500);
    expect(metaBody.items).toHaveLength(1000);
  });
});
