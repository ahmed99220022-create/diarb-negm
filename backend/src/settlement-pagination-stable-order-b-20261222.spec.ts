/**
 * Settlement numbering / pagination stable order (2026-12-22).
 *
 * Defect: SettlementsService.list paginated with
 * `order: { createdAt: 'DESC' }` + take/skip only. Rows sharing one
 * createdAt (batch creation, same transaction timestamp) have an
 * UNSPECIFIED relative order in Postgres, so the tie order may differ
 * between the page-1 and page-2 queries: a row repeats on the next
 * page and another is never returned. The frontend pages through
 * GET /settlements (500/page) and concatenates, and derives the
 * displayed number STL-<id8> from the row id — so a repeated/lost row
 * shows as a duplicated/missing settlement number.
 *
 * Fix: total order { createdAt: 'DESC', id: 'DESC' } (id is the PK,
 * unique), making every page boundary deterministic.
 *
 * Synthetic proof: the fake repository below emulates SQL semantics —
 * it sorts ONLY by the keys present in the `order` option the service
 * passes, and rotates the underlying physical row order between calls
 * (one legal realisation of "tie order unspecified"). With
 * createdAt-only ordering the traversal duplicates/loses rows; with
 * the id tiebreak the pages partition the set exactly, in the same
 * order on every traversal.
 */
import { SettlementsService } from './settlements/settlements.module';

type Row = {
  id: string;
  vendorId: string;
  period: string;
  sales: number;
  refundsAmt: number;
  net: number;
  status: string;
  createdBy: null;
  paidDate: null;
  paidBy: null;
  periodStart: null;
  periodEnd: null;
  commissionAmt: null;
  fingerprint: null;
  calcVersion: null;
  createdAt: Date;
  updatedAt: Date;
};

const SAME = new Date('2026-12-20T10:00:00.000Z');
function row(id: string, createdAt: Date): Row {
  return {
    id,
    vendorId: 'vendor-1',
    period: '2026-12',
    sales: 100,
    refundsAmt: 0,
    net: 90,
    status: 'review',
    createdBy: null,
    paidDate: null,
    paidBy: null,
    periodStart: null,
    periodEnd: null,
    commissionAmt: null,
    fingerprint: null,
    calcVersion: null,
    createdAt,
    updatedAt: createdAt,
  };
}

// 1 newer + 7 sharing one timestamp + 1 older: the equal-timestamp
// block straddles page boundaries at limit=3.
const ROWS: Row[] = [
  row(
    '00000000-0000-4000-8000-0000000000n1'.replace('n', 'a'),
    new Date('2026-12-21T10:00:00.000Z'),
  ),
  ...[1, 2, 3, 4, 5, 6, 7].map((n) =>
    row(`00000000-0000-4000-8000-00000000000${n}`, SAME),
  ),
  row(
    '00000000-0000-4000-8000-0000000000b1',
    new Date('2026-12-19T10:00:00.000Z'),
  ),
];

function makeService() {
  let call = 0;
  const seenOrders: unknown[] = [];
  const settlementsRepo = {
    find: (opts: {
      order?: Record<string, 'ASC' | 'DESC'>;
      take?: number;
      skip?: number;
    }) => {
      seenOrders.push(opts.order);
      // Unspecified physical/tie order may change between queries:
      // rotate the storage order on every call.
      const rot = (call++ * 2) % ROWS.length;
      const physical = [...ROWS.slice(rot), ...ROWS.slice(0, rot)];
      const keys = Object.entries(opts.order ?? {});
      const sorted = [...physical].sort((a, b) => {
        for (const [key, dir] of keys) {
          const av = (a as unknown as Record<string, unknown>)[key];
          const bv = (b as unknown as Record<string, unknown>)[key];
          const cmp =
            av instanceof Date && bv instanceof Date
              ? av.getTime() - bv.getTime()
              : String(av).localeCompare(String(bv));
          if (cmp !== 0) return dir === 'DESC' ? -cmp : cmp;
        }
        return 0; // tie: keep (rotated) physical order, as SQL may
      });
      const skip = opts.skip ?? 0;
      const take = opts.take ?? sorted.length;
      return Promise.resolve(sorted.slice(skip, skip + take));
    },
  };
  const svc = new SettlementsService(
    settlementsRepo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, seenOrders };
}

async function traverse(svc: SettlementsService, limit: number) {
  const ids: string[] = [];
  for (let offset = 0; ; offset += limit) {
    const page = await svc.list(undefined, { limit, offset });
    ids.push(...page.map((r) => r.id));
    if (page.length < limit) break;
  }
  return ids;
}

describe('settlement pagination stable order', () => {
  it('pages over equal timestamps with no duplicate and no loss', async () => {
    const { svc } = makeService();
    const ids = await traverse(svc, 3);
    expect(ids).toHaveLength(ROWS.length);
    expect(new Set(ids).size).toBe(ROWS.length);
    expect([...ids].sort()).toEqual(ROWS.map((r) => r.id).sort());
  });

  it('is deterministic across traversals and newest-first', async () => {
    const { svc } = makeService();
    const first = await traverse(svc, 3);
    const second = await traverse(svc, 3);
    expect(second).toEqual(first);
    expect(first[0]).toContain('a1'); // newest first
    expect(first[first.length - 1]).toContain('b1'); // oldest last
    // Equal-timestamp block in id DESC order (the chosen tiebreak).
    expect(first.slice(1, 8)).toEqual(
      [7, 6, 5, 4, 3, 2, 1].map(
        (n) => `00000000-0000-4000-8000-00000000000${n}`,
      ),
    );
  });

  it('passes a total order (createdAt DESC, id DESC) to the repository', async () => {
    const { svc, seenOrders } = makeService();
    await svc.list(undefined, { limit: 3, offset: 0 });
    expect(seenOrders).toEqual([{ createdAt: 'DESC', id: 'DESC' }]);
  });
});
