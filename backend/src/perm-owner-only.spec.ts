// قاعدة أحمد (2026-12-11 19:37): منح/تعديل/سحب الصلاحيات لصاحب
// النشاط بس — الموظف لا يمنح ولا يعدّل صلاحيات حد خالص مهما كانت
// صلاحياته. التاجر بس لموظفيه، الشركة بس لموظفيها، مالك المنصة بس
// لموظفي المنصة. وحدة: حرّاس rbac + إخفاء أزرار المنح في الواجهة.
import * as fs from 'fs';
import * as path from 'path';
import { ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import {
  assertActivityOwnerOnly,
  assertPlatformOwnerOnly,
  PERM_GRANT_ACTIVITY_OWNER_ONLY,
  PERM_GRANT_PLATFORM_OWNER_ONLY,
} from './rbac';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

interface FakeUserRow {
  id: string;
  role: string;
  email: string;
}

function fakeDs(
  role: string | null,
  email = 'ahmed99220022@gmail.com',
): DataSource {
  return {
    getRepository: () => ({
      findOne: (): Promise<FakeUserRow | null> =>
        Promise.resolve(role ? { id: 'u1', role, email } : null),
    }),
  } as unknown as DataSource;
}

const authed = (id: string): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role: 'customer',
});

describe('perm-owner-only — حرّاس الخادم', () => {
  it('صاحب النشاط يمر، وأي حد غيره 403 عربي (موظف بكل الصلاحيات/مالك منصة/تاجر تاني)', () => {
    const vendor = { ownerId: 'owner-1' };
    expect(() =>
      assertActivityOwnerOnly(vendor, authed('owner-1')),
    ).not.toThrow();
    for (const id of ['emp-all-perms', 'platform-owner', 'other-vendor']) {
      try {
        assertActivityOwnerOnly(vendor, authed(id));
        throw new Error('كان لازم يرفض');
      } catch (e) {
        expect(e).toBeInstanceOf(ForbiddenException);
        const err = e as ForbiddenException;
        expect(err.getStatus()).toBe(403);
        expect(err.message).toBe(PERM_GRANT_ACTIVITY_OWNER_ONLY);
        expect(err.message).toContain('صاحب النشاط بس');
      }
    }
  });

  it('مالك المنصة بس يمنح موظفي المنصة، والموظف مهما كانت صلاحياته 403 عربي', async () => {
    await expect(
      assertPlatformOwnerOnly(fakeDs('admin'), authed('u1')),
    ).resolves.toBeUndefined();
    // أدمن تاني (مش بريد المالك) ما يمنحش صلاحيات — مستوى Admin
    // مش Platform Owner (2026-12-21).
    await expect(
      assertPlatformOwnerOnly(
        fakeDs('admin', 'other-admin@example.com'),
        authed('u1'),
      ),
    ).rejects.toMatchObject({ message: PERM_GRANT_PLATFORM_OWNER_ONLY });
    for (const role of ['customer', 'vendor', 'courier', null]) {
      await expect(
        assertPlatformOwnerOnly(fakeDs(role), authed('u1')),
      ).rejects.toMatchObject({ message: PERM_GRANT_PLATFORM_OWNER_ONLY });
    }
    expect(PERM_GRANT_PLATFORM_OWNER_ONLY).toContain('مالك المنصة بس');
  });
});

describe('perm-owner-only — الواجهة لا تعرض أزرار منح للموظفين', () => {
  it('تبويبا الأدوار ومنح الصلاحيات بكوديهما الحقيقيين (والمالك دائمًا)', () => {
    expect(html).toContain("roles:'__owner__'");
    expect(html).toContain("grants:'__owner__'");
    expect(html).toContain("roles: ['admin.roles']");
    expect(html).toContain("grants: ['admin.users', 'vendors.manage']");
  });

  it('شاشة فريق التاجر وبطاقة مناديب الشركة مخفيتان عن الموظف وغير صاحب النشاط', () => {
    expect(html).toContain('الموظف لا يرى شاشة منح الصلاحيات أصلًا');
    expect(html).toContain('موظف/مندوب الشركة لا يرى أزرار منح الصلاحيات');
    expect(html).toContain('b.ownerId !== S.currentCustomerId');
  });

  it('حارس صاحب النشاط يشمل الموظف الحقيقي (عضوية خادم) لا جلسة vendorStaff بس', () => {
    const i = html.indexOf('function guardVendorOwner(label){');
    const body = html.slice(i, i + 900);
    // Phase1A.2: isVendorStaffOf = team employee OR scoped merchant
    // employee (isTeamEmployeeOf stays inside it).
    expect(body).toContain('isVendorStaffOf(VENDOR_BIZ)');
  });

  it('أفعال الشركة والدعوات محروسة بصاحب النشاط', () => {
    for (const label of [
      'دعوة مندوبين الشركة',
      'إزالة مندوبين الشركة',
      'ضبط صلاحيات المندوبين',
      'إلغاء دعوات الفريق',
    ]) {
      expect(html).toContain(`guardVendorOwner('${label}')`);
    }
  });

  it('إعادة تسمية دور وتعديل صلاحيات مستخدم بكوديهما الحقيقيين', () => {
    const i = html.indexOf('function w45RenameRole(roleId){');
    expect(html.slice(i, i + 300)).toContain(
      "guardCode('admin.roles','إدارة الأدوار والصلاحيات')",
    );
    const j = html.indexOf('function saveCustomerPerms(cuId){');
    expect(html.slice(j, j + 300)).toContain(
      "guardCode('admin.users','تعديل صلاحيات المستخدمين')",
    );
  });
});
