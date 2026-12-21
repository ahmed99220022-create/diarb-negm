// DELETE /vendors/:id owner-only closure (2026-12-21, Hassan/Claude
// review): hard-deleting a business is a destructive legacy
// execution outside /admin/*. It was reachable by a granted
// vendors.manage / '*' holder through assertOwnerOrGrantedForVendor
// and escaped the admin-route classification by path. Now:
// execution is the Platform Owner alone in the backend
// (assertDestructiveOwnerOnly first, before step-up or any effect),
// no grantable permission decorator, classified destructive /
// legacy / enabled:false, and the frontend handler is owner-only.
// Typed phrase + bound previewHash remain open (declared in the
// classification justification) — this closes grantable execution,
// it does not enable anything through the registry.
import * as fs from 'fs';
import * as path from 'path';
import { ForbiddenException } from '@nestjs/common';
import type { AuthedUser } from './common';
import { CatalogService } from './catalog/catalog.module';
import { DESTRUCTIVE_OWNER_ONLY, DEFAULT_PLATFORM_OWNER_EMAIL } from './rbac';
import { ADMIN_ROUTE_CLASSIFICATION } from './action-registry/admin-route-classification';

const TARGET = '33333333-3333-4333-8333-333333333333';

interface ActorRow {
  id: string;
  role: string;
  email: string | null;
}

function makeService(actorRow: ActorRow | null) {
  const vendorFindOne = jest.fn(() =>
    Promise.resolve({ id: TARGET, ownerId: 'vendor-owner', nameAr: 'نشاط' }),
  );
  const ds = {
    getRepository: () => ({
      findOne: () => Promise.resolve(actorRow),
    }),
    // No auth_sessions row: step-up refuses after the owner check.
    query: () => Promise.resolve([]),
    transaction: jest.fn(() => Promise.reject(new Error('must not run'))),
  };
  const svc = Object.assign(Object.create(CatalogService.prototype), {
    ds,
    vendors: { findOne: vendorFindOne },
  }) as CatalogService;
  return { svc, vendorFindOne, ds };
}

const authed = (id: string, role = 'admin'): AuthedUser =>
  ({ id, sub: id, phone: null, role, sid: 'sid-1' }) as AuthedUser;

describe('DELETE /vendors/:id — destructive owner-only execution', () => {
  it('granted delegate, another admin, vendor owner and missing row are 403 before any effect', async () => {
    const refused: Array<[ActorRow | null, AuthedUser]> = [
      // vendors.manage / '*' holder: the guard never consults grants
      [
        { id: 'emp', role: 'customer', email: 'emp@example.com' },
        authed('emp', 'customer'),
      ],
      [
        { id: 'a2', role: 'admin', email: 'other-admin@example.com' },
        authed('a2'),
      ],
      // the business's own owner cannot hard-delete it either
      [
        { id: 'vendor-owner', role: 'vendor', email: 'v@example.com' },
        authed('vendor-owner', 'vendor'),
      ],
      [
        { id: 'own', role: 'vendor', email: DEFAULT_PLATFORM_OWNER_EMAIL },
        authed('own', 'vendor'),
      ],
      [null, authed('ghost')],
    ];
    for (const [row, actor] of refused) {
      const { svc, vendorFindOne, ds } = makeService(row);
      await expect(svc.deleteVendor(TARGET, actor)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(svc.deleteVendor(TARGET, actor)).rejects.toMatchObject({
        message: DESTRUCTIVE_OWNER_ONLY,
      });
      // refused before the vendor row is even read, no transaction
      expect(vendorFindOne).not.toHaveBeenCalled();
      expect(ds.transaction).not.toHaveBeenCalled();
    }
  });

  it('the Platform Owner passes the owner check and reaches step-up', async () => {
    const { svc, vendorFindOne } = makeService({
      id: 'owner',
      role: 'admin',
      email: DEFAULT_PLATFORM_OWNER_EMAIL,
    });
    // No fresh session row in the fake DS: STEP_UP_REQUIRED proves
    // the owner check passed and step-up is next, before deletion.
    await expect(svc.deleteVendor(TARGET, authed('owner'))).rejects.toThrow(
      'STEP_UP_REQUIRED',
    );
    expect(vendorFindOne).not.toHaveBeenCalled();
  });
});

describe('DELETE /vendors/:id — classification + wiring pins', () => {
  const catalog = fs.readFileSync(
    path.join(__dirname, 'catalog/catalog.module.ts'),
    'utf-8',
  );
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );

  it('classified destructive / legacy / enabled:false, permission null', () => {
    const c = ADMIN_ROUTE_CLASSIFICATION.find(
      (x) => x.method === 'DELETE' && x.path === '/vendors/:id',
    );
    expect(c?.risk).toBe('destructive');
    expect(c?.kind).toBe('legacy');
    expect(c?.status).toBe('legacy-pending-migration');
    expect(c?.enabled).toBe(false);
    expect(c?.permission).toBeNull();
    expect(c?.justification).toContain('true owner-only in the backend');
    expect(c?.justification).toContain('does not enable it');
    // phrase + bound preview now closed and declared
    expect(c?.justification).toContain('typed phrase');
    expect(c?.justification).toContain('previewHash');
    expect(c?.justification).toContain('vendor.delete_started');
  });

  it('service: owner-only first, no grantable vendor assert in deleteVendor', () => {
    // ADV3: scope to the method body (next method boundary), not a
    // blind 1800-char window that breaks when neighbours grow.
    const i = catalog.indexOf('async deleteVendor(');
    const next = catalog.indexOf('\n  async ', i + 1);
    expect(next).toBeGreaterThan(i);
    const body = catalog.slice(i, next);
    expect(body).toContain('assertDestructiveOwnerOnly(this.ds, admin)');
    expect(body).not.toContain('assertOwnerOrGrantedForVendor');
    expect(body.indexOf('assertDestructiveOwnerOnly')).toBeLessThan(
      body.indexOf('assertStepUpFor'),
    );
  });

  it('controller: no grantable vendors.manage decorator on DELETE :id', () => {
    const call = catalog.indexOf(
      'return this.svc.deleteVendor(id, u, body ?? {});',
    );
    expect(call).toBeGreaterThan(-1);
    const i = catalog.lastIndexOf("@Delete(':id')", call);
    expect(i).toBeGreaterThan(-1);
    // ADV3: only the DELETE handler's OWN decorators (from its
    // @UseGuards to the call) — the neighbouring delete-preview
    // route legitimately carries vendors.manage for preparation
    // and must not false-positive this pin.
    const guards = catalog.lastIndexOf('@UseGuards', i);
    expect(guards).toBeGreaterThan(-1);
    const handler = catalog.slice(guards, call);
    expect(handler).toContain("@Delete(':id')");
    expect(handler).not.toContain('@RequirePermissions');
    // ...while preparation stays explicitly grantable, by contrast.
    const preview = catalog.indexOf("@Get(':id/delete-preview')");
    expect(preview).toBeGreaterThan(-1);
    expect(
      catalog.slice(catalog.lastIndexOf('@UseGuards', preview), preview),
    ).toContain("@RequirePermissions('vendors.manage')");
  });

  it('frontend: both delete-vendor handlers are owner-only, not grantable', () => {
    expect(html).not.toContain("guardCode('vendors.manage','مسح الأنشطة')");
    const hits = html.split("guardOwnerOnly('مسح الأنشطة')").length - 1;
    // ADV3: at least the two known handlers; an exact count broke
    // on any legitimate third owner-only entry point.
    expect(hits).toBeGreaterThanOrEqual(2);
  });
});
