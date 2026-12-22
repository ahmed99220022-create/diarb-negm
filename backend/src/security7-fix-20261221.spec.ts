// Adv7 security fix (2026-12-21, snapshot 0bd398d7): P2-1 legacy
// refusal-audit flood cap, P2-2 product translation edit/retry
// audit + freeze + validation, P2-3 single-row preview-approval
// consumption, P2-4 CSP narrowing. P1-1..4 + P2-5/P2-6 are owned
// by the depths-fix team (same presenters/pagination files);
// P2-7 was already pinned by semantic3 b6a323fb — neither is
// duplicated here.
import * as fs from 'fs';
import * as path from 'path';
import { of } from 'rxjs';
import {
  LegacyHighOwnerInterceptor,
  LEGACY_REFUSAL_AUDIT_CAP_PER_MINUTE,
} from './action-registry/legacy-high-owner.interceptor';
import { ActionExecutorService } from './action-registry/action-executor.service';
import { CatalogService } from './catalog/catalog.module';
import { AuditLog, User } from './entities';
import type { AuthedUser } from './common';

const authed = (id: string): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role: 'customer',
  sid: 's1',
});

interface AuditRow {
  action?: string;
  details: {
    suppressedRefusalsSinceLastRow?: number;
    before?: unknown;
    after?: unknown;
    changedFields?: string[];
  };
}

describe('adv7 P2-1: legacy refusal audit is capped, evidence kept', () => {
  function setup() {
    const audits: AuditRow[] = [];
    const actor = {
      id: 'flood-1',
      role: 'customer',
      email: 'x@example.com',
      fullName: 'Flood',
    };
    const ds = {
      getRepository: (entity: unknown) => ({
        findOne: () => Promise.resolve(entity === User ? actor : null),
        create: (x: Record<string, unknown>) => x,
        save: (x: Record<string, unknown>) => {
          if (entity === AuditLog) audits.push(x as unknown as AuditRow);
          return Promise.resolve(x);
        },
      }),
    };
    const interceptor = new LegacyHighOwnerInterceptor(ds as never);
    const call = (method: string, p: string) =>
      interceptor.intercept(
        {
          switchToHttp: () => ({
            getRequest: () => ({
              method,
              path: p,
              url: p,
              ip: '127.0.0.1',
              user: authed('flood-1'),
            }),
          }),
        } as never,
        { handle: () => of({ ok: true }) } as never,
      );
    return { audits, interceptor, call };
  }

  it('40 refusals on one route write 30 rows, suppress+count 10, all still 403', async () => {
    const { audits, interceptor, call } = setup();
    for (let i = 0; i < 40; i++)
      await expect(call('POST', '/admin/backups')).rejects.toThrow();
    expect(LEGACY_REFUSAL_AUDIT_CAP_PER_MINUTE).toBe(30);
    expect(audits).toHaveLength(30);
    expect(interceptor.refusalAuditSuppressed).toBe(10);
  });

  it('first refusal of a different route still writes, carrying the suppressed count', async () => {
    const { audits, call } = setup();
    for (let i = 0; i < 35; i++)
      await expect(call('POST', '/admin/backups')).rejects.toThrow();
    expect(audits).toHaveLength(30);
    await expect(call('DELETE', '/admin/backups/abc')).rejects.toThrow();
    expect(audits).toHaveLength(31);
    expect(audits[30].details.suppressedRefusalsSinceLastRow).toBe(5);
  });
});

describe('adv7 P2-3: preview approval consumption deletes exactly one row', () => {
  it('SQL is a single-row LIMIT 1 delete preferring the executor own row', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const ds = {
      query: (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return Promise.resolve([{ idempotency_key: 'h' }]);
      },
    };
    const svc = new ActionExecutorService(
      ds as never,
      {} as never,
      {} as never,
    );
    const executor = svc as unknown as {
      consumePreviewApproval: (
        actorId: string,
        actorKind: string,
        def: { id: string },
        input: Record<string, unknown>,
        hash: string,
      ) => Promise<void>;
    };
    await executor.consumePreviewApproval(
      'owner-1',
      'owner',
      { id: 'admin.backup.create' },
      { a: 1 },
      'hash-1',
    );
    expect(queries).toHaveLength(1);
    const sql = queries[0].sql.replace(/\s+/g, ' ');
    expect(sql).toContain('LIMIT 1');
    expect(sql).toContain('ORDER BY (actor_id = $1) DESC, created_at ASC');
    // owner arm still present (delegate-prepare flow), but bounded
    expect(queries[0].params[4]).toBe(true);
  });
});

describe('adv7 P2-2: product translation edit/retry audit + freeze + validation', () => {
  const VENDOR = '22222222-2222-4222-8222-222222222222';
  const PID = '33333333-3333-4333-8333-333333333333';
  function setup(frozen: boolean) {
    const audits: AuditRow[] = [];
    const updates: Array<Record<string, unknown>> = [];
    interface ProductRow {
      id: string;
      vendorId: string;
      nameAr: string;
      nameEn: string | null;
      description: string;
      descriptionAr: string;
      descriptionEn: string | null;
      price: number;
      stock: number;
    }
    const product: ProductRow = {
      id: PID,
      vendorId: VENDOR,
      nameAr: 'عسل',
      nameEn: null,
      description: 'وصف',
      descriptionAr: 'وصف',
      descriptionEn: null,
      price: 10,
      stock: 5,
    };
    interface CatalogSeam {
      translationProduct: () => Promise<ProductRow>;
      ds: {
        getRepository: () => {
          findOne: () => Promise<{
            value: { services: { translation: { frozen: boolean } } };
          } | null>;
        };
      };
      products: {
        update: (
          where: unknown,
          patch: Record<string, unknown>,
        ) => Promise<{ affected: number }>;
        findOne: () => Promise<ProductRow>;
        save: () => never;
      };
      users: { findOne: () => Promise<{ fullName: string }> };
      audit: {
        create: (x: Record<string, unknown>) => Record<string, unknown>;
        save: (x: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      editProductTranslation: (
        vendorId: string,
        productId: string,
        userId: string,
        isAdmin: boolean,
        body: { field: string; text: string },
      ) => Promise<ProductRow>;
      retryProductTranslation: (
        vendorId: string,
        productId: string,
        userId: string,
        isAdmin: boolean,
        field: string,
      ) => Promise<unknown>;
    }
    const svc = Object.create(
      CatalogService.prototype,
    ) as unknown as CatalogSeam;
    svc.translationProduct = () => Promise.resolve(product);
    svc.ds = {
      getRepository: () => ({
        findOne: () =>
          Promise.resolve(
            frozen
              ? { value: { services: { translation: { frozen: true } } } }
              : null,
          ),
      }),
    };
    svc.products = {
      update: (_where: unknown, patch: Record<string, unknown>) => {
        updates.push(patch);
        Object.assign(product, patch);
        return Promise.resolve({ affected: 1 });
      },
      findOne: () => Promise.resolve(product),
      save: () => {
        throw new Error('full-entity save must not be used');
      },
    };
    svc.users = { findOne: () => Promise.resolve({ fullName: 'Vendor' }) };
    svc.audit = {
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => {
        audits.push(x as unknown as AuditRow);
        return Promise.resolve(x);
      },
    };
    return { svc, audits, updates, product };
  }

  it('manual edit is refused while translation is frozen (was bypassable)', async () => {
    const { svc, audits, updates } = setup(true);
    await expect(
      svc.editProductTranslation(VENDOR, PID, 'u1', false, {
        field: 'nameEn',
        text: 'Honey',
      }),
    ).rejects.toThrow(/متجمدة/);
    expect(updates).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('edit writes only the changed field (patch) + an audit row with before/after', async () => {
    const { svc, audits, updates } = setup(false);
    const out = await svc.editProductTranslation(VENDOR, PID, 'u1', false, {
      field: 'nameAr',
      text: 'عسل طبيعي',
    });
    expect(out.nameAr).toBe('عسل طبيعي');
    expect(updates).toEqual([{ nameAr: 'عسل طبيعي' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('product.translation_edited');
    expect(audits[0].details.before).toBe('عسل');
    expect(audits[0].details.after).toBe('عسل طبيعي');
    expect(audits[0].details.changedFields).toEqual(['nameAr']);
  });

  it('over-long nameAr goes through updateProduct text validation', async () => {
    const { svc, updates } = setup(false);
    await expect(
      svc.editProductTranslation(VENDOR, PID, 'u1', false, {
        field: 'nameAr',
        text: 'ع'.repeat(256),
      }),
    ).rejects.toThrow(/طويل/);
    expect(updates).toHaveLength(0);
  });

  it('retry is audited and patch-only too', async () => {
    const { svc, audits, updates } = setup(false);
    await svc.retryProductTranslation(VENDOR, PID, 'u1', false, 'nameEn');
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('product.translation_retried');
    for (const u of updates) expect(Object.keys(u)).not.toContain('stock');
  });
});

describe('adv7 P2-4: CSP narrowed where locally safe, residual bound documented', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  const headers = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', '_headers'),
    'utf-8',
  );
  const meta =
    html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1] ??
    '';
  const header =
    headers
      .split('\n')
      .find((l) => l.trim().startsWith('Content-Security-Policy:'))
      ?.split('Content-Security-Policy:')[1]
      .trim() ?? '';

  it('media-src has no https:, font-src has no data:, manifest-src pinned', () => {
    for (const policy of [meta, header]) {
      expect(policy).toContain("media-src 'self' data: blob:;");
      expect(policy).toContain("font-src 'self' https://fonts.gstatic.com;");
      expect(policy).toContain("manifest-src 'self';");
      expect(policy).not.toContain("media-src 'self' https:");
    }
  });

  it('residual unsafe-inline / img https: bound is documented, not claimed closed', () => {
    expect(html).toContain('RESIDUAL BOUND');
    expect(headers).toContain('Residual bound');
    // still present — removing either locally would break the app
    expect(meta).toContain("script-src 'self' 'unsafe-inline'");
    expect(meta).toContain("img-src 'self' https: data: blob:");
  });
});
