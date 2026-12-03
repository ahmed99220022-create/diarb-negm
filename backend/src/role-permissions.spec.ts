// Unit tests for the role permission map <-> code-array conversion
// (fix round 15 follow-up, B15-6). Pure functions — no Nest, no DB.
import {
  normalizeRolePermissions, rolePermissionsFromMap, rolePermissionsToMap,
  isGrantablePermission,
} from './role-permissions';

describe('role permissions — map to code array', () => {
  it('r/w/a/d/m ticks expand to the documented codes', () => {
    expect(rolePermissionsFromMap({
      orders: { r: 1, w: 1, a: 0, d: 0, m: 0 },
      bookings: { r: 0, w: 0, a: 1, d: 1, m: 0 },
      ads: { r: 0, w: 0, a: 0, d: 0, m: 1 },
    })).toEqual([
      'ads.manage', 'bookings.approve', 'bookings.delete',
      'orders.create', 'orders.update', 'orders.view',
    ]);
  });
  it('a full code (no action suffix) maps its r tick to itself', () => {
    expect(rolePermissionsFromMap({
      'admin.reports': { r: 1, w: 1, a: 1, d: 1, m: 1 },
      'tickets.assign': { r: 1, w: 0, a: 0, d: 0, m: 0 },
    })).toEqual(['admin.reports', 'tickets.assign']);
  });
  it('an empty map / null is an empty permission set', () => {
    expect(rolePermissionsFromMap({})).toEqual([]);
    expect(rolePermissionsFromMap(null)).toEqual([]);
    expect(rolePermissionsFromMap(undefined)).toEqual([]);
  });
  it('an array passes through sorted + de-duplicated', () => {
    expect(normalizeRolePermissions(['orders.view', 'orders.view', 'bookings.view']))
      .toEqual(['bookings.view', 'orders.view']);
  });
  it('a blank code is an error, never a silent drop', () => {
    expect(() => normalizeRolePermissions(['orders.view', '  '])).toThrow();
    expect(() => normalizeRolePermissions(42)).toThrow();
  });
});

describe('role permissions — code array to map (round-trip)', () => {
  it('every code the codebase uses round-trips', () => {
    const codes = [
      'orders.view', 'orders.create', 'orders.update', 'orders.approve',
      'orders.delete', 'ads.manage', 'admin.reports',
      'tickets.assign', 'vendors.approve', 'refunds.view', 'wallet.view',
    ];
    const back = rolePermissionsFromMap(rolePermissionsToMap(codes));
    expect(back).toEqual([...codes].sort());
  });
  it('the staff role sets survive the round-trip', () => {
    const content = [
      'orders.view', 'bookings.view', 'products.view', 'vendors.view',
      'categories.view', 'ads.view', 'ads.manage', 'badges.view',
      'tickets.view', 'notifications.view', 'myorders.view',
      'deliveries.view', 'addresses.manage', 'hall-pricing.view', 'viewing.view',
    ];
    expect(rolePermissionsFromMap(rolePermissionsToMap(content)))
      .toEqual([...content].sort());
  });
});

describe('role permissions — R35 whitelist (D-65)', () => {
  it('owner-only admin.* codes and the * wildcard are not grantable', () => {
    for (const bad of [
      '*', 'admin.users', 'admin.config', 'admin.roles', 'admin.audit',
      'admin.delivery_fees', 'admin.view', 'vendors.frobnicate',
      'foo.view', 'orders.execute', 'payments.frobnicate',
    ]) {
      expect(isGrantablePermission(bad)).toBe(false);
      expect(() => normalizeRolePermissions([bad])).toThrow(/not grantable/);
    }
  });
  it('the editor map path rejects admin.* too', () => {
    expect(() => rolePermissionsFromMap({ 'admin.users': { r: 1 } }))
      .toThrow(/not grantable/);
    expect(() => rolePermissionsFromMap({ 'admin.config': { r: 1 } }))
      .toThrow(/not grantable/);
  });
  it('every seeded staff-role code and every guard code is grantable', () => {
    const codes = [
      'orders.view', 'bookings.view', 'products.view', 'vendors.view',
      'categories.view', 'ads.view', 'ads.manage', 'badges.view',
      'tickets.view', 'tickets.manage', 'tickets.assign', 'tasks.manage',
      'ops.view', 'notifications.view', 'myorders.view', 'deliveries.view',
      'addresses.manage', 'hall-pricing.view', 'viewing.view',
      'subscriptions.view', 'refunds.view', 'admin.reports', 'wallet.view',
      'orders.cancel', 'bookings.cancel', 'deliveries.accept',
      'deliveries.assign', 'deliveries.update_status', 'jobs.apply',
      'orders.confirm_payment', 'bookings.confirm_payment',
      'refunds.cash_proof', 'refunds.execute', 'vendors.update_own',
      'vendors.approve', 'couriers.approve', 'subscriptions.manage',
      'orders.delete', 'bookings.delete', 'tickets.delete',
      'categories.manage', 'employees.manage', 'departments.manage',
      'service_requests.manage', 'vendor_team.manage', 'resources.create',
    ];
    for (const c of codes) expect(isGrantablePermission(c)).toBe(true);
    expect(normalizeRolePermissions(codes)).toEqual([...new Set(codes)].sort());
  });
  it('the editor legacy local domains stay storable (inert, as today)', () => {
    expect(rolePermissionsFromMap({
      merchants: { r: 1, w: 1, a: 0, d: 0 },
      cats: { r: 1, w: 0, a: 0, d: 0 },
      subs: { r: 1, w: 0, a: 0, d: 0 },
      payments: { r: 1, w: 0, a: 0, d: 0 },
      marketing: { r: 0, w: 0, a: 0, d: 0 },
    })).toEqual([
      'cats.view', 'merchants.create', 'merchants.update', 'merchants.view',
      'payments.view', 'subs.view',
    ]);
  });
});
