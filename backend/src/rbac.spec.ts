// F32 — effectivePermissions returns the ACTIVE custom role only.
// A suspended (or terminated) employee keeps customRoleId in the users
// row, but the value must come back null from effectivePermissions so
// the staff gates (unscopedStaffMayReadAll / employeeMayReadVendor /
// ownerDeliveries / dashboardCounters) treat him as a plain customer
// until re-activation. The DataSource is mocked; no DB needed.
import { DataSource } from 'typeorm';
import { effectivePermissions } from './rbac';
import { User, Employee, RoleEntity, Vendor, Courier } from './entities';

const CUSTOMER_BASE = [
  'orders.create', 'orders.view', 'orders.cancel',
  'bookings.view', 'deliveries.view', 'vendors.view',
  'products.view', 'categories.view', 'notifications.view',
];
const RECEPTIONIST = [
  'orders.view', 'bookings.view', 'deliveries.view', 'vendors.view',
  'products.view', 'categories.view', 'notifications.view',
];

function mockDs(opts: {
  employee: { accountStatus: string } | null;
  userStatus?: string;
  customRoleId?: string | null;
}) {
  const userRow = {
    id: 'u-mona', status: opts.userStatus ?? 'active', role: 'customer',
    customRoleId: opts.customRoleId ?? 'role-receptionist',
    scopeVendorId: null,
  };
  const repos: Record<string, any> = {
    [User.name]: { findOne: async () => userRow },
    [Employee.name]: { findOne: async () => opts.employee },
    [Vendor.name]: { count: async () => 0 },
    [Courier.name]: { count: async () => 0 },
    [RoleEntity.name]: {
      find: async () => [{ name: 'customer', permissions: CUSTOMER_BASE }],
      findOne: async (q: any) =>
        (q?.where?.id === 'role-receptionist' || q?.where?.name === 'role-receptionist')
          ? { id: 'role-receptionist', name: 'vendor_receptionist', permissions: RECEPTIONIST }
          : null,
    },
  };
  return {
    getRepository: (e: any) => repos[e.name],
  } as unknown as DataSource;
}

describe('effectivePermissions — F32 active custom role', () => {
  it('a suspended employee reports customRoleId null and falls back to the customer base', async () => {
    const ds = mockDs({ employee: { accountStatus: 'suspended' } });
    const eff = await effectivePermissions(ds, { id: 'u-mona' } as any);
    expect(eff.customRoleId).toBeNull();
    expect(eff.scopeVendorId).toBeNull();
    // Customer base restored (incl. a customer-only code the staff role lacks).
    expect(eff.permissions).toContain('orders.create');
    expect(eff.permissions).toContain('orders.view');
  });

  it('a terminated employee reports customRoleId null too', async () => {
    const ds = mockDs({ employee: { accountStatus: 'terminated' } });
    const eff = await effectivePermissions(ds, { id: 'u-mona' } as any);
    expect(eff.customRoleId).toBeNull();
  });

  it('an active employee reports his custom role and the role replaces the customer base', async () => {
    const ds = mockDs({ employee: { accountStatus: 'active' } });
    const eff = await effectivePermissions(ds, { id: 'u-mona' } as any);
    expect(eff.customRoleId).toBe('role-receptionist');
    expect(eff.permissions).toEqual(expect.arrayContaining(RECEPTIONIST));
    expect(eff.permissions).not.toContain('orders.create');
  });

  it('a user with no employee record keeps his custom role', async () => {
    const ds = mockDs({ employee: null });
    const eff = await effectivePermissions(ds, { id: 'u-mona' } as any);
    expect(eff.customRoleId).toBe('role-receptionist');
  });
});
