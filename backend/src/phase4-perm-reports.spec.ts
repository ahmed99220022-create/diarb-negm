// Phase4 permissions/isolation + reports — regression pins.
// Defect (live-probed 2026-12-14 on candidate 872c6a3): the scope
// guard trusted a caller-supplied ?vendorId= over the :id row's
// vendor, so a merchant-scoped employee approved ANOTHER vendor's
// refund via POST /refunds/:id/approve?vendorId=<his scope> (201).
// Also: POST /settlements {vendorId: <scope>} and GET /settlements
// were blanket-denied for scoped holders although the service
// scope-checks/filters both — own-scope settlements were unreachable.
import { PermissionsGuard } from './rbac';

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const REFUND_OTHER = '33333333-3333-4333-8333-333333333333';
const REFUND_MINE = '44444444-4444-4444-8444-444444444444';
const ORDER_OTHER = '55555555-5555-4555-8555-555555555555';
const ROLE_PERMS = [
  'orders.view', 'payments.view', 'refunds.view', 'refunds.execute',
  'subscriptions.manage', 'admin.reports',
];

function mockDs() {
  const userRow = {
    id: 'u-staff', status: 'active', role: 'customer',
    customRoleId: 'role-1', scopeVendorId: SCOPE,
  };
  const vendors: Record<string, any> = {
    [SCOPE]: { id: SCOPE, ownerId: 'u-merchant' },
    [OTHER]: { id: OTHER, ownerId: 'u-other' },
  };
  const repos: Record<string, any> = {
    User: { findOne: async () => userRow },
    Employee: { findOne: async () => null },
    Vendor: {
      count: async () => 0,
      findOne: async (q: any) => vendors[q?.where?.id] ?? null,
      find: async () => [],
    },
    Courier: { count: async () => 0, findOne: async () => null },
    RoleEntity: {
      find: async () => [],
      findOne: async (q: any) => (q?.where?.id === 'role-1'
        ? { id: 'role-1', name: 'scoped_role', permissions: ROLE_PERMS }
        : null),
    },
    VendorTeamMember: { findOne: async () => null, find: async () => [] },
    Order: {
      findOne: async (q: any) => (q?.where?.id === ORDER_OTHER
        ? { id: ORDER_OTHER, vendorId: OTHER, userId: 'u-cust' } : null),
    },
    RefundRequest: {
      findOne: async (q: any) => {
        if (q?.where?.id === REFUND_OTHER) return { id: REFUND_OTHER, vendorId: OTHER, userId: 'u-cust' };
        if (q?.where?.id === REFUND_MINE) return { id: REFUND_MINE, vendorId: SCOPE, userId: 'u-cust' };
        return null;
      },
    },
  };
  return {
    getRepository: (e: any) => repos[e.name]
      ?? { findOne: async () => null, find: async () => [], count: async () => 0 },
  } as any;
}

async function runGuard(required: string[], req: any) {
  const reflector = { getAllAndOverride: () => required } as any;
  const ctx = {
    getHandler: () => ({}), getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({ user: { id: 'u-staff', role: 'customer' }, params: {}, query: {}, ...req }),
    }),
  } as any;
  return new PermissionsGuard(reflector, mockDs()).canActivate(ctx);
}

describe('Phase4 — scope guard target precedence (spoof-proof)', () => {
  it('refund approve of other vendor: plain, ?vendorId=scope and body spoof all 403', async () => {
    await expect(runGuard(['refunds.execute'], { method: 'POST', params: { id: REFUND_OTHER } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['refunds.execute'], {
      method: 'POST', params: { id: REFUND_OTHER }, query: { vendorId: SCOPE },
    })).rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['refunds.execute'], {
      method: 'POST', params: { id: REFUND_OTHER }, body: { vendorId: SCOPE },
    })).rejects.toMatchObject({ status: 403 });
  });

  it('refund of the scoped vendor passes, spoofed query cannot widen it', async () => {
    await expect(runGuard(['refunds.execute'], { method: 'POST', params: { id: REFUND_MINE } }))
      .resolves.toBe(true);
    await expect(runGuard(['refunds.view'], {
      method: 'GET', params: { id: REFUND_OTHER }, query: { vendorId: SCOPE },
    })).rejects.toMatchObject({ status: 403 });
  });

  it('order of other vendor with ?vendorId=scope still 403', async () => {
    await expect(runGuard(['orders.view'], {
      method: 'GET', params: { id: ORDER_OTHER }, query: { vendorId: SCOPE },
    })).rejects.toMatchObject({ status: 403 });
  });

  it('query/body still name the target when no :id row resolves one', async () => {
    await expect(runGuard(['payments.view'], { method: 'GET', query: { vendorId: SCOPE } }))
      .resolves.toBe(true);
    await expect(runGuard(['payments.view'], { method: 'GET', query: { vendorId: OTHER } }))
      .rejects.toMatchObject({ status: 403 });
    // POST /settlements {vendorId} — own scope passes, other 403.
    await expect(runGuard(['subscriptions.manage'], {
      method: 'POST', path: '/settlements', body: { vendorId: SCOPE },
    })).resolves.toBe(true);
    await expect(runGuard(['subscriptions.manage'], {
      method: 'POST', path: '/settlements', body: { vendorId: OTHER },
    })).rejects.toMatchObject({ status: 403 });
  });

  it('GET /settlements list passes (service filters); other strict lists stay denied', async () => {
    await expect(runGuard(['subscriptions.manage'], { method: 'GET', path: '/settlements' }))
      .resolves.toBe(true);
    await expect(runGuard(['subscriptions.manage'], {
      method: 'GET', path: '/subscriptions/admin/subscribers',
    })).rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['subscriptions.manage'], { method: 'GET' }))
      .rejects.toMatchObject({ status: 403 });
  });
});
