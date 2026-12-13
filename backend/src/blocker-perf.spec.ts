// BLOCKER-PERF (2026-12-13) — GET /vendors query reduction, no
// behaviour change (staging byte-identical before/after, queries
// guest-miss 17->13, customer 31->21, admin 21->16 at limit=100):
// 1) subscription-summary context shared with enrichVendors
//    (owners/subs/plans/slugs loaded once, not twice),
// 2) requester row loaded once in listVendors and shared,
// 3) effectivePermissions capacity counts 4 queries -> 1,
// 4) liveVendorIdsFor one DISTINCT UNION instead of full-row loads.
// This spec pins (2)+(3) at unit level; (1)+(4) are pinned by the
// staging equivalence evidence in perf-evidence/.
import { DataSource } from 'typeorm';
import { effectivePermissions } from './rbac';
import { User, Employee, RoleEntity, Vendor, Courier } from './entities';

function mockDs(opts: { withQuery: boolean; counts: [number, number, number, number] }) {
  let userLoads = 0;
  let queryCalls = 0;
  const userRow = {
    id: 'u-1', status: 'active', role: 'customer',
    customRoleId: null, scopeVendorId: null,
  };
  const repos: Record<string, any> = {
    [User.name]: { findOne: async () => { userLoads += 1; return userRow; } },
    [Employee.name]: { findOne: async () => null },
    [Vendor.name]: { count: async (q: any) => (q.where.status === 'approved' ? opts.counts[0] : opts.counts[1]) },
    [Courier.name]: { count: async (q: any) => (q.where.status === 'approved' ? opts.counts[2] : opts.counts[3]) },
    [RoleEntity.name]: {
      find: async (q: any) => q.where.map((w: any) => ({ name: w.name, permissions: [] })),
      findOne: async () => null,
    },
  };
  const ds: any = { getRepository: (e: any) => repos[e.name] };
  if (opts.withQuery) {
    ds.query = async () => {
      queryCalls += 1;
      return [{ av: String(opts.counts[0]), sv: String(opts.counts[1]), ac: String(opts.counts[2]), sc: String(opts.counts[3]) }];
    };
  }
  return { ds: ds as DataSource, userRow, stats: () => ({ userLoads, queryCalls }) };
}

describe('blocker-perf: effectivePermissions query reduction', () => {
  it('combined-count path returns identical permissions to repository-count path', async () => {
    for (const counts of [[0, 0, 0, 0], [1, 0, 0, 0], [0, 0, 2, 0], [1, 1, 1, 1]] as const) {
      const a = mockDs({ withQuery: false, counts: [...counts] });
      const b = mockDs({ withQuery: true, counts: [...counts] });
      const ea = await effectivePermissions(a.ds, { id: 'u-1' } as any);
      const eb = await effectivePermissions(b.ds, { id: 'u-1' } as any);
      expect(eb).toEqual(ea);
      expect(b.stats().queryCalls).toBe(1);
    }
  });

  it('preloaded DB user row is reused, not re-queried', async () => {
    const m = mockDs({ withQuery: true, counts: [0, 0, 0, 0] });
    const eff = await effectivePermissions(m.ds, { id: 'u-1' } as any, m.userRow as any);
    expect(m.stats().userLoads).toBe(0);
    expect(eff.permissions).toContain('orders.create');
  });

  it('preloaded null user = no permissions (same as missing row)', async () => {
    const m = mockDs({ withQuery: true, counts: [1, 0, 0, 0] });
    const eff = await effectivePermissions(m.ds, { id: 'u-1' } as any, null);
    expect(eff.permissions).toEqual([]);
    expect(m.stats().userLoads).toBe(0);
  });
});
