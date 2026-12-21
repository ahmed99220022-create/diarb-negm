// Legacy closure (2026-12-21, Claude+Hassan): vendor-delete phrase +
// bound preview, storage rich state + actor/TTL + platform lock,
// reset keepIds-in-token + ID state + bound replay with password
// re-proof, 33 legacy high routes owner-only execution (grants
// prepare/read only), delegate-prepare registry fix, explicit
// legacy preparation, refusal auditing, and the executor
// executed-audit-failure fix. Direct service/interceptor negatives
// with delegate + wildcard + other-admin actors; the HTTP e2e twin
// is backend/test/legacy-closure.e2e-spec.ts.
import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { of } from 'rxjs';
import type { AuthedUser } from './common';
import { AuditLog, Employee, RoleEntity, User } from './entities';
import { DEFAULT_PLATFORM_OWNER_EMAIL, assertExplicitPrepare } from './rbac';
import { ADMIN_ROUTE_CLASSIFICATION } from './action-registry/admin-route-classification';
import {
  LEGACY_OWNER_ONLY_ROUTES,
  LegacyHighOwnerInterceptor,
  legacyOwnerOnlyRouteFor,
} from './action-registry/legacy-high-owner.interceptor';
import { ActionExecutorService } from './action-registry/action-executor.service';
import { ActionRegistry } from './action-registry/action-registry';
import { CatalogService } from './catalog/catalog.module';
import { ResetService, normalizeKeepIds } from './reset/reset.module';
import { ExpansionCenterService } from './expansion-center/expansion-center.module';
import { OwnerRestoreService } from './backup/backup-restore';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const VENDOR_ID = '33333333-3333-4333-8333-333333333333';
const authed = (id: string, role = 'customer'): AuthedUser =>
  ({ id, sub: id, phone: null, role, sid: 'sid-1' }) as AuthedUser;
const ownerRow = {
  id: OWNER_ID,
  role: 'admin',
  email: DEFAULT_PLATFORM_OWNER_EMAIL,
  fullName: 'Ahmed',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
  customRoleExpiresAt: null,
  statusExpiresAt: null,
};
const sessionRow = {
  authTimeAt: new Date(),
  stepUpRequired: false,
  revokedAt: null,
  expiresAt: null,
  createdAt: new Date(),
  lastUsedAt: new Date(),
  userRole: 'admin',
};

/** Fake DS for effectivePermissions: one actor row + one custom role. */
function permDs(
  actor: Record<string, unknown>,
  rolePerms: string[],
  extraQuery?: (sql: string) => unknown[] | null,
) {
  return {
    getRepository: (entity: unknown) => ({
      findOne: () => {
        if (entity === User) return Promise.resolve(actor);
        if (entity === Employee)
          return Promise.resolve({ accountStatus: 'active', managerId: null });
        if (entity === RoleEntity)
          return Promise.resolve({
            name: 'staff-probe',
            permissions: rolePerms,
          });
        return Promise.resolve(null);
      },
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      create: (x: unknown) => x,
      save: (x: unknown) => Promise.resolve(x),
    }),
    query: (sql: string) => {
      const extra = extraQuery?.(sql);
      if (extra) return Promise.resolve(extra);
      if (sql.includes('FROM vendors'))
        return Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]);
      if (sql.includes('auth_sessions')) return Promise.resolve([sessionRow]);
      return Promise.resolve([]);
    },
  };
}
const delegateRow = (permsScope: string | null = null) => ({
  id: 'delegate-1',
  role: 'customer',
  email: 'delegate@example.com',
  fullName: 'Delegate',
  status: 'active',
  customRoleId: 'role-1',
  scopeVendorId: permsScope,
  customRoleExpiresAt: null,
  statusExpiresAt: null,
});

describe('legacy high inventory — owner-only execution interceptor', () => {
  it('covers exactly the 35 high + 4 destructive legacy routes', () => {
    const high = LEGACY_OWNER_ONLY_ROUTES.filter((c) => c.risk === 'high');
    const destructive = LEGACY_OWNER_ONLY_ROUTES.filter(
      (c) => c.risk === 'destructive',
    );
    expect(high).toHaveLength(35);
    expect(destructive).toHaveLength(4);
    for (const c of LEGACY_OWNER_ONLY_ROUTES) {
      expect(c.enabled).toBe(false);
      expect(c.justification).toContain('owner-only');
    }
    // admin.backup routes are inside, by name (restore-cancel
    // classified high in adv-extra-admin P2-4)
    for (const key of [
      'POST /admin/backups',
      'POST /admin/backups/restore-cancel',
      'GET /admin/backups/:id/download',
      'DELETE /admin/backups/:id',
    ]) {
      const [method, p] = key.split(' ');
      expect(
        legacyOwnerOnlyRouteFor(method, p.replace(':id', VENDOR_ID)),
      ).toBeDefined();
    }
    // read/medium preparation routes are NOT intercepted
    for (const [method, p] of [
      ['GET', '/admin/backups'],
      ['GET', '/admin/reset-preview'],
      ['GET', `/admin/users/${VENDOR_ID}/delete-preview`],
      ['GET', `/vendors/${VENDOR_ID}/delete-preview`],
      ['POST', '/admin/roles'],
      ['PATCH', '/admin/config'],
    ] as const) {
      expect(legacyOwnerOnlyRouteFor(method, p)).toBeUndefined();
    }
    // wildcard storage path matches, wrong method does not
    expect(
      legacyOwnerOnlyRouteFor('DELETE', '/admin/storage/receipt/u1/a.jpg'),
    ).toBeDefined();
    expect(legacyOwnerOnlyRouteFor('GET', '/admin/reset')).toBeUndefined();
  });

  function runInterceptor(actor: Record<string, unknown> | null) {
    const audits: Array<Record<string, unknown>> = [];
    const ds = {
      getRepository: (entity: unknown) => ({
        findOne: () => Promise.resolve(entity === User ? actor : null),
        create: (x: Record<string, unknown>) => x,
        save: (x: Record<string, unknown>) => {
          if (entity === AuditLog) audits.push(x);
          return Promise.resolve(x);
        },
      }),
    };
    const interceptor = new LegacyHighOwnerInterceptor(ds as never);
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          path: '/admin/backups',
          url: '/admin/backups',
          ip: '127.0.0.1',
          user: authed(typeof actor?.id === 'string' ? actor.id : 'ghost'),
        }),
      }),
    };
    let handled = false;
    const next = {
      handle: () => {
        handled = true;
        return of({ ok: true });
      },
    };
    return { interceptor, ctx, next, audits, handled: () => handled };
  }

  it('delegate, wildcard holder and other admin are 403 + audited, handler untouched', async () => {
    for (const actor of [
      delegateRow(),
      { ...delegateRow(), id: 'wild-1' },
      {
        id: 'admin-2',
        role: 'admin',
        email: 'other-admin@example.com',
        fullName: 'Other',
        status: 'active',
      },
      null,
    ]) {
      const r = runInterceptor(actor);
      await expect(
        r.interceptor.intercept(r.ctx as never, r.next as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(r.handled()).toBe(false);
      expect(r.audits).toHaveLength(1);
      expect(r.audits[0].action).toBe('legacy.high_risk_refused');
      expect(r.audits[0].resourceId).toBe('POST /admin/backups');
    }
  });

  it('the Platform Owner passes through', async () => {
    const r = runInterceptor(ownerRow);
    await r.interceptor.intercept(r.ctx as never, r.next as never);
    expect(r.handled()).toBe(true);
    expect(r.audits).toHaveLength(0);
  });
});

describe('explicit preparation grant', () => {
  it('owner and explicit unscoped delegate prepare; wildcard/other-admin/scoped do not', async () => {
    await expect(
      assertExplicitPrepare(
        permDs(ownerRow, []) as never,
        authed(OWNER_ID, 'admin'),
        'admin.reset',
      ),
    ).resolves.toBe('owner');
    await expect(
      assertExplicitPrepare(
        permDs(delegateRow(), ['admin.reset']) as never,
        authed('delegate-1'),
        'admin.reset',
      ),
    ).resolves.toBe('preparer');
    for (const [actor, perms] of [
      [delegateRow(), ['*']], // wildcard is not an explicit grant
      [delegateRow(), ['admin.config']], // wrong code
      [delegateRow(VENDOR_ID), ['admin.reset']], // scoped employee
      [
        {
          id: 'admin-2',
          role: 'admin',
          email: 'other@example.com',
          status: 'active',
          customRoleId: null,
          scopeVendorId: null,
          customRoleExpiresAt: null,
          statusExpiresAt: null,
        },
        [],
      ],
    ] as const) {
      await expect(
        assertExplicitPrepare(
          permDs(actor, [...perms]) as never,
          authed(String(actor.id)),
          'admin.reset',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });
});

describe('DELETE /vendors/:id — phrase + bound preview', () => {
  function makeSvc(counts: Record<string, number> = {}) {
    const vendor = {
      id: VENDOR_ID,
      ownerId: 'vendor-owner',
      nameAr: 'نشاط',
      status: 'approved',
      categoryId: 'cat-1',
    };
    const audits: string[] = [];
    const ds = {
      ...permDs(ownerRow, []),
      getRepository: (entity: unknown) => ({
        findOne: () => Promise.resolve(entity === User ? ownerRow : null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(counts.products ?? 2),
        create: (x: unknown) => x,
        save: (x: { action: string }) => {
          audits.push(x.action);
          return Promise.resolve(x);
        },
      }),
    };
    const svc = Object.assign(Object.create(CatalogService.prototype), {
      ds,
      vendors: { findOne: () => Promise.resolve(vendor) },
      users: {
        findOne: ({ where }: { where: { id: string } }) =>
          Promise.resolve(
            where.id === OWNER_ID
              ? ownerRow
              : { id: where.id, role: 'vendor', email: 'v@example.com' },
          ),
      },
      audit: {
        create: (x: { action: string }) => x,
        save: (x: { action: string }) => {
          audits.push(x.action);
          return Promise.resolve(x);
        },
      },
    }) as unknown as Omit<CatalogService, 'deleteVendorCascade'> & {
      deleteVendorCascade: jest.Mock;
    };
    svc.deleteVendorCascade = jest.fn(() => Promise.resolve());
    return { svc, audits };
  }

  it('preview returns counts + actor-bound token + phrases', async () => {
    const { svc } = makeSvc();
    const pv = await svc.deleteVendorPreview(
      VENDOR_ID,
      authed(OWNER_ID, 'admin'),
    );
    expect(pv.counts.products).toBe(2);
    expect(pv.previewHash).toMatch(/^\d+\.[0-9a-f]{64}$/);
    expect(pv.confirmPhrases).toContain('احذف');
  });

  it('wrong phrase 400; missing/drifted/other-actor token 409; cascade untouched', async () => {
    const { svc } = makeSvc();
    const pv = await svc.deleteVendorPreview(
      VENDOR_ID,
      authed(OWNER_ID, 'admin'),
    );
    await expect(
      svc.deleteVendor(VENDOR_ID, authed(OWNER_ID, 'admin'), {
        confirmText: 'حذف',
        previewHash: pv.previewHash,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.deleteVendor(VENDOR_ID, authed(OWNER_ID, 'admin'), {
        confirmText: 'احذف',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    const drifted = makeSvc({ products: 99 }).svc;
    await expect(
      drifted.deleteVendor(VENDOR_ID, authed(OWNER_ID, 'admin'), {
        confirmText: 'احذف',
        previewHash: pv.previewHash,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(svc.deleteVendorCascade.mock.calls).toHaveLength(0);
    expect(drifted.deleteVendorCascade.mock.calls).toHaveLength(0);
  });

  it('matching phrase + token: pre-audit then cascade', async () => {
    const { svc, audits } = makeSvc();
    const pv = await svc.deleteVendorPreview(
      VENDOR_ID,
      authed(OWNER_ID, 'admin'),
    );
    const res = await svc.deleteVendor(VENDOR_ID, authed(OWNER_ID, 'admin'), {
      confirmText: 'DELETE',
      previewHash: pv.previewHash,
    });
    expect(res.deleted).toBe(true);
    expect(audits).toContain('vendor.delete_started');
    expect(svc.deleteVendorCascade.mock.calls).toHaveLength(1);
  });

  it('frontend sends phrase + previewHash from delete-preview (both handlers)', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf-8',
    );
    expect(html.split("'/delete-preview'").length - 1).toBeGreaterThanOrEqual(
      2,
    );
    expect(
      html.split("apiDelete('/vendors/' + id, {body: {confirmText:").length - 1,
    ).toBe(2);
    expect(html).not.toContain("apiDelete('/vendors/' + id)");
  });
});

describe('storage delete — rich state, actor/TTL, lock', () => {
  function makeSvc(etag: string) {
    const removed: string[] = [];
    const audits: string[] = [];
    const svc = Object.assign(Object.create(ResetService.prototype), {
      ds: permDs(ownerRow, []),
      uploads: {
        listObjectsDetailed: () =>
          Promise.resolve([
            {
              bucket: 'photos',
              path: 'receipt/u1/a.jpg',
              sizeBytes: 123,
              etag,
              mimetype: 'image/jpeg',
              lastModified: '2026-12-21T00:00:00Z',
            },
          ]),
        removeObject: (p: string) => {
          removed.push(p);
          return Promise.resolve({ deleted: true, path: p });
        },
      },
      audit: (_a: unknown, action: string) => {
        audits.push(action);
        return Promise.resolve();
      },
    }) as ResetService;
    return { svc, removed, audits };
  }

  it('preview exposes size/etag entries, not only exists', async () => {
    const { svc } = makeSvc('etag-1');
    const pv = await svc.previewStorageObject(
      'receipt/u1/a.jpg',
      authed(OWNER_ID, 'admin'),
    );
    expect(pv.exists).toBe(true);
    expect(pv.entries[0]).toMatchObject({ sizeBytes: 123, etag: 'etag-1' });
    expect(pv.previewHash).toMatch(/^\d+\.[0-9a-f]{64}$/);
  });

  it('same path, replaced object (etag drift): 409, nothing removed', async () => {
    const pv = await makeSvc('etag-1').svc.previewStorageObject(
      'receipt/u1/a.jpg',
      authed(OWNER_ID, 'admin'),
    );
    const { svc, removed, audits } = makeSvc('etag-2');
    await expect(
      svc.deleteStorageObject('receipt/u1/a.jpg', authed(OWNER_ID, 'admin'), {
        confirmText: 'احذف',
        previewHash: pv.previewHash,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(removed).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('delegate execute is 403 even with a valid preview token', async () => {
    const pv = await makeSvc('etag-1').svc.previewStorageObject(
      'receipt/u1/a.jpg',
      authed(OWNER_ID, 'admin'),
    );
    const { svc, removed } = makeSvc('etag-1');
    (svc as unknown as { ds: unknown }).ds = permDs(delegateRow(), [
      'admin.storage',
    ]);
    await expect(
      svc.deleteStorageObject('receipt/u1/a.jpg', authed('delegate-1'), {
        confirmText: 'احذف',
        previewHash: pv.previewHash,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(removed).toEqual([]);
  });
});

describe('reset — keepIds binding + replay', () => {
  it('normalizeKeepIds sorts/dedupes; undefined stays null (distinct selection)', () => {
    expect(normalizeKeepIds(undefined)).toBeNull();
    expect(normalizeKeepIds([])).toEqual([]);
    expect(normalizeKeepIds(['b', 'a', 'b', ' a '])).toEqual(['a', 'b']);
  });

  function replaySvc(priorKeepIds: string[] | null, passwordOk: boolean) {
    const audits: string[] = [];
    const ds = {
      ...permDs(ownerRow, []),
      query: (sql: string) => {
        if (sql.includes('audit_logs'))
          return Promise.resolve([
            {
              actorId: OWNER_ID,
              details: {
                mode: 'demo',
                keepIds: priorKeepIds,
                resultBody: { reset: true, mode: 'demo' },
              },
            },
          ]);
        if (sql.includes('auth_sessions')) return Promise.resolve([sessionRow]);
        return Promise.resolve([]);
      },
    };
    const svc = Object.assign(Object.create(ResetService.prototype), {
      ds,
      auth: {
        verifyPasswordForReset: () =>
          passwordOk
            ? Promise.resolve()
            : Promise.reject(new HttpException('bad password', 401)),
      },
      audit: (_a: unknown, action: string) => {
        audits.push(action);
        return Promise.resolve();
      },
      computeResetPlan: () =>
        Promise.reject(new Error('must not plan on replay')),
    }) as ResetService;
    return { svc, audits };
  }
  const dto = (keepIds?: string[]) => ({
    mode: 'demo' as const,
    password: 'pw',
    keepIds,
    requestId: 'req-replay-1',
    confirmText: 'احذف',
    previewHash: 'irrelevant-on-replay',
  });

  it('replay with different keepIds: 409 binding mismatch + refusal audit, no result', async () => {
    const { svc, audits } = replaySvc(['order:1'], true);
    await expect(
      svc.reset(authed(OWNER_ID, 'admin'), dto(['order:2'])),
    ).rejects.toMatchObject({
      response: { code: 'RESET_REPLAY_BINDING_MISMATCH' },
    });
    expect(audits).toContain('legacy.high_risk_refused');
  });

  it('replay with wrong password: result withheld until re-proof', async () => {
    const { svc } = replaySvc(['order:1'], false);
    await expect(
      svc.reset(authed(OWNER_ID, 'admin'), dto(['order:1'])),
    ).rejects.toBeInstanceOf(HttpException);
  });

  it('replay same actor/mode/keepIds + password re-proof returns stored result', async () => {
    const { svc } = replaySvc(['order:1'], true);
    const res = (await svc.reset(
      authed(OWNER_ID, 'admin'),
      dto(['order:1']),
    )) as Record<string, unknown>;
    expect(res.reset).toBe(true);
    expect(res.idempotentReplay).toBe(true);
  });

  it('preview token binds keepIds: different selection, different token', async () => {
    const plan = {
      deleted: { users: 1 },
      sparedUsers: [],
      sparedVendors: [],
      sparedOrders: [],
      sparedBookings: [],
      sparedMissing: [],
      spareCandidates: [
        { id: 'order:1', kind: 'order', label: 'x', checkedByDefault: true },
      ],
      standingAccountsRule: 'kept',
      standingAccountsCount: 0,
    };
    // every deleted*Ids family the state builder reads
    for (const k of [
      'deletedUserIds',
      'deletedVendorIds',
      'deletedProductIds',
      'deletedOrderIds',
      'deletedOrderItemIds',
      'deletedOrderHistoryIds',
      'deletedBookingIds',
      'deletedDeliveryIds',
      'deletedNotificationIds',
      'deletedReceiptIds',
      'deletedPaymentConfirmationIds',
      'deletedRefundIds',
      'deletedReviewIds',
      'deletedTaskIds',
      'deletedPushIds',
      'deletedSubReceiptIds',
      'deletedSubscriptionIds',
      'deletedSubPaymentIds',
      'deletedPlanHistoryIds',
      'deletedReportIds',
      'deletedAddressIds',
      'deletedJobIds',
      'deletedApplicationIds',
      'deletedSeekerIds',
      'deletedServiceRequestIds',
      'deletedQuoteIds',
      'deletedTicketIds',
      'deletedTicketReplyIds',
      'deletedTicketNoteIds',
      'deletedViewingRequestIds',
      'deletedViewingHourIds',
      'deletedHallPricingIds',
      'deletedTeamMemberIds',
      'deletedVerificationIds',
      'deletedVerificationDocIds',
      'deletedViolationIds',
      'deletedEmployeeIds',
      'deletedEmployeeActivityIds',
      'deletedOtpIds',
      'deletedAdIds',
      'deletedAdPaymentIds',
      'deletedSettlementIds',
      'deletedNewsIds',
      'deletedBannerIds',
      'deletedCourierIds',
      'deletedResourceIds',
      'deletedWalletIds',
    ])
      (plan as Record<string, unknown>)[k] = [];
    (plan as Record<string, unknown>).deletedUserIds = ['u-9'];
    const svc = Object.assign(Object.create(ResetService.prototype), {
      ds: permDs(ownerRow, []),
      computeResetPlan: () => Promise.resolve(plan),
    }) as ResetService;
    const a = await svc.preview(authed(OWNER_ID, 'admin'), 'demo', ['order:1']);
    const b = await svc.preview(authed(OWNER_ID, 'admin'), 'demo', []);
    expect(a.keepIds).toEqual(['order:1']);
    expect(a.previewHash).not.toBe(b.previewHash);
    expect(a.previewHash).toMatch(/^\d+\.[0-9a-f]{64}$/);
  });
});

describe('delegate-prepare registry', () => {
  it('executor passes preparePermission to the preview handler for a preparer', async () => {
    const auditRows: Array<Record<string, unknown>> = [];
    const ds = permDs(delegateRow(), ['admin.config']);
    const executor = new ActionExecutorService(
      ds as never,
      {
        create: (x: Record<string, unknown>) => x,
        save: (x: Record<string, unknown>) => {
          auditRows.push(x);
          return Promise.resolve(x);
        },
      } as never,
      { findOne: () => Promise.resolve(delegateRow()) } as never,
    );
    let seenCtx: unknown = null;
    executor.registerHandler('provider.activate', {
      preview: (_u, _i, ctx) => {
        seenCtx = ctx;
        return Promise.resolve({ data: { ok: true }, state: { v: 1 } });
      },
      previewState: () => Promise.resolve({ v: 1 }),
      execute: () => Promise.resolve({ done: true }),
    });
    const pv = await executor.preview(
      authed('delegate-1'),
      'provider.activate',
      {
        input: { serviceId: 'database' },
      },
    );
    expect(pv.canExecute).toBe(false);
    expect(seenCtx).toMatchObject({
      actorKind: 'preparer',
      preparePermission: 'admin.config',
    });
    // ...but execution by the same preparer is refused + audited
    await expect(
      executor.execute(authed('delegate-1'), 'provider.activate', {
        input: { serviceId: 'database' },
        confirmText: 'تفعيل',
        previewHash: pv.previewHash,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(auditRows.some((r) => String(r.action).endsWith('.refused'))).toBe(
      true,
    );
  });

  it('expansion preview: explicit admin.config preparer passes, wildcard fails', async () => {
    const make = (actor: Record<string, unknown>, perms: string[]) =>
      new ExpansionCenterService(
        { findOne: () => Promise.resolve(null) } as never,
        {
          create: (x: unknown) => x,
          save: (x: unknown) => Promise.resolve(x),
        } as never,
        { findOne: () => Promise.resolve(actor) } as never,
        permDs(actor, perms) as never,
      );
    const ok = make(delegateRow(), ['admin.config']);
    const pv = await ok.previewProviderAction(
      authed('delegate-1'),
      'database',
      'activate',
      'admin.config',
    );
    expect(pv.data.serviceId).toBe('database');
    const wild = make(delegateRow(), ['*']);
    await expect(
      wild.previewProviderAction(
        authed('delegate-1'),
        'database',
        'activate',
        'admin.config',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    // without a prepare grant it is owner-only, as before
    await expect(
      ok.previewProviderAction(authed('delegate-1'), 'database', 'activate'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('restore previewState: explicit admin.backup preparer passes, wildcard fails', async () => {
    const make = (actor: Record<string, unknown>, perms: string[]) => {
      const ds = permDs(actor, perms, (sql) =>
        sql.includes('FROM users')
          ? [
              {
                id: actor.id,
                email: actor.email,
                role: actor.role,
                fullName: 'X',
              },
            ]
          : null,
      );
      return new OwnerRestoreService(
        ds as never,
        {
          getRow: () =>
            Promise.resolve({
              sha256: 'a'.repeat(64),
              status: 'ready',
              sizeBytes: 10,
            }),
          auditAccessDenied: () => Promise.resolve(),
        } as never,
      );
    };
    const ok = make(delegateRow(), ['admin.backup']);
    await expect(
      ok.previewState(authed('delegate-1'), VENDOR_ID, 'admin.backup'),
    ).resolves.toMatchObject({ status: 'ready' });
    const wild = make(delegateRow(), ['*']);
    await expect(
      wild.previewState(authed('delegate-1'), VENDOR_ID, 'admin.backup'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('executor executed-audit failure', () => {
  function makeExecutor(
    auditSave: (row: { action: string }) => Promise<unknown>,
  ) {
    const auditRows: Array<{ action: string }> = [];
    const settleSql: string[] = [];
    const ds = {
      ...permDs(ownerRow, []),
      query: (sql: string) => {
        if (sql.includes('auth_sessions')) return Promise.resolve([sessionRow]);
        if (sql.includes('INSERT INTO action_idempotency_records'))
          return Promise.resolve([{ status: 'in_progress' }]);
        if (sql.includes('action_idempotency_records')) {
          settleSql.push(sql);
          return Promise.resolve([]);
        }
        if (sql.includes('FROM vendors'))
          return Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]);
        return Promise.resolve([]);
      },
    };
    const executor = new ActionExecutorService(
      ds as never,
      {
        create: (x: { action: string }) => x,
        save: (x: { action: string }) => {
          auditRows.push(x);
          return auditSave(x);
        },
      } as never,
      { findOne: () => Promise.resolve(ownerRow) } as never,
    );
    return { executor, auditRows, settleSql };
  }

  it('handler landed + executed audit fails twice: result stands, claim completed, no refused row', async () => {
    const { executor, auditRows, settleSql } = makeExecutor((row) =>
      row.action.endsWith('.executed')
        ? Promise.reject(new Error('audit down'))
        : Promise.resolve(row),
    );
    let runs = 0;
    executor.registerHandler('provider.draft.save', {
      execute: () => {
        runs++;
        return Promise.resolve({ saved: true });
      },
    });
    const res = await executor.execute(
      authed(OWNER_ID, 'admin'),
      'provider.draft.save',
      {
        input: { serviceId: 'database' },
        confirmText: undefined,
      },
    );
    expect(res.result).toEqual({ saved: true });
    expect(runs).toBe(1);
    expect(executor.executedAuditFailures).toBe(1);
    expect(auditRows.some((r) => r.action.endsWith('.refused'))).toBe(false);
    expect(auditRows.some((r) => r.action.endsWith('.started'))).toBe(true);
    expect(settleSql.join(' ')).not.toContain('DELETE FROM');
  });

  it('idempotent claim is completed (not released) when executed audit fails', async () => {
    const { executor, settleSql } = makeExecutor((row) =>
      row.action.endsWith('.executed')
        ? Promise.reject(new Error('audit down'))
        : Promise.resolve(row),
    );
    executor.registry = new ActionRegistry([
      {
        id: 'probe.idempotent',
        titleAr: 'فحص',
        titleEn: 'Probe',
        domain: 'system',
        risk: 'medium',
        actor: 'owner-only',
        stepUp: false,
        confirm: 'click',
        preview: false,
        reversible: 'yes',
        idempotent: true,
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        audit: { action: 'action.probe.idempotent', redact: [] },
        assistant: 'never',
        handler: 'probe',
      },
    ]);
    executor.registerHandler('probe.idempotent', {
      execute: () => Promise.resolve({ done: true }),
    });
    const res = await executor.execute(
      authed(OWNER_ID, 'admin'),
      'probe.idempotent',
      {
        input: {},
        idempotencyKey: 'key-1',
      },
    );
    expect(res.result).toEqual({ done: true });
    expect(executor.executedAuditFailures).toBe(1);
    // completed UPDATE, never the release DELETE
    expect(settleSql.some((s) => s.includes("status = 'completed'"))).toBe(
      true,
    );
    expect(settleSql.some((s) => s.includes('DELETE FROM'))).toBe(false);
  });

  it('handler throws: audited as failed, not refused', async () => {
    const { executor, auditRows } = makeExecutor((row) => Promise.resolve(row));
    executor.registerHandler('provider.draft.save', {
      execute: () => Promise.reject(new Error('boom')),
    });
    await expect(
      executor.execute(authed(OWNER_ID, 'admin'), 'provider.draft.save', {
        input: { serviceId: 'database' },
      }),
    ).rejects.toBeInstanceOf(HttpException);
    expect(auditRows.some((r) => r.action.endsWith('.failed'))).toBe(true);
    expect(auditRows.some((r) => r.action.endsWith('.refused'))).toBe(false);
  });
});

describe('classification honesty pins', () => {
  it('every high justification names owner-only execution + prepare/read-only grants', () => {
    for (const c of ADMIN_ROUTE_CLASSIFICATION.filter(
      (x) => x.risk === 'high',
    )) {
      expect(c.justification).toContain('true owner-only in the backend');
      expect(c.justification).toContain('prepare/read');
      expect(c.justification).toContain('disabled in the registry');
    }
  });
});
