// Coverage-API fix (2026-12-21) — targeted pins for the API-matrix
// findings P1-1 + P2-1..P2-6. Unit-level with fake repositories;
// no DB. Dynamic/HTTP proof: isolated live run (see fix report).
/* eslint-disable @typescript-eslint/require-await -- fake repos */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import {
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  platformVetoBlocksAll,
} from './rbac';
import { CatalogService } from './catalog/catalog.module';
import { CommerceService } from './commerce/commerce.module';
import { OpsService } from './ops/ops.module';
import { RecurringService } from './recurring/recurring.service';
import { AmountReasonIdempotencyBodyDto, ReasonBodyDto } from './body-dtos';

const OWNER = {
  id: 'u-owner',
  role: 'admin',
  email: 'ahmed99220022@gmail.com',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
};
const ADMIN2 = {
  id: 'u-admin2',
  role: 'admin',
  email: 'second@example.com',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
};
const CUSTOMER = {
  id: 'u-cust',
  role: 'customer',
  email: 'cust@example.com',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
};
const USERS: Record<string, typeof OWNER> = {
  [OWNER.id]: OWNER,
  [ADMIN2.id]: ADMIN2,
  [CUSTOMER.id]: CUSTOMER,
};

type Toggle = {
  optionKey: string;
  scope: string;
  scopeId: string;
  enabled: boolean;
};

/** Fake DataSource: User rows + option toggles; every other repo is
 *  an empty stub (find/findOne/count) so effectivePermissions runs. */
function mockDs(toggles: Toggle[] = []): DataSource {
  const repoFor = (name: string) => ({
    findOne: async (q?: { where?: { id?: string } }) =>
      name === 'User' ? (USERS[q?.where?.id ?? ''] ?? null) : null,
    find: async (q?: {
      where?: Array<{
        scope?: string;
        scopeId?: string;
        optionKey?: { value?: string[] };
      }>;
    }) => {
      if (name !== 'OptionToggle') return [];
      const clauses = Array.isArray(q?.where) ? q.where : [];
      return toggles.filter((t) =>
        clauses.some(
          (c) =>
            c.scope === t.scope &&
            c.scopeId === t.scopeId &&
            (c.optionKey?.value ?? []).includes(t.optionKey),
        ),
      );
    },
    count: async () => 0,
  });
  return {
    getRepository: (e: { name?: string } | string) =>
      repoFor(typeof e === 'string' ? e : (e?.name ?? '')),
  } as unknown as DataSource;
}

const asUser = (u: typeof OWNER) => u as unknown as AuthedUser;
const globalOff = (optionKey: string): Toggle => ({
  optionKey,
  scope: 'global',
  scopeId: '',
  enabled: false,
});

describe('P1-1 kill-switch veto on service-checked paths', () => {
  it('second admin is vetoed by assertOwnerOrGranted (whatsapp/hosting-style named code)', async () => {
    const ds = mockDs([globalOff('admin.config')]);
    await expect(
      assertOwnerOrGranted(ds, asUser(ADMIN2), ['admin.config']),
    ).rejects.toThrow(/معطّل/);
  });

  it('platform owner identity is never vetoed', async () => {
    const ds = mockDs([globalOff('admin.config')]);
    await expect(
      assertOwnerOrGranted(ds, asUser(OWNER), ['admin.config']),
    ).resolves.toBeUndefined();
  });

  it('OR alternatives: one still-enabled code keeps the operation open', async () => {
    const ds = mockDs([globalOff('hosting.view')]);
    await expect(
      assertOwnerOrGranted(ds, asUser(ADMIN2), ['hosting.view', 'hosting.pay']),
    ).resolves.toBeUndefined();
    const ds2 = mockDs([globalOff('hosting.view'), globalOff('hosting.pay')]);
    await expect(
      assertOwnerOrGranted(ds2, asUser(ADMIN2), [
        'hosting.view',
        'hosting.pay',
      ]),
    ).rejects.toThrow(/معطّل/);
  });

  it('assertOwnerOrGrantedForVendor vetoes the second admin too', async () => {
    const ds = mockDs([globalOff('subscriptions.manage')]);
    await expect(
      assertOwnerOrGrantedForVendor(
        ds,
        asUser(ADMIN2),
        '33333333-3333-4333-8333-333333333333',
        ['subscriptions.manage'],
      ),
    ).rejects.toThrow(/معطّل/);
  });

  it('user-scope disable vetoes only that admin', async () => {
    const ds = mockDs([
      {
        optionKey: 'admin.reports',
        scope: 'user',
        scopeId: ADMIN2.id,
        enabled: false,
      },
    ]);
    await expect(
      platformVetoBlocksAll(ds, ADMIN2.id, ['admin.reports']),
    ).resolves.toMatchObject({ perm: 'admin.reports', source: 'user' });
    await expect(
      platformVetoBlocksAll(ds, OWNER.id, ['admin.reports']),
    ).resolves.toBeNull();
  });

  it('no toggle = no veto (second admin keeps named operations)', async () => {
    const ds = mockDs([]);
    await expect(
      assertOwnerOrGranted(ds, asUser(ADMIN2), ['admin.config']),
    ).resolves.toBeUndefined();
  });
});

describe('P2-1 categories: disabled sections hidden from non-managers', () => {
  function catalogSvc(toggles: Toggle[] = []) {
    const svc = Object.create(CatalogService.prototype) as CatalogService;
    const calls: Array<Record<string, unknown>> = [];
    (svc as unknown as Record<string, unknown>).ds = mockDs(toggles);
    (svc as unknown as Record<string, unknown>).cats = {
      find: async (q: Record<string, unknown>) => {
        calls.push(q);
        return [];
      },
    };
    return { svc, calls };
  }

  it('guest and plain customer get active-only + bounded page', async () => {
    const { svc, calls } = catalogSvc();
    await svc.listCategories(undefined);
    await svc.listCategories(asUser(CUSTOMER));
    for (const q of calls) {
      expect(q.where).toEqual([{ isActive: true }, { slug: 'news' }]);
      expect(q.take).toBe(500);
    }
  });

  it('owner gets the full list; vetoed second admin does not', async () => {
    const a = catalogSvc();
    await a.svc.listCategories(asUser(OWNER));
    expect(a.calls[0].where).toBeUndefined();

    const b = catalogSvc([globalOff('categories.manage')]);
    await b.svc.listCategories(asUser(ADMIN2));
    expect(b.calls[0].where).toEqual([{ isActive: true }, { slug: 'news' }]);

    const c = catalogSvc([]);
    await c.svc.listCategories(asUser(ADMIN2));
    expect(c.calls[0].where).toBeUndefined();
  });
});

describe('P2-2 disabled-section gates: waitlist + recurring', () => {
  const VENDOR_ID = '33333333-3333-4333-8333-333333333333';
  const CAT_ID = '44444444-4444-4444-8444-444444444444';

  it('waitlist join on a disabled section is refused', async () => {
    const svc = Object.create(CommerceService.prototype) as CommerceService;
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.vendors = {
      findOne: async () => ({
        id: VENDOR_ID,
        status: 'approved',
        ownerId: 'someone-else',
        categoryId: CAT_ID,
      }),
    };
    anySvc.categories = {
      findOne: async () => ({ id: CAT_ID, slug: 'food', isActive: false }),
    };
    await expect(
      svc.joinBookingWaitlist(asUser(CUSTOMER), {
        vendorId: VENDOR_ID,
        date: '2999-01-01',
        startTime: '10:00',
      }),
    ).rejects.toThrow(/معطّل/);
  });

  it('recurring create on a disabled section is refused', async () => {
    const svc = Object.create(RecurringService.prototype) as RecurringService;
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.vendors = {
      findOne: async () => ({
        id: VENDOR_ID,
        status: 'approved',
        categoryId: CAT_ID,
        nameAr: 'نشاط',
      }),
      manager: {
        getRepository: () => ({
          findOne: async () => ({ id: CAT_ID, slug: 'food', isActive: false }),
        }),
      },
    };
    await expect(
      svc.create(asUser(CUSTOMER), {
        name: 'أسبوعي',
        vendorId: VENDOR_ID,
        items: [
          { productId: '55555555-5555-4555-8555-555555555555', quantity: 1 },
        ],
        dayOfWeek: 1,
        timeOfDay: '10:00',
        deliveryType: 'pickup',
      }),
    ).rejects.toThrow(/معطّل/);
  });
});

describe('P2-5 ad counter visitor dedupe', () => {
  it('repeat click from same visitor is uncounted; new visitor counts', async () => {
    const svc = Object.create(OpsService.prototype) as OpsService;
    const anySvc = svc as unknown as Record<string, unknown>;
    const AD = '66666666-6666-4666-8666-666666666666';
    let clicks = 0;
    anySvc.ads = {
      findOne: async () => ({ id: AD, impressions: 0, clicks }),
      increment: async () => {
        clicks += 1;
        return { affected: 1 };
      },
    };
    anySvc.isAdCurrentlyServing = async () => true;
    const first = await svc.bumpAd(AD, 'clicks', '1.2.3.4', 'UA-A');
    expect(first).toMatchObject({ clicks: 1 });
    const repeat = await svc.bumpAd(AD, 'clicks', '1.2.3.4', 'UA-A');
    expect(repeat).toMatchObject({ clicks: 1, deduped: true });
    expect(clicks).toBe(1);
    const other = await svc.bumpAd(AD, 'clicks', '1.2.3.4', 'UA-B');
    expect(other).toMatchObject({ clicks: 2 });
  });
});

describe('P2-6 body DTOs', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const meta = (metatype: unknown) =>
    ({ type: 'body', metatype, data: undefined }) as never;

  it('whitelist strips undeclared fields (mass-assignment closed)', async () => {
    const out = (await pipe.transform(
      { reason: 'سبب', role: 'admin', isActive: true },
      meta(ReasonBodyDto),
    )) as Record<string, unknown>;
    expect(out).toEqual({ reason: 'سبب' });
  });

  it('numeric strings coerce, absent amount stays absent, junk rejects', async () => {
    const out = (await pipe.transform(
      { amount: '25.5', reason: 'x' },
      meta(AmountReasonIdempotencyBodyDto),
    )) as Record<string, unknown>;
    expect(out.amount).toBe(25.5);
    const absent = (await pipe.transform(
      { reason: 'x' },
      meta(AmountReasonIdempotencyBodyDto),
    )) as Record<string, unknown>;
    expect(absent.amount).toBeUndefined();
    await expect(
      pipe.transform({ amount: 'abc' }, meta(AmountReasonIdempotencyBodyDto)),
    ).rejects.toThrow();
    await expect(
      pipe.transform({ reason: 42 }, meta(ReasonBodyDto)),
    ).rejects.toThrow();
  });

  it('every @Body() parameter is a DTO class (2 signature-verified webhooks excepted)', () => {
    const root = join(__dirname);
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith('.ts') && !name.endsWith('.spec.ts'))
          files.push(p);
      }
    };
    walk(root);
    const offenders: string[] = [];
    let bare = 0;
    let webhooks = 0;
    for (const f of files) {
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!line.includes('@Body()')) return;
        if (line.trim().startsWith('//') || line.trim().startsWith('*')) return;
        bare += 1;
        // Parameter type may be on this line or the next.
        const ctx = `${line} ${lines[i + 1] ?? ''}`;
        if (/:\s*unknown\b/.test(line)) {
          webhooks += 1;
          return;
        }
        if (!/:\s*[A-Z][A-Za-z0-9]*Dto\b/.test(ctx))
          offenders.push(`${f}:${i + 1} ${ctx.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
    expect(webhooks).toBe(2);
    expect(bare).toBeGreaterThanOrEqual(98);
  });
});

describe('P2-3/P2-4 source pins (audit + pagination wiring)', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
  it('audit actions exist for the confirmed unaudited writes', () => {
    const commerce = read('commerce/commerce.module.ts');
    for (const a of [
      'order.cancelled',
      'order.rejected',
      'order.priced',
      'order.payment_method_set',
      'delivery.assigned',
      'delivery.accepted',
      'delivery.rejected',
    ])
      expect(commerce).toContain(`'${a}'`);
    const catalog = read('catalog/catalog.module.ts');
    for (const a of [
      'category.created',
      'category.updated',
      'vendor.created',
      'product.created',
      'product.imported',
      'product.updated',
    ])
      expect(catalog).toContain(`'${a}'`);
    const people = read('people/people.module.ts');
    for (const a of [
      'subscription_plan.created',
      'subscription_receipt.submitted',
      'commission_receipt.submitted',
    ])
      expect(people).toContain(`'${a}'`);
    const ops = read('ops/ops.module.ts');
    expect(ops).toContain("'ads.packages_updated'");
    expect(ops).toContain("'ad.created'");
  });

  it('pagination caps are wired on the named lists', () => {
    expect(read('admin/admin.module.ts')).toContain(
      'parsePagination(opts, 500, 500)',
    );
    expect(read('coupons/coupons.module.ts')).toContain(
      'parsePagination(page, 500, 500)',
    );
    expect(read('finance/finance.module.ts')).toContain(
      'parsePagination(q, 100, 500)',
    );
    expect(read('commerce/commerce.module.ts')).toContain(
      'parsePagination(opts, 500, 500)',
    );
  });
});
