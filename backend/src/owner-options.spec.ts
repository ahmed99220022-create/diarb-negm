// Owner options registry (Ahmed 2026-12-15): on/off + timed override
// with automatic revert, dependencies, safe defaults, server-side
// enforcement helper, service audit/owner gates, frontend pins.
import * as fs from 'fs';
import * as path from 'path';
import {
  OWNER_OPTION_DEFS,
  PAYMENT_METHOD_OPTION,
  applyOwnerOptionUpdate,
  assertOwnerOptionEnabled,
  assertPaymentMethodOptionEnabled,
  effectiveOption,
  parseOwnerOptionsStore,
  syncNewsSectionBase,
} from './owner-options';
import { OwnerOptionsService } from './owner-options.module';
import type { AuthedUser } from './common';

type OptionState = {
  baseEnabled: boolean;
  override?: { enabled: boolean } | null;
  updatedBy?: string;
};
type ConfigValue = {
  options?: Record<string, OptionState>;
  visible?: boolean;
};
type ConfigRow = { id?: string; key: string; value: ConfigValue };
type AuditRow = {
  actorId?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  details: {
    mode?: string;
    source?: string;
    effectiveAfter?: boolean;
    before: { override: { enabled: boolean } } | null;
    after: {
      override: { enabled: boolean } | null;
      updatedBy?: string;
      baseEnabled?: boolean;
    };
  };
};

const T0 = new Date('2026-12-15T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60000);
const repoOf = (value: unknown) => ({
  findOne: () => Promise.resolve(value === undefined ? null : { value }),
});

describe('owner options — defaults & parsing', () => {
  it('absent store = today behaviour (all on except news)', () => {
    for (const def of OWNER_OPTION_DEFS) {
      expect(effectiveOption(def.key, {}, T0).enabled).toBe(def.defaultEnabled);
    }
    expect(effectiveOption('news_section', {}, T0).enabled).toBe(false);
    expect(effectiveOption('orders_new', {}, T0).enabled).toBe(true);
  });
  it('corrupt entries fall back per-option, valid ones honoured', () => {
    const store = parseOwnerOptionsStore({
      options: {
        orders_new: { baseEnabled: false, override: { enabled: 'x' } },
        ads_new: 'garbage',
        unknown_key: { baseEnabled: false },
        reviews_new: {
          baseEnabled: true,
          override: { enabled: false, startsAt: 'bad', endsAt: 'bad' },
        },
      },
    });
    expect(effectiveOption('orders_new', store, T0).enabled).toBe(false);
    expect(effectiveOption('ads_new', store, T0).enabled).toBe(true);
    expect(effectiveOption('reviews_new', store, T0).enabled).toBe(true);
    expect(parseOwnerOptionsStore(null)).toEqual({});
    expect(parseOwnerOptionsStore({ options: [] })).toEqual({});
  });
});

describe('owner options — timed override & automatic revert', () => {
  it('disable for a duration, then reverts to base on expiry', () => {
    const { store } = applyOwnerOptionUpdate(
      {},
      'orders_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 },
      'owner1',
      T0,
    );
    expect(effectiveOption('orders_new', store, at(0)).enabled).toBe(false);
    expect(effectiveOption('orders_new', store, at(59)).enabled).toBe(false);
    expect(effectiveOption('orders_new', store, at(60)).enabled).toBe(true); // expiry = revert
    expect(effectiveOption('orders_new', store, at(6000)).source).toBe('base');
  });
  it('enable for a duration over a permanently-off base', () => {
    let { store } = applyOwnerOptionUpdate(
      {},
      'news_section',
      { enabled: false, mode: 'permanent' },
      'owner1',
      T0,
    );
    ({ store } = applyOwnerOptionUpdate(
      store,
      'news_section',
      { enabled: true, mode: 'timed', durationMinutes: 1440 },
      'owner1',
      T0,
    ));
    expect(effectiveOption('news_section', store, at(10)).enabled).toBe(true);
    expect(effectiveOption('news_section', store, at(1440)).enabled).toBe(
      false,
    );
  });
  it('scheduled future window does not apply early', () => {
    const { store } = applyOwnerOptionUpdate(
      {},
      'ads_new',
      {
        enabled: false,
        mode: 'timed',
        startsAt: at(120).toISOString(),
        endsAt: at(180).toISOString(),
      },
      'owner1',
      T0,
    );
    const before = effectiveOption('ads_new', store, at(60));
    expect(before.enabled).toBe(true);
    expect(before.overrideUpcoming).toBe(true);
    expect(effectiveOption('ads_new', store, at(150)).enabled).toBe(false);
    expect(effectiveOption('ads_new', store, at(180)).enabled).toBe(true);
  });
  it('permanent set clears override; clear_override keeps base', () => {
    let { store } = applyOwnerOptionUpdate(
      {},
      'reviews_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 },
      'o',
      T0,
    );
    ({ store } = applyOwnerOptionUpdate(
      store,
      'reviews_new',
      { enabled: true, mode: 'permanent' },
      'o',
      T0,
    ));
    expect(store.reviews_new.override).toBeNull();
    expect(effectiveOption('reviews_new', store, at(10)).enabled).toBe(true);
    ({ store } = applyOwnerOptionUpdate(
      store,
      'reviews_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 },
      'o',
      T0,
    ));
    ({ store } = applyOwnerOptionUpdate(
      store,
      'reviews_new',
      { enabled: true, mode: 'clear_override' },
      'o',
      T0,
    ));
    expect(effectiveOption('reviews_new', store, at(10)).enabled).toBe(true);
  });
  it('rejects bad windows/durations/keys in Arabic', () => {
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'nope',
        { enabled: true, mode: 'permanent' },
        'o',
        T0,
      ),
    ).toThrow('خيار غير معروف');
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'ads_new',
        { enabled: false, mode: 'timed' },
        'o',
        T0,
      ),
    ).toThrow('حدّد مدة أو وقت نهاية');
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'ads_new',
        { enabled: false, mode: 'timed', durationMinutes: 0 },
        'o',
        T0,
      ),
    ).toThrow('المدة');
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'ads_new',
        {
          enabled: false,
          mode: 'timed',
          startsAt: at(60).toISOString(),
          endsAt: at(30).toISOString(),
        },
        'o',
        T0,
      ),
    ).toThrow('وقت النهاية');
  });
});

describe('owner options — dependencies', () => {
  it('open_requests blocked while orders_new off, own state preserved', () => {
    const { store } = applyOwnerOptionUpdate(
      {},
      'orders_new',
      { enabled: false, mode: 'timed', durationMinutes: 30 },
      'o',
      T0,
    );
    const eff = effectiveOption('open_requests', store, at(5));
    expect(eff.ownEnabled).toBe(true);
    expect(eff.enabled).toBe(false);
    expect(eff.blockedBy).toEqual(['orders_new']);
    expect(effectiveOption('open_requests', store, at(31)).enabled).toBe(true);
  });
});

describe('owner options — server-side enforcement helper', () => {
  it('403 Arabic + code while disabled; passes when enabled/absent', async () => {
    const off = {
      options: { orders_new: { baseEnabled: false, override: null } },
    };
    await expect(
      assertOwnerOptionEnabled(repoOf(off), 'orders_new', T0),
    ).rejects.toMatchObject({
      response: { code: 'OWNER_OPTION_DISABLED', option: 'orders_new' },
    });
    await expect(
      assertOwnerOptionEnabled(repoOf(undefined), 'orders_new', T0),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOptionEnabled(null, 'orders_new', T0),
    ).resolves.toBeUndefined();
  });
  it('payment methods map to their options; unknown method untouched', async () => {
    const off = {
      options: { pay_wallet: { baseEnabled: false, override: null } },
    };
    await expect(
      assertPaymentMethodOptionEnabled(repoOf(off), 'vodafone_cash', T0),
    ).rejects.toBeTruthy();
    await expect(
      assertPaymentMethodOptionEnabled(repoOf(off), 'instapay', T0),
    ).resolves.toBeUndefined();
    await expect(
      assertPaymentMethodOptionEnabled(repoOf(off), 'card', T0),
    ).resolves.toBeUndefined();
    await expect(
      assertPaymentMethodOptionEnabled(repoOf(off), null, T0),
    ).resolves.toBeUndefined();
  });
  it('config read failure falls back to defaults, never crashes ordering', async () => {
    const broken = {
      findOne: (): Promise<{ value: unknown } | null> =>
        Promise.reject(new Error('db down')),
    };
    await expect(
      assertOwnerOptionEnabled(broken, 'orders_new', T0),
    ).resolves.toBeUndefined();
  });
});

describe('owner options — service (owner gate, step-up, audit, news sync)', () => {
  function world(role: string) {
    const configRows = new Map<string, ConfigRow>();
    const audits: AuditRow[] = [];
    const newsCat = { slug: 'news', isActive: false };
    const cfgRepo = {
      findOne: ({ where }: { where: { key: string } }) =>
        Promise.resolve(configRows.get(where.key) ?? null),
      create: (x: ConfigRow) => ({ id: 'cfg-' + x.key, ...x }),
      save: (row: ConfigRow) => {
        configRows.set(row.key, row);
        return Promise.resolve(row);
      },
      update: ({ id }: { id: string }, patch: Partial<ConfigRow>) => {
        for (const row of configRows.values())
          if (row.id === id) Object.assign(row, patch);
        return Promise.resolve();
      },
    };
    const mgr = {
      query: (sql: string, [key]: string[]) => {
        void sql;
        const row = configRows.get(key);
        return Promise.resolve(row ? [{ id: row.id, value: row.value }] : []);
      },
      getRepository: (e: { name?: string }) => {
        if (e?.name === 'AppConfig') return cfgRepo;
        if (e?.name === 'AuditLog')
          return {
            create: (x: AuditRow) => x,
            save: (x: AuditRow) => {
              audits.push(x);
              return Promise.resolve(x);
            },
          };
        if (e?.name === 'Category')
          return {
            findOne: () => Promise.resolve(newsCat),
            save: (x: { slug: string; isActive: boolean }) =>
              Promise.resolve(x),
          };
        throw new Error('unexpected repo ' + e?.name);
      },
    };
    const ds = {
      getRepository: () => ({
        findOne: () =>
          Promise.resolve({
            id: 'u1',
            role,
            email:
              role === 'admin'
                ? 'ahmed99220022@gmail.com'
                : 'user@example.test',
          }),
      }),
      transaction: (fn: (m: typeof mgr) => Promise<unknown>) =>
        Promise.resolve(fn(mgr)),
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: role,
          },
        ]),
    };
    const svc = new OwnerOptionsService(
      cfgRepo as never,
      {} as never,
      {} as never,
      ds as never,
    );
    return { svc, configRows, audits, newsCat };
  }
  const admin = { id: 'u1', sid: 's1', role: 'admin' } as AuthedUser;

  it('owner disables orders for 2h: stored, audited, effective now', async () => {
    const w = world('admin');
    const r = await w.svc.update(
      'orders_new',
      { enabled: false, mode: 'timed', durationMinutes: 120 },
      admin,
    );
    const opt = r.options.find((o) => o.key === 'orders_new')!;
    expect(opt.enabled).toBe(false);
    expect(opt.overrideActive).toBe(true);
    expect(w.audits).toHaveLength(1);
    expect(w.audits[0].action).toBe('owner_option.updated');
    expect(w.audits[0].details.mode).toBe('timed');
    expect(
      w.configRows.get('owner_options')?.value.options?.orders_new.baseEnabled,
    ).toBe(true);
  });
  it('non-owner without grant is refused; unknown key 400', async () => {
    const w = world('customer');
    await expect(
      w.svc.update('orders_new', { enabled: false, mode: 'permanent' }, admin),
    ).rejects.toBeTruthy();
    const w2 = world('admin');
    await expect(
      w2.svc.update('nope', { enabled: false, mode: 'permanent' }, admin),
    ).rejects.toThrow('خيار غير معروف');
  });
  it('permanent news toggle syncs legacy key + category', async () => {
    const w = world('admin');
    await w.svc.update(
      'news_section',
      { enabled: true, mode: 'permanent' },
      admin,
    );
    expect(w.configRows.get('news_visible')?.value).toEqual({ visible: true });
    expect(w.newsCat.isActive).toBe(true);
  });
  it('list presents every registry option with Arabic labels', async () => {
    const w = world('admin');
    const r = await w.svc.list(admin);
    expect(r.options).toHaveLength(OWNER_OPTION_DEFS.length);
    expect(r.options.every((o) => /[\u0600-\u06FF]/.test(o.labelAr))).toBe(
      true,
    );
  });
});

describe('owner options — wiring pins (server-side, not UI-only)', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf-8');
  it('enforcement call sites exist', () => {
    const commerce = read('commerce/commerce.module.ts');
    for (const k of ['orders_new', 'open_requests', 'bookings_new']) {
      expect(commerce).toContain(
        `assertOwnerOptionEnabled(this.config, '${k}')`,
      );
    }
    expect(commerce).toContain(
      'assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod)',
    );
    // roles/permissions audit 2026-12-15: BOTH booking creation paths
    // (createBooking + createServiceBooking) carry bookings_new and
    // the payment-method gate — service bookings must not bypass the
    // owner's disable. Count pins, not mere presence.
    // + joinBookingWaitlist (ADV6 P1-9): the waitlist carries the
    // same bookings_new kill-switch as both creation paths.
    expect(
      commerce.split("assertOwnerOptionEnabled(this.config, 'bookings_new')")
        .length - 1,
    ).toBe(3);
    expect(
      commerce.split(
        'assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod)',
      ).length - 1,
    ).toBe(3);
    expect(read('ops/ops.module.ts')).toContain(
      "assertOwnerOptionEnabled(this.config, 'ads_new')",
    );
    expect(read('ops/ops.module.ts')).toContain('ownerOptions');
    expect(read('reviews/reviews.module.ts')).toContain("'reviews_new'");
    expect(read('auth/auth.module.ts')).toContain("'registration_new'");
    expect(read('app.module.ts')).toContain('OwnerOptionsModule');
    // raw config writes cannot bypass the audited endpoint
    expect(read('admin/admin.module.ts')).toContain('OWNER_OPTIONS_KEY');
  });
  it('frontend owner section with duration controls', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf-8',
    );
    expect(html).toContain('خيارات المالك — تشغيل وإيقاف بمدة');
    expect(html).toContain("apiGet('/admin/owner-options')");
    expect(html).toContain("apiPost('/admin/owner-options/' + key, body)");
    expect(html).toContain('تشغيل لمدة');
    expect(html).toContain('إيقاف لمدة');
    expect(html).toContain('إلغاء المؤقت');
    expect(html).toContain('ooSectionHTML()');
  });
});

describe('owner options — adversarial verify 2026-12-15', () => {
  it('rejects already-expired / past-start / far-future timed windows (no silent no-op)', () => {
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'orders_new',
        {
          enabled: false,
          mode: 'timed',
          startsAt: at(-120).toISOString(),
          endsAt: at(-60).toISOString(),
        },
        'o',
        T0,
      ),
    ).toThrow('عدّى');
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'orders_new',
        {
          enabled: false,
          mode: 'timed',
          startsAt: at(-120).toISOString(),
          durationMinutes: 180,
        },
        'o',
        T0,
      ),
    ).toThrow('الماضي');
    expect(() =>
      applyOwnerOptionUpdate(
        {},
        'orders_new',
        {
          enabled: false,
          mode: 'timed',
          startsAt: at(400 * 24 * 60).toISOString(),
          durationMinutes: 60,
        },
        'o',
        T0,
      ),
    ).toThrow('سنة');
    // small clock skew on start is tolerated and still takes effect
    const { store } = applyOwnerOptionUpdate(
      {},
      'orders_new',
      {
        enabled: false,
        mode: 'timed',
        startsAt: at(-2).toISOString(),
        durationMinutes: 60,
      },
      'o',
      T0,
    );
    expect(effectiveOption('orders_new', store, T0).enabled).toBe(false);
  });
  it('expiry boundary is exact for both timed-disable and timed-enable', () => {
    const off = applyOwnerOptionUpdate(
      {},
      'ads_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 },
      'o',
      T0,
    ).store;
    expect(
      effectiveOption('ads_new', off, new Date(at(60).getTime() - 1)).enabled,
    ).toBe(false);
    expect(effectiveOption('ads_new', off, at(60)).enabled).toBe(true);
    let on = applyOwnerOptionUpdate(
      {},
      'ads_new',
      { enabled: false, mode: 'permanent' },
      'o',
      T0,
    ).store;
    on = applyOwnerOptionUpdate(
      on,
      'ads_new',
      { enabled: true, mode: 'timed', durationMinutes: 60 },
      'o',
      T0,
    ).store;
    expect(
      effectiveOption('ads_new', on, new Date(at(60).getTime() - 1)).enabled,
    ).toBe(true);
    expect(effectiveOption('ads_new', on, at(60)).enabled).toBe(false);
  });
  it('dependency conflict: timed-enable of open_requests cannot beat orders_new off; re-blocks on dependency expiry', () => {
    let { store } = applyOwnerOptionUpdate(
      {},
      'orders_new',
      { enabled: false, mode: 'permanent' },
      'o',
      T0,
    );
    ({ store } = applyOwnerOptionUpdate(
      store,
      'open_requests',
      { enabled: true, mode: 'timed', durationMinutes: 600 },
      'o',
      T0,
    ));
    let eff = effectiveOption('open_requests', store, at(5));
    expect(eff.ownEnabled).toBe(true);
    expect(eff.enabled).toBe(false);
    expect(eff.blockedBy).toEqual(['orders_new']);
    // dependency timed-enabled for 30m: open flows, then re-blocks
    ({ store } = applyOwnerOptionUpdate(
      store,
      'orders_new',
      { enabled: true, mode: 'timed', durationMinutes: 30 },
      'o',
      T0,
    ));
    expect(effectiveOption('open_requests', store, at(10)).enabled).toBe(true);
    eff = effectiveOption('open_requests', store, at(31));
    expect(eff.enabled).toBe(false);
    expect(eff.blockedBy).toEqual(['orders_new']);
  });
  it('every payment-method string maps to exactly its pay_* toggle', async () => {
    expect(PAYMENT_METHOD_OPTION).toEqual({
      cash_on_delivery: 'pay_cash',
      cash_on_site: 'pay_cash',
      vodafone_cash: 'pay_wallet',
      etisalat_cash: 'pay_wallet',
      orange_cash: 'pay_wallet',
      instapay: 'pay_instapay',
      bank_transfer: 'pay_bank',
    });
    for (const [method, key] of Object.entries(PAYMENT_METHOD_OPTION)) {
      const off = {
        options: { [key]: { baseEnabled: false, override: null } },
      };
      await expect(
        assertPaymentMethodOptionEnabled(repoOf(off), method, T0),
      ).rejects.toBeTruthy();
      // a different method stays usable while this one is paused
      const other = Object.keys(PAYMENT_METHOD_OPTION).find(
        (m) => PAYMENT_METHOD_OPTION[m] !== key,
      )!;
      await expect(
        assertPaymentMethodOptionEnabled(repoOf(off), other, T0),
      ).resolves.toBeUndefined();
    }
  });
  it('all 11 toggles enforce through the helper when off, pass when on/absent', async () => {
    expect(OWNER_OPTION_DEFS).toHaveLength(11);
    for (const def of OWNER_OPTION_DEFS) {
      const off = {
        options: { [def.key]: { baseEnabled: false, override: null } },
      };
      await expect(
        assertOwnerOptionEnabled(repoOf(off), def.key, T0),
      ).rejects.toMatchObject({
        response: { code: 'OWNER_OPTION_DISABLED', option: def.key },
      });
      const on = {
        options: {
          [def.key]: { baseEnabled: true, override: null },
          orders_new: { baseEnabled: true, override: null },
        },
      };
      await expect(
        assertOwnerOptionEnabled(repoOf(on), def.key, T0),
      ).resolves.toBeUndefined();
    }
  });
  it('legacy news sync writes the same audit trail and clears a timed override', async () => {
    const audits: AuditRow[] = [];
    let row: ConfigRow & {
      value: {
        options: Record<
          string,
          OptionState & {
            override: { enabled: boolean; startsAt: string; endsAt: string };
          }
        >;
      };
    } = {
      id: 'c1',
      key: 'owner_options',
      value: {
        options: {
          news_section: {
            baseEnabled: false,
            override: {
              enabled: true,
              startsAt: at(-10).toISOString(),
              endsAt: at(600).toISOString(),
            },
          },
        },
      },
    };
    const repo = {
      findOne: () => Promise.resolve(row),
      create: (x: typeof row) => x,
      save: (r: typeof row) => {
        row = r;
        return Promise.resolve(r);
      },
      manager: {
        save: (_e: unknown, r: AuditRow) => {
          audits.push(r);
          return Promise.resolve(r);
        },
      },
    };
    await syncNewsSectionBase(
      repo as unknown as Parameters<typeof syncNewsSectionBase>[0],
      true,
      'owner9',
    );
    expect(row.value.options.news_section).toMatchObject({
      baseEnabled: true,
      override: null,
      updatedBy: 'owner9',
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorId: 'owner9',
      action: 'owner_option.updated',
      resourceId: 'news_section',
    });
    expect(audits[0].details.before!.override.enabled).toBe(true);
    expect(audits[0].details.after.baseEnabled).toBe(true);
    expect(audits[0].details.source).toBe('legacy_news_toggle');
  });
  it('service-bookings path is gated; refunds/settlements/existing-payment paths are not', () => {
    const commerce = fs.readFileSync(
      path.join(__dirname, 'commerce/commerce.module.ts'),
      'utf-8',
    );
    const seg = (from: string, len: number) =>
      commerce.slice(commerce.indexOf(from), commerce.indexOf(from) + len);
    const svcBooking = seg('async createServiceBooking', 10000); // package preamble before gate
    expect(svcBooking).toContain(
      "assertOwnerOptionEnabled(this.config, 'bookings_new')",
    );
    // services-extra guards lengthened the path before the payment gate
    expect(seg('async createServiceBooking', 21000)).toContain(
      'assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod)',
    );
    for (const fn of [
      'async refundOrder',
      'async approveRefund',
      'async vendorRefundSettlement',
      'async confirmPayment(',
      'async confirmRefundReceived',
    ]) {
      const s = seg(fn, 3000);
      expect(s).not.toContain('assertOwnerOptionEnabled');
      expect(s).not.toContain('assertPaymentMethodOptionEnabled');
    }
    // advisory lock serialises first creation (no unique key constraint)
    const mod = fs.readFileSync(
      path.join(__dirname, 'owner-options.module.ts'),
      'utf-8',
    );
    expect(mod).toContain('pg_advisory_xact_lock');
  });
});

describe('owner options — adversarial service gates/audit 2026-12-15', () => {
  function world(role: string) {
    const configRows = new Map<string, ConfigRow>();
    const audits: AuditRow[] = [];
    const newsCat = { slug: 'news', isActive: false };
    const cfgRepo = {
      findOne: ({ where }: { where: { key: string } }) =>
        Promise.resolve(configRows.get(where.key) ?? null),
      create: (x: ConfigRow) => ({ id: 'cfg-' + x.key, ...x }),
      save: (row: ConfigRow) => {
        configRows.set(row.key, row);
        return Promise.resolve(row);
      },
      update: ({ id }: { id: string }, patch: Partial<ConfigRow>) => {
        for (const row of configRows.values())
          if (row.id === id) Object.assign(row, patch);
        return Promise.resolve();
      },
    };
    const mgr = {
      query: (sql: string, [key]: string[]) => {
        if (sql.includes('pg_advisory_xact_lock')) return Promise.resolve([]);
        const row = configRows.get(key);
        return Promise.resolve(row ? [{ id: row.id, value: row.value }] : []);
      },
      getRepository: (e: { name?: string }) => {
        if (e?.name === 'AppConfig') return cfgRepo;
        if (e?.name === 'AuditLog')
          return {
            create: (x: AuditRow) => x,
            save: (x: AuditRow) => {
              audits.push(x);
              return Promise.resolve(x);
            },
          };
        if (e?.name === 'Category')
          return {
            findOne: () => Promise.resolve(newsCat),
            save: (x: { slug: string; isActive: boolean }) =>
              Promise.resolve(x),
          };
        throw new Error('unexpected repo ' + e?.name);
      },
    };
    const ds = {
      getRepository: () => ({
        findOne: () => Promise.resolve({ id: 'u1', role, status: 'active' }),
      }),
      transaction: (fn: (m: typeof mgr) => Promise<unknown>) =>
        Promise.resolve(fn(mgr)),
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: role,
          },
        ]),
    };
    const svc = new OwnerOptionsService(
      cfgRepo as never,
      {} as never,
      {} as never,
      ds as never,
    );
    return { svc, configRows, audits };
  }
  const admin = { id: 'u1', sid: 's1', role: 'admin' } as AuthedUser;

  it.each(['customer', 'vendor', 'courier'])(
    'unauthorized role %s cannot toggle or list; nothing written/audited',
    async (role) => {
      const w = world(role);
      await expect(
        w.svc.update(
          'orders_new',
          { enabled: false, mode: 'permanent' },
          admin,
        ),
      ).rejects.toBeTruthy();
      await expect(w.svc.list(admin)).rejects.toBeTruthy();
      expect(w.audits).toHaveLength(0);
      expect(w.configRows.size).toBe(0);
    },
  );
  it('owner without step-up session is refused before any write/audit', async () => {
    const w = world('admin');
    await expect(
      w.svc.update('orders_new', { enabled: false, mode: 'permanent' }, {
        id: 'u1',
        sid: null,
        role: 'admin',
      } as unknown as AuthedUser),
    ).rejects.toThrow('STEP_UP_REQUIRED');
    expect(w.audits).toHaveLength(0);
    expect(w.configRows.size).toBe(0);
  });
  it('audit is complete and chained: actor, before/after, mode, effectiveAfter, clear_override', async () => {
    const w = world('admin');
    await w.svc.update(
      'pay_cash',
      { enabled: false, mode: 'timed', durationMinutes: 60 },
      admin,
    );
    await w.svc.update(
      'pay_cash',
      { enabled: true, mode: 'clear_override' },
      admin,
    );
    expect(w.audits).toHaveLength(2);
    expect(w.audits[0]).toMatchObject({
      actorId: 'u1',
      action: 'owner_option.updated',
      resourceType: 'owner_option',
      resourceId: 'pay_cash',
    });
    expect(w.audits[0].details.before).toBeNull();
    expect(w.audits[0].details.after.override!.enabled).toBe(false);
    expect(w.audits[0].details.after.updatedBy).toBe('u1');
    expect(w.audits[0].details.effectiveAfter).toBe(false);
    expect(w.audits[1].details.mode).toBe('clear_override');
    expect(w.audits[1].details.before).toEqual(w.audits[0].details.after);
    expect(w.audits[1].details.after.override).toBeNull();
    expect(w.audits[1].details.effectiveAfter).toBe(true);
  });
});
