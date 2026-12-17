// مدة منح الصلاحيات (أولوية أحمد 2026-12-15) — فرض فعلي لا دوال
// نقية بس: الدور المخصص المنتهي يقف في effectivePermissions،
// وإيقاف الحساب لمدة يفك نفسه، وصف فريق النشاط المنتهي ما يفتحش
// حارس الصلاحيات. DataSource وهمي — بلا قاعدة بيانات.
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import { effectivePermissions, PermissionsGuard } from './rbac';
import {
  User,
  Employee,
  RoleEntity,
  Vendor,
  Courier,
  VendorTeamMember,
  Order,
} from './entities';

const PAST = new Date(Date.now() - 60_000);
const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';

type Row = Record<string, unknown>;

interface Repo {
  findOne?: (q?: {
    where?: { id?: string; name?: string };
  }) => Promise<Row | null>;
  find?: () => Promise<Row[]>;
  count?: () => Promise<number>;
}

function mockDs(userRow: Row, teamRow?: Row | null): DataSource {
  const repos: Record<string, Repo> = {
    [User.name]: { findOne: () => Promise.resolve(userRow) },
    [Employee.name]: { findOne: () => Promise.resolve(null) },
    [Vendor.name]: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve({ id: VENDOR_ID, ownerId: 'owner-1' }),
    },
    [Courier.name]: { count: () => Promise.resolve(0) },
    [RoleEntity.name]: {
      find: () => Promise.resolve([]),
      findOne: (q) =>
        Promise.resolve(
          q?.where?.id === 'role-x' || q?.where?.name === 'role-x'
            ? {
                id: 'role-x',
                name: 'accountant',
                permissions: ['admin.reports', 'orders.view'],
              }
            : null,
        ),
    },
    [Order.name]: {
      findOne: () => Promise.resolve({ vendorId: VENDOR_ID }),
    },
    [VendorTeamMember.name]: {
      findOne: () => Promise.resolve(teamRow ?? null),
      find: () => Promise.resolve([]),
    },
  };
  return {
    getRepository: (e: { name: string }): Repo | undefined => repos[e.name],
  } as unknown as DataSource;
}

const authed = (id: string): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role: 'customer',
});

const staffUser = (extra: Record<string, unknown> = {}) => ({
  id: 'u-staff',
  status: 'active',
  role: 'customer',
  customRoleId: 'role-x',
  scopeVendorId: null,
  ...extra,
});

describe('effectivePermissions — مدة منح الدور المخصص', () => {
  it('دور مدته خلصت: الصلاحيات الممنوحة تقف ويرجع عميلًا عاديًا', async () => {
    const eff = await effectivePermissions(
      mockDs(staffUser({ customRoleExpiresAt: PAST })),
      authed('u-staff'),
    );
    expect(eff.customRoleId).toBeNull();
    expect(eff.customRolePermissions).toEqual([]);
    expect(eff.permissions).not.toContain('admin.reports');
    expect(eff.permissions).toContain('orders.create'); // قاعدة العميل رجعت
  });
  it('دور لسه في مدته أو دائم: شغال زي ما كان', async () => {
    for (const customRoleExpiresAt of [FUTURE, null, undefined]) {
      const eff = await effectivePermissions(
        mockDs(staffUser({ customRoleExpiresAt })),
        authed('u-staff'),
      );
      expect(eff.customRoleId).toBe('role-x');
      expect(eff.permissions).toContain('admin.reports');
    }
  });
  it('نطاق نشاط مع دور منتهي: النطاق يقف مع الدور', async () => {
    const eff = await effectivePermissions(
      mockDs(
        staffUser({ customRoleExpiresAt: PAST, scopeVendorId: VENDOR_ID }),
      ),
      authed('u-staff'),
    );
    expect(eff.scopeVendorId).toBeNull();
  });
});

describe('effectivePermissions — إيقاف حساب لمدة', () => {
  it('إيقاف مدته خلصت: الحساب نشط وصلاحياته رجعت', async () => {
    const eff = await effectivePermissions(
      mockDs({
        id: 'u1',
        status: 'suspended',
        statusExpiresAt: PAST,
        role: 'customer',
        customRoleId: null,
        scopeVendorId: null,
      }),
      authed('u1'),
    );
    expect(eff.permissions).toContain('orders.create');
  });
  it('إيقاف لسه في مدته أو دائم: صفر صلاحيات', async () => {
    for (const statusExpiresAt of [FUTURE, null]) {
      const eff = await effectivePermissions(
        mockDs({
          id: 'u1',
          status: 'suspended',
          statusExpiresAt,
          role: 'customer',
          customRoleId: null,
          scopeVendorId: null,
        }),
        authed('u1'),
      );
      expect(eff.permissions).toEqual([]);
    }
  });
  it('حظر بتاريخ عدى: يفضل محظورًا (الحظر ما بينتهيش من نفسه)', async () => {
    const eff = await effectivePermissions(
      mockDs({
        id: 'u1',
        status: 'banned',
        statusExpiresAt: PAST,
        role: 'customer',
        customRoleId: null,
        scopeVendorId: null,
      }),
      authed('u1'),
    );
    expect(eff.permissions).toEqual([]);
  });
});

describe('PermissionsGuard — صف فريق نشاط منتهي المدة', () => {
  const ctxFor = (): never =>
    ({
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({
          user: { id: 'u-team' },
          params: { id: ORDER_ID },
          query: {},
          body: {},
          path: `/orders/${ORDER_ID}/confirm`,
          method: 'POST',
        }),
      }),
    }) as never;
  const guardWith = (teamRow: Record<string, unknown> | null) =>
    new PermissionsGuard(
      { getAllAndOverride: () => ['orders.confirm_payment'] } as never,
      mockDs(
        {
          id: 'u-team',
          status: 'active',
          role: 'customer',
          customRoleId: null,
          scopeVendorId: null,
        },
        teamRow,
      ),
    );
  const teamRow = (extra: Record<string, unknown> = {}) => ({
    userId: 'u-team',
    vendorId: VENDOR_ID,
    status: 'active',
    permissions: ['orders.confirm_payment'],
    ...extra,
  });

  it('صف نشط في مدته يفتح الحارس، والمنتهي يترفض عربي', async () => {
    await expect(
      guardWith(teamRow({ expiresAt: FUTURE })).canActivate(ctxFor()),
    ).resolves.toBe(true);
    await expect(
      guardWith(teamRow({ expiresAt: null })).canActivate(ctxFor()),
    ).resolves.toBe(true);
    await expect(
      guardWith(teamRow({ expiresAt: PAST })).canActivate(ctxFor()),
    ).rejects.toThrow(/ماعندكش صلاحية/);
  });
});
