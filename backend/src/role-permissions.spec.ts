// Unit tests for the role permission map <-> code-array conversion
// (fix round 15 follow-up, B15-6). Pure functions — no Nest, no DB.
import {
  normalizeRolePermissions, rolePermissionsFromMap, rolePermissionsToMap,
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
      'admin.users': { r: 1, w: 1, a: 1, d: 1, m: 1 },
      'tickets.assign': { r: 1, w: 0, a: 0, d: 0, m: 0 },
    })).toEqual(['admin.users', 'tickets.assign']);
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
      'orders.delete', 'ads.manage', 'admin.users', 'admin.roles',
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
