// Dynamic-API audit fix (2026-12-21): 0P0/3P1/9P2 from the live
// ~5,880-request scan of be1aa4d3. Pure + source-guard pins; the
// HTTP proof is the isolated re-check in the fix report.
import * as fs from 'fs';
import * as path from 'path';
import { paginationQueryError, parsePagination } from './pagination';
import { legacyOwnerOnlyRouteFor } from './action-registry/legacy-high-owner.interceptor';
import { isOwnerOnlyConfigKey } from './admin/admin.module';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('P1-1 uuid = varchar joins are cast', () => {
  const files = [
    'jobs/jobs.module.ts',
    'commerce/commerce.module.ts',
    'ops/ops.module.ts',
    'admin/admin.module.ts',
    'audit-hash-chain.ts',
    'catalog/catalog.module.ts',
    'people/people.module.ts',
  ];
  it('no uncast id = "xId" / "xId" = id join remains (uuid=uuid FKs exempt)', () => {
    // Direct form is required ONLY for relation FKs that are uuid
    // in both schemas (casts-recheck 2026-12-22: ::text both sides
    // there kills both indexes). Enumerated exactly; every other
    // uncast join (uuid=varchar) still fails this pin.
    const uuidUuidDirect = [
      'pv.id = p."vendorId"',
      'u.id = v."ownerId"',
      'v."ownerId" = u.id',
      'i."orderId" = o.id',
    ];
    for (const f of files) {
      const body = src(f);
      const bad = body
        .split('\n')
        .filter(
          (l) =>
            /(\.id = [a-z]+\."[a-zA-Z]+Id"|[a-z]+\."[a-zA-Z]+Id" = [a-z]+\.id(?![\w:]))/.test(
              l,
            ) &&
            !l.includes('::text') &&
            !uuidUuidDirect.some((d) => l.includes(d)),
        );
      expect({ file: f, bad }).toEqual({ file: f, bad: [] });
    }
  });
  it('the four reported routes carry the cast', () => {
    expect(src('jobs/jobs.module.ts')).toContain(
      'v.id::text = j."vendorId"::text',
    );
    expect(src('commerce/commerce.module.ts')).toContain(
      "leftJoin(Vendor, 'v', 'v.id::text = r.\"vendorId\"::text')",
    );
    expect(src('ops/ops.module.ts')).toContain(
      "leftJoin('users', 'u', 'u.id::text = e.\"userId\"::text')",
    );
    expect(src('ops/ops.module.ts')).toContain('a.id::text = p."adId"::text');
  });
});

describe('P1-2/P1-3 owner vetoes', () => {
  it('whatsapp disable is owner-only like enable', () => {
    expect(
      legacyOwnerOnlyRouteFor('POST', '/admin/whatsapp/disable'),
    ).toBeDefined();
    expect(
      legacyOwnerOnlyRouteFor('POST', '/admin/whatsapp/enable'),
    ).toBeDefined();
  });
  it('generic config cannot bypass the vetoes', () => {
    expect(isOwnerOnlyConfigKey('whatsapp')).toBe(true);
    expect(isOwnerOnlyConfigKey('news_visible')).toBe(true);
  });
  it('category isActive change and news_section are owner-only', () => {
    expect(src('catalog/catalog.module.ts')).toContain(
      'تفعيل أو تعطيل قسم قرار مالك المنصة بس',
    );
    expect(src('owner-options.module.ts')).toContain("key === 'news_section'");
  });
  it('whatsapp package redacts verifyToken for non-owners', () => {
    const body = src('whatsapp/whatsapp.module.ts');
    expect(body).toContain('activationPackageFor');
    expect(body).toContain("verifyToken: ''");
  });
});

describe('P2 fixes', () => {
  it('P2-4 seed never plants news active', () => {
    expect(src('seed.ts')).toContain("isActive: slug !== 'news'");
  });
  it('P2-5 badge decisions 404 on a phantom vendor', () => {
    expect(src('ops/ops.module.ts')).toContain(
      "if (!v) throw new NotFoundException('النشاط غير موجود');",
    );
  });
  it('P2-8 invalid pagination is an error, over-max still caps', () => {
    expect(paginationQueryError({ limit: '-1' })).not.toBeNull();
    expect(paginationQueryError({ limit: '0' })).not.toBeNull();
    expect(paginationQueryError({ limit: 'abc' })).not.toBeNull();
    expect(paginationQueryError({ offset: '-5' })).not.toBeNull();
    expect(paginationQueryError({ limit: '2' })).toBeNull();
    expect(paginationQueryError({})).toBeNull();
    expect(parsePagination({ limit: '100000' }).take).toBe(500);
  });
  it('P2-9 same-password re-register plants no pending credential', () => {
    const body = src('auth/auth.module.ts');
    expect(body).toContain('sameCredential');
    expect(body).toContain('pendingCarry');
  });
  it('P2-11 category alias resolves instead of ignoring', () => {
    expect(src('catalog/catalog.module.ts')).toContain(
      "@Query('category') category?: string",
    );
  });
});
