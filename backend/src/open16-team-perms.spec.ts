// OPEN-16 (v6) P1-E — صلاحيات موظف تاجر فارغة [] في /auth/me
// (r1of3-vendor-employees على اتحاد be1aa4d3): قبول الدعوة يحفظ
// الصلاحيات في الصف، فالفراغ كان في طبقة العرض الفعّال. هذه
// الوحدة تثبّت أن effectiveTeamPermissionsWithToggles تُبقي منح
// الصف كما هو عند غياب toggles، وتفشل مغلقة عند خطأ قراءة حقيقي.
import { effectiveTeamPermissionsWithToggles } from './rbac';

const row = {
  id: 'member-1',
  vendorId: 'vendor-1',
  userId: 'user-1',
  role: 'staff',
  status: 'active',
  permissions: [
    'orders.view',
    'bookings.view',
    'products.view',
    'payments.view',
  ],
  permissionWindows: null,
  resourceScopes: {},
  emergencyDelegation: null,
  expiresAt: null,
} as never;

function fakeDs(find: () => Promise<unknown[]>) {
  return { getRepository: () => ({ find }) } as never;
}

describe('OPEN16 P1-E — effective team permissions are never silently empty', () => {
  it('no toggle rows: the granted row permissions survive verbatim', async () => {
    const out = await effectiveTeamPermissionsWithToggles(
      fakeDs(() => Promise.resolve([])),
      row,
    );
    expect(out).toEqual([
      'bookings.view',
      'orders.view',
      'payments.view',
      'products.view',
    ]);
  });

  it('toggle read failure (not a proven missing table): fail closed to []', async () => {
    const out = await effectiveTeamPermissionsWithToggles(
      fakeDs(async () => {
        await Promise.resolve();
        throw new Error('connection reset');
      }),
      row,
    );
    expect(out).toEqual([]);
  });
});
