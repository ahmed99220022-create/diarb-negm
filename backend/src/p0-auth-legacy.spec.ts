// P0 (Hassan, 2026-12-21) — authorization + legacy destructive routes,
// WITHOUT enabling any destructive action through the registry:
// execution of the three mounted legacy destructive handlers is the
// Platform Owner alone in the backend (DB admin + owner email). A
// granted permission or '*' prepares/previews only, never executes.
import * as fs from 'fs';
import * as path from 'path';
import { ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import {
  assertDestructiveOwnerOnly,
  DESTRUCTIVE_OWNER_ONLY,
  DEFAULT_PLATFORM_OWNER_EMAIL,
} from './rbac';
import { ADMIN_ROUTE_CLASSIFICATION } from './action-registry/admin-route-classification';

interface FakeUserRow {
  id: string;
  role: string;
  email: string | null;
}

function fakeDs(row: FakeUserRow | null): DataSource {
  return {
    getRepository: () => ({
      findOne: (): Promise<FakeUserRow | null> => Promise.resolve(row),
    }),
  } as unknown as DataSource;
}

const authed = (id: string): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role: 'admin',
});

const read = (rel: string): string =>
  fs.readFileSync(path.join(__dirname, rel), 'utf-8');

describe('P0 auth/legacy — destructive owner-only guard', () => {
  it('the Platform Owner (DB admin + owner email) passes', async () => {
    await expect(
      assertDestructiveOwnerOnly(
        fakeDs({
          id: 'owner',
          role: 'admin',
          email: DEFAULT_PLATFORM_OWNER_EMAIL,
        }),
        authed('owner'),
      ),
    ).resolves.toBeUndefined();
    // email match is case/space-insensitive, like the registry actor
    await expect(
      assertDestructiveOwnerOnly(
        fakeDs({
          id: 'owner',
          role: 'admin',
          email: ` ${DEFAULT_PLATFORM_OWNER_EMAIL.toUpperCase()} `,
        }),
        authed('owner'),
      ),
    ).resolves.toBeUndefined();
  });

  it('another admin, a granted employee, a missing row and no id are all 403', async () => {
    const refused: Array<FakeUserRow | null> = [
      { id: 'a2', role: 'admin', email: 'other-admin@example.com' },
      // granted admin.reset/admin.storage/admin.users or '*' holder:
      // the guard never consults permissions, so role alone decides
      { id: 'emp', role: 'customer', email: 'emp@example.com' },
      { id: 'own', role: 'vendor', email: DEFAULT_PLATFORM_OWNER_EMAIL },
      { id: 'own', role: 'admin', email: null },
      null,
    ];
    for (const row of refused) {
      await expect(
        assertDestructiveOwnerOnly(fakeDs(row), authed(row?.id ?? 'ghost')),
      ).rejects.toMatchObject({ message: DESTRUCTIVE_OWNER_ONLY });
      await expect(
        assertDestructiveOwnerOnly(fakeDs(row), authed(row?.id ?? 'ghost')),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(
      assertDestructiveOwnerOnly(
        fakeDs({
          id: 'owner',
          role: 'admin',
          email: DEFAULT_PLATFORM_OWNER_EMAIL,
        }),
        { ...authed('owner'), id: '' },
      ),
    ).rejects.toMatchObject({ message: DESTRUCTIVE_OWNER_ONLY });
  });
});

describe('P0 auth/legacy — handlers enforce it before any effect', () => {
  const admin = read('admin/admin.module.ts');
  const reset = read('reset/reset.module.ts');

  it('deleteUser: owner-only first, no grantable assertOwner', () => {
    const i = admin.indexOf('async deleteUser(\n    id: string,');
    const body = admin.slice(i, i + 900);
    expect(body).toContain('assertDestructiveOwnerOnly(this.ds, admin)');
    expect(body).not.toContain("assertOwner(admin, 'admin.users')");
    expect(body.indexOf('assertDestructiveOwnerOnly')).toBeLessThan(
      body.indexOf('assertStepUpFor'),
    );
  });

  it('reset: owner-only before validation and before idempotent replay', () => {
    const i = reset.indexOf('async reset(');
    const body = reset.slice(i, i + 1600);
    expect(body).toContain('assertDestructiveOwnerOnly(this.ds, admin)');
    expect(body).not.toContain("assertOwner(admin, 'admin.reset')");
    expect(body.indexOf('assertDestructiveOwnerOnly')).toBeLessThan(
      body.indexOf('resetResults.get(requestId)'),
    );
  });

  it('storage: owner-only, step-up, fail-closed pre-audit, then delete', () => {
    const i = reset.indexOf('async deleteStorageObject(');
    const body = reset.slice(i, i + 3200);
    expect(body).not.toContain("assertOwner(admin, 'admin.storage')");
    const order = [
      'assertDestructiveOwnerOnly(this.ds, admin)',
      'assertStepUpFor(this.ds, admin.id',
      "'admin.storage_delete_started'",
      'this.uploads.removeObject(clean)',
      "'admin.storage_deleted'",
    ].map((s) => body.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('reset preview stays explicit-grant preparation (not execution)', () => {
    const i = reset.indexOf('async preview(');
    expect(i).toBeGreaterThan(-1);
    // Whitespace-insensitive: prettier splits the assigned call
    // across lines; the contract is the call + permission.
    expect(reset.slice(i, i + 700)).toMatch(
      /assertExplicitPrepare\(\s*this\.ds,\s*admin,\s*'admin\.reset',?\s*\)/,
    );
  });
});

describe('P0 auth/legacy — inventory stays truthful, nothing enabled', () => {
  it('the three destructive legacy routes remain enabled:false', () => {
    const byKey = new Map(
      ADMIN_ROUTE_CLASSIFICATION.map((c) => [`${c.method} ${c.path}`, c]),
    );
    for (const key of [
      'POST /admin/reset',
      'DELETE /admin/storage/*path',
      'DELETE /admin/users/:id',
    ]) {
      const c = byKey.get(key);
      expect(c?.risk).toBe('destructive');
      expect(c?.kind).toBe('legacy');
      expect(c?.status).toBe('legacy-pending-migration');
      expect(c?.enabled).toBe(false);
      expect(c?.justification).toContain('owner-only in the backend');
      expect(c?.justification).toContain('does not enable it');
    }
  });
});
