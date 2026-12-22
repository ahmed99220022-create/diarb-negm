// Legacy destructive phrase + bound preview (2026-12-21): the three
// mounted legacy routes (reset / user delete / storage delete) now
// require the typed phrase and a fingerprint-bound previewHash that
// is recomputed from live state at execute — drift is 409, a wrong
// or missing phrase is 400, and neither reaches any effect. The
// routes stay legacy / enabled:false in the registry.
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { AuthedUser } from './common';
import {
  LEGACY_PREVIEW_TTL_MS,
  assertLegacyPreviewHash,
  assertLegacyPreviewToken,
  assertLegacyTypedPhrase,
  issueLegacyPreviewToken,
  legacyPreviewHash,
} from './legacy-destructive-confirm';
import { DEFAULT_PLATFORM_OWNER_EMAIL } from './rbac';
import { ResetService } from './reset/reset.module';
import { ADMIN_ROUTE_CLASSIFICATION } from './action-registry/admin-route-classification';

const read = (rel: string): string =>
  fs.readFileSync(path.join(__dirname, rel), 'utf-8');

const owner: AuthedUser = {
  id: 'owner-1',
  sub: 'owner-1',
  phone: null,
  role: 'admin',
  sid: 'sid-1',
};

interface ResetInternals {
  ds: unknown;
  uploads: unknown;
  audit: unknown;
  computeResetPlan: unknown;
  previewStorageObject: ResetService['previewStorageObject'];
  deleteStorageObject: ResetService['deleteStorageObject'];
  reset: ResetService['reset'];
}

/** Owner row for assertDestructiveOwnerOnly + fresh session row for
 *  assertStepUpFor, nothing else. */
function fakeDs() {
  return {
    getRepository: () => ({
      findOne: () =>
        Promise.resolve({
          id: 'owner-1',
          role: 'admin',
          email: DEFAULT_PLATFORM_OWNER_EMAIL,
        }),
    }),
    query: () =>
      Promise.resolve([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: null,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: 'admin',
        },
      ]),
  };
}

describe('legacy destructive confirm — helper', () => {
  it('accepts the Arabic and English phrases, trimmed', () => {
    expect(() => assertLegacyTypedPhrase('احذف')).not.toThrow();
    expect(() => assertLegacyTypedPhrase(' DELETE ')).not.toThrow();
  });

  it('missing, wrong or non-string phrase is a 400 CONFIRM_PHRASE_REQUIRED', () => {
    for (const bad of [undefined, null, '', 'حذف', 'delete', 42, {}]) {
      try {
        assertLegacyTypedPhrase(bad);
        throw new Error('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(BadRequestException);
        expect((e as BadRequestException).getResponse()).toMatchObject({
          code: 'CONFIRM_PHRASE_REQUIRED',
        });
      }
    }
  });

  it('matching previewHash passes; missing/drifted is 409 PREVIEW_STALE', () => {
    const hash = legacyPreviewHash(
      'legacy.admin.user_delete',
      { userId: 'u1' },
      { counts: { orders: 2 } },
    );
    expect(() =>
      assertLegacyPreviewHash(
        'legacy.admin.user_delete',
        { userId: 'u1' },
        { counts: { orders: 2 } },
        hash,
      ),
    ).not.toThrow();
    for (const [state, given] of [
      [{ counts: { orders: 3 } }, hash], // drifted state
      [{ counts: { orders: 2 } }, undefined], // missing
      [{ counts: { orders: 2 } }, 'deadbeef'], // forged
    ] as const) {
      try {
        assertLegacyPreviewHash(
          'legacy.admin.user_delete',
          { userId: 'u1' },
          state,
          given,
        );
        throw new Error('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictException);
        expect((e as ConflictException).getResponse()).toMatchObject({
          code: 'PREVIEW_STALE',
        });
      }
    }
    // a hash minted for another target never validates here
    const other = legacyPreviewHash(
      'legacy.admin.user_delete',
      { userId: 'u2' },
      { counts: { orders: 2 } },
    );
    expect(() =>
      assertLegacyPreviewHash(
        'legacy.admin.user_delete',
        { userId: 'u1' },
        { counts: { orders: 2 } },
        other,
      ),
    ).toThrow(ConflictException);
  });
});

describe('legacy destructive confirm — storage service (negative)', () => {
  function makeSvc(exists: boolean) {
    const svc = Object.create(ResetService.prototype) as ResetInternals;
    svc.ds = fakeDs();
    const removed: string[] = [];
    const audits: string[] = [];
    svc.uploads = {
      listObjectsDetailed: () =>
        Promise.resolve(
          exists
            ? [
                {
                  bucket: 'photos',
                  path: 'receipt/u1/a.jpg',
                  sizeBytes: 123,
                  etag: 'etag-1',
                  mimetype: 'image/jpeg',
                  lastModified: '2026-12-21T00:00:00Z',
                },
              ]
            : [],
        ),
      removeObject: (p: string) => {
        removed.push(p);
        return Promise.resolve({ deleted: true, path: p });
      },
    };
    svc.audit = (_a: unknown, action: string) => {
      audits.push(action);
      return Promise.resolve();
    };
    // preview path uses assertOwnerOrGranted against the same fake
    return { svc, removed, audits };
  }

  it('wrong phrase: 400, nothing removed, no audit', async () => {
    const { svc, removed, audits } = makeSvc(true);
    await expect(
      svc.deleteStorageObject('receipt/u1/a.jpg', owner, {
        confirmText: 'حذف',
        previewHash: 'x',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(removed).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('drifted preview (object vanished after preview): 409, nothing removed', async () => {
    const previewSvc = makeSvc(true).svc;
    const pv = await previewSvc.previewStorageObject('receipt/u1/a.jpg', owner);
    expect(pv.exists).toBe(true);
    const { svc, removed, audits } = makeSvc(false);
    await expect(
      svc.deleteStorageObject('receipt/u1/a.jpg', owner, {
        confirmText: 'احذف',
        previewHash: pv.previewHash,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(removed).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('matching phrase + preview: pre-audit, delete, audit', async () => {
    const { svc, removed, audits } = makeSvc(true);
    const pv = await svc.previewStorageObject('receipt/u1/a.jpg', owner);
    const res = await svc.deleteStorageObject('receipt/u1/a.jpg', owner, {
      confirmText: 'احذف',
      previewHash: pv.previewHash,
    });
    expect(res).toEqual({ deleted: true, path: 'receipt/u1/a.jpg' });
    expect(removed).toEqual(['receipt/u1/a.jpg']);
    expect(audits).toEqual([
      'admin.storage_delete_started',
      'admin.storage_deleted',
    ]);
  });
});

describe('legacy destructive confirm — reset phrase before replay', () => {
  it('wrong phrase rejects 400 before any plan/replay work', async () => {
    const svc = Object.create(ResetService.prototype) as ResetInternals;
    svc.ds = fakeDs();
    let planned = false;
    svc.computeResetPlan = () => {
      planned = true;
      return Promise.reject(new Error('must not plan'));
    };
    await expect(
      svc.reset(owner, {
        mode: 'demo',
        password: 'whatever',
        requestId: 'req-1',
        confirmText: 'غلط',
        previewHash: 'x',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(planned).toBe(false);
  });
});

describe('legacy destructive confirm — wiring order pins', () => {
  const admin = read('admin/admin.module.ts');
  const reset = read('reset/reset.module.ts');

  it('deleteUser: owner → step-up → phrase → protections → hash → cascade', () => {
    const i = admin.indexOf('async deleteUser(\n    id: string,');
    const body = admin.slice(i, i + 7000);
    const order = [
      'assertDestructiveOwnerOnly(this.ds, admin)',
      'assertStepUpFor(this.ds, admin.id',
      'assertLegacyTypedPhrase(confirm?.confirmText)',
      'isProtectedUser(u, admin.id)',
      'assertLegacyPreviewToken(',
      'inflightUserDeletes.set(id',
    ].map((s) => body.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('reset: phrase before replay lookup; hash after password, before started audit', () => {
    const i = reset.indexOf('async reset(');
    const body = reset.slice(i, i + 12000);
    const order = [
      'assertDestructiveOwnerOnly(this.ds, admin)',
      'assertLegacyTypedPhrase(dto.confirmText)',
      'resetResults.get(requestId)',
      'verifyResetPassword(admin, dto.password',
      'assertLegacyPreviewToken(',
      "'admin.reset_started'",
    ].map((s) => body.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('storage: owner → step-up → phrase → hash → pre-audit → delete', () => {
    const i = reset.indexOf('async deleteStorageObject(');
    const body = reset.slice(i, i + 3200);
    const order = [
      'assertDestructiveOwnerOnly(this.ds, admin)',
      'assertStepUpFor(this.ds, admin.id',
      'assertLegacyTypedPhrase(confirm?.confirmText)',
      'assertLegacyPreviewToken(',
      "'admin.storage_delete_started'",
      'this.uploads.removeObject(clean)',
    ].map((s) => body.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('previews are grantable preparation and return hash + phrases', () => {
    for (const [src, fn, perm] of [
      [
        reset,
        'async preview(',
        /assertExplicitPrepare\(\s*this\.ds,\s*admin,\s*'admin\.reset',?\s*\)/,
      ],
      [
        reset,
        'async previewStorageObject(',
        /assertExplicitPrepare\(\s*this\.ds,\s*admin,\s*'admin\.storage',?\s*\)/,
      ],
      [
        admin,
        'async deleteUserPreview(',
        /assertExplicitPrepare\(\s*this\.ds,\s*admin,\s*'admin\.users',?\s*\)/,
      ],
    ] as const) {
      const i = src.indexOf(fn);
      expect(i).toBeGreaterThan(-1);
      const body = src.slice(i, i + 1800);
      expect(body).toMatch(perm);
      expect(body).toContain('previewHash');
      expect(body).toContain('confirmPhrases');
    }
  });

  it('user-delete token: actor-bound and expiring; tamper/drift/other-actor 409', () => {
    const t0 = 1_700_000_000_000;
    const state = { counts: { orders: 2, refunds: 0 }, walletBalance: 0 };
    const tok = issueLegacyPreviewToken(
      'legacy.admin.user_delete',
      { userId: 'u1' },
      state,
      'owner-1',
      t0,
    );
    const ok = (actor: string, given: unknown, now: number, st = state) =>
      assertLegacyPreviewToken(
        'legacy.admin.user_delete',
        { userId: 'u1' },
        st,
        actor,
        given,
        now,
      );
    expect(() => ok('owner-1', tok, t0 + 60_000)).not.toThrow();
    for (const run of [
      () => ok('delegate-2', tok, t0 + 60_000), // other actor
      () => ok('owner-1', tok, t0 + LEGACY_PREVIEW_TTL_MS + 1), // expired
      () => ok('owner-1', tok.replace(/^\d+/, String(t0 + 999_999)), t0), // tampered ts
      () => ok('owner-1', tok, t0, { ...state, walletBalance: 500 }), // drift
      () => ok('owner-1', 'deadbeef', t0), // old bare-hash format
      () => ok('owner-1', undefined, t0),
    ]) {
      expect(run).toThrow(ConflictException);
    }
  });

  it('user delete: token re-verified under lock, pre-audit before cascade', () => {
    const i = admin.indexOf('async deleteUser(');
    const body = admin.slice(i, i + 9000);
    const order = [
      'assertDestructiveOwnerOnly(this.ds, admin)',
      'assertStepUpFor(this.ds, admin.id',
      'assertLegacyTypedPhrase(confirm?.confirmText)',
      'assertLegacyPreviewToken(',
      'tryPlatformDestructiveLock(this.ds)',
      "'admin.user_delete_started'",
      'this.ds.transaction(',
    ].map((x) => body.indexOf(x));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // second token check exists after the lock (not only the fast fail)
    expect(body.split('assertLegacyPreviewToken(').length - 1).toBe(2);
    expect(body.indexOf('assertLegacyPreviewToken(', order[4])).toBeGreaterThan(
      order[4],
    );
    expect(body.indexOf('assertLegacyPreviewToken(', order[4])).toBeLessThan(
      order[5],
    );
  });

  it('inventory: still legacy enabled:false, gaps now closed in wording', () => {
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
      expect(c?.enabled).toBe(false);
      expect(c?.justification).toContain('fingerprint-bound');
      expect(c?.justification).toContain('typed phrase');
      expect(c?.justification).toContain('does not enable it');
    }
    for (const key of [
      'GET /admin/storage-preview',
      'GET /admin/users/:id/delete-preview',
    ]) {
      expect(byKey.get(key)?.risk).toBe('read');
      expect(byKey.get(key)?.enabled).toBe(false);
    }
  });

  it('frontend: English DELETE enables and is sent as typed; unverified named in storage line', () => {
    const html = read('../../frontend/index.html');
    expect(html).toContain("t === 'احذف' || t === 'DELETE'");
    expect(html).toContain('confirmText: dnLegacyPhraseValue()');
    expect(html).not.toContain("confirmText: 'احذف'");
    expect(html).toContain("'Type DELETE to confirm'");
    expect(html).not.toContain('Type «Delete» to confirm');
    expect(html).toContain('pv.externalMediaStorage.unverifiedCount > 0');
    expect(html).toContain('some content is unverified');
  });
});
