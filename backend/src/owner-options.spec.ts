// Owner options registry (Ahmed 2026-12-15): on/off + timed override
// with automatic revert, dependencies, safe defaults, server-side
// enforcement helper, service audit/owner gates, frontend pins.
import * as fs from 'fs';
import * as path from 'path';
import {
  OWNER_OPTION_DEFS, applyOwnerOptionUpdate, assertOwnerOptionEnabled,
  assertPaymentMethodOptionEnabled, effectiveOption, parseOwnerOptionsStore,
} from './owner-options';
import { OwnerOptionsService } from './owner-options.module';

const T0 = new Date('2026-12-15T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60000);
const repoOf = (value: unknown) => ({
  findOne: async () => (value === undefined ? null : { value }),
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
    const store = parseOwnerOptionsStore({ options: {
      orders_new: { baseEnabled: false, override: { enabled: 'x' } },
      ads_new: 'garbage',
      unknown_key: { baseEnabled: false },
      reviews_new: { baseEnabled: true, override: { enabled: false, startsAt: 'bad', endsAt: 'bad' } },
    }});
    expect(effectiveOption('orders_new', store, T0).enabled).toBe(false);
    expect(effectiveOption('ads_new', store, T0).enabled).toBe(true);
    expect(effectiveOption('reviews_new', store, T0).enabled).toBe(true);
    expect(parseOwnerOptionsStore(null)).toEqual({});
    expect(parseOwnerOptionsStore({ options: [] })).toEqual({});
  });
});

describe('owner options — timed override & automatic revert', () => {
  it('disable for a duration, then reverts to base on expiry', () => {
    const { store } = applyOwnerOptionUpdate({}, 'orders_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 }, 'owner1', T0);
    expect(effectiveOption('orders_new', store, at(0)).enabled).toBe(false);
    expect(effectiveOption('orders_new', store, at(59)).enabled).toBe(false);
    expect(effectiveOption('orders_new', store, at(60)).enabled).toBe(true); // expiry = revert
    expect(effectiveOption('orders_new', store, at(6000)).source).toBe('base');
  });
  it('enable for a duration over a permanently-off base', () => {
    let { store } = applyOwnerOptionUpdate({}, 'news_section',
      { enabled: false, mode: 'permanent' }, 'owner1', T0);
    ({ store } = applyOwnerOptionUpdate(store, 'news_section',
      { enabled: true, mode: 'timed', durationMinutes: 1440 }, 'owner1', T0));
    expect(effectiveOption('news_section', store, at(10)).enabled).toBe(true);
    expect(effectiveOption('news_section', store, at(1440)).enabled).toBe(false);
  });
  it('scheduled future window does not apply early', () => {
    const { store } = applyOwnerOptionUpdate({}, 'ads_new',
      { enabled: false, mode: 'timed', startsAt: at(120).toISOString(), endsAt: at(180).toISOString() },
      'owner1', T0);
    const before = effectiveOption('ads_new', store, at(60));
    expect(before.enabled).toBe(true);
    expect(before.overrideUpcoming).toBe(true);
    expect(effectiveOption('ads_new', store, at(150)).enabled).toBe(false);
    expect(effectiveOption('ads_new', store, at(180)).enabled).toBe(true);
  });
  it('permanent set clears override; clear_override keeps base', () => {
    let { store } = applyOwnerOptionUpdate({}, 'reviews_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 }, 'o', T0);
    ({ store } = applyOwnerOptionUpdate(store, 'reviews_new',
      { enabled: true, mode: 'permanent' }, 'o', T0));
    expect(store.reviews_new.override).toBeNull();
    expect(effectiveOption('reviews_new', store, at(10)).enabled).toBe(true);
    ({ store } = applyOwnerOptionUpdate(store, 'reviews_new',
      { enabled: false, mode: 'timed', durationMinutes: 60 }, 'o', T0));
    ({ store } = applyOwnerOptionUpdate(store, 'reviews_new',
      { enabled: true, mode: 'clear_override' }, 'o', T0));
    expect(effectiveOption('reviews_new', store, at(10)).enabled).toBe(true);
  });
  it('rejects bad windows/durations/keys in Arabic', () => {
    expect(() => applyOwnerOptionUpdate({}, 'nope', { enabled: true, mode: 'permanent' }, 'o', T0))
      .toThrow('خيار غير معروف');
    expect(() => applyOwnerOptionUpdate({}, 'ads_new', { enabled: false, mode: 'timed' }, 'o', T0))
      .toThrow('حدّد مدة أو وقت نهاية');
    expect(() => applyOwnerOptionUpdate({}, 'ads_new',
      { enabled: false, mode: 'timed', durationMinutes: 0 }, 'o', T0)).toThrow('المدة');
    expect(() => applyOwnerOptionUpdate({}, 'ads_new',
      { enabled: false, mode: 'timed', startsAt: at(60).toISOString(), endsAt: at(30).toISOString() }, 'o', T0))
      .toThrow('وقت النهاية');
  });
});

describe('owner options — dependencies', () => {
  it('open_requests blocked while orders_new off, own state preserved', () => {
    const { store } = applyOwnerOptionUpdate({}, 'orders_new',
      { enabled: false, mode: 'timed', durationMinutes: 30 }, 'o', T0);
    const eff = effectiveOption('open_requests', store, at(5));
    expect(eff.ownEnabled).toBe(true);
    expect(eff.enabled).toBe(false);
    expect(eff.blockedBy).toEqual(['orders_new']);
    expect(effectiveOption('open_requests', store, at(31)).enabled).toBe(true);
  });
});

describe('owner options — server-side enforcement helper', () => {
  it('403 Arabic + code while disabled; passes when enabled/absent', async () => {
    const off = { options: { orders_new: { baseEnabled: false, override: null } } };
    await expect(assertOwnerOptionEnabled(repoOf(off), 'orders_new', T0))
      .rejects.toMatchObject({ response: { code: 'OWNER_OPTION_DISABLED', option: 'orders_new' } });
    await expect(assertOwnerOptionEnabled(repoOf(undefined), 'orders_new', T0)).resolves.toBeUndefined();
    await expect(assertOwnerOptionEnabled(null, 'orders_new', T0)).resolves.toBeUndefined();
  });
  it('payment methods map to their options; unknown method untouched', async () => {
    const off = { options: { pay_wallet: { baseEnabled: false, override: null } } };
    await expect(assertPaymentMethodOptionEnabled(repoOf(off), 'vodafone_cash', T0)).rejects.toBeTruthy();
    await expect(assertPaymentMethodOptionEnabled(repoOf(off), 'instapay', T0)).resolves.toBeUndefined();
    await expect(assertPaymentMethodOptionEnabled(repoOf(off), 'card', T0)).resolves.toBeUndefined();
    await expect(assertPaymentMethodOptionEnabled(repoOf(off), null, T0)).resolves.toBeUndefined();
  });
  it('config read failure falls back to defaults, never crashes ordering', async () => {
    const broken = { findOne: async () => { throw new Error('db down'); } };
    await expect(assertOwnerOptionEnabled(broken, 'orders_new', T0)).resolves.toBeUndefined();
  });
});

describe('owner options — service (owner gate, step-up, audit, news sync)', () => {
  function world(role: string) {
    const configRows = new Map<string, any>();
    const audits: any[] = [];
    const newsCat = { slug: 'news', isActive: false };
    const cfgRepo = {
      findOne: async ({ where }: any) => configRows.get(where.key) ?? null,
      create: (x: any) => ({ id: 'cfg-' + x.key, ...x }),
      save: async (row: any) => { configRows.set(row.key, row); return row; },
      update: async ({ id }: any, patch: any) => {
        for (const row of configRows.values()) if (row.id === id) Object.assign(row, patch);
      },
    };
    const mgr = {
      query: async (_sql: string, [key]: string[]) => {
        const row = configRows.get(key);
        return row ? [{ id: row.id, value: row.value }] : [];
      },
      getRepository: (e: any) => {
        if (e?.name === 'AppConfig') return cfgRepo;
        if (e?.name === 'AuditLog') return { create: (x: any) => x, save: async (x: any) => { audits.push(x); return x; } };
        if (e?.name === 'Category') return {
          findOne: async () => newsCat,
          save: async (x: any) => x,
        };
        throw new Error('unexpected repo ' + e?.name);
      },
    };
    const ds: any = {
      getRepository: () => ({ findOne: async () => ({ id: 'u1', role }) }),
      transaction: async (fn: any) => fn(mgr),
      query: async () => [{ authTimeAt: new Date(), stepUpRequired: false, revokedAt: null, expiresAt: null, createdAt: new Date(), lastUsedAt: new Date(), userRole: role }],
    };
    const svc = new OwnerOptionsService(cfgRepo as any, {} as any, {} as any, ds);
    return { svc, configRows, audits, newsCat };
  }
  const admin: any = { id: 'u1', sid: 's1', role: 'admin' };

  it('owner disables orders for 2h: stored, audited, effective now', async () => {
    const w = world('admin');
    const r = await w.svc.update('orders_new',
      { enabled: false, mode: 'timed', durationMinutes: 120 } as any, admin);
    const opt = r.options.find((o: any) => o.key === 'orders_new')!;
    expect(opt.enabled).toBe(false);
    expect(opt.overrideActive).toBe(true);
    expect(w.audits).toHaveLength(1);
    expect(w.audits[0].action).toBe('owner_option.updated');
    expect(w.audits[0].details.mode).toBe('timed');
    expect(w.configRows.get('owner_options').value.options.orders_new.baseEnabled).toBe(true);
  });
  it('non-owner without grant is refused; unknown key 400', async () => {
    const w = world('customer');
    await expect(w.svc.update('orders_new', { enabled: false, mode: 'permanent' } as any, admin))
      .rejects.toBeTruthy();
    const w2 = world('admin');
    await expect(w2.svc.update('nope', { enabled: false, mode: 'permanent' } as any, admin))
      .rejects.toThrow('خيار غير معروف');
  });
  it('permanent news toggle syncs legacy key + category', async () => {
    const w = world('admin');
    await w.svc.update('news_section', { enabled: true, mode: 'permanent' } as any, admin);
    expect(w.configRows.get('news_visible').value).toEqual({ visible: true });
    expect(w.newsCat.isActive).toBe(true);
  });
  it('list presents every registry option with Arabic labels', async () => {
    const w = world('admin');
    const r = await w.svc.list(admin);
    expect(r.options).toHaveLength(OWNER_OPTION_DEFS.length);
    expect(r.options.every((o: any) => /[\u0600-\u06FF]/.test(o.labelAr))).toBe(true);
  });
});

describe('owner options — wiring pins (server-side, not UI-only)', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf-8');
  it('enforcement call sites exist', () => {
    const commerce = read('commerce/commerce.module.ts');
    for (const k of ['orders_new', 'open_requests', 'bookings_new']) {
      expect(commerce).toContain(`assertOwnerOptionEnabled(this.config, '${k}')`);
    }
    expect(commerce).toContain('assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod)');
    // roles/permissions audit 2026-12-15: BOTH booking creation paths
    // (createBooking + createServiceBooking) carry bookings_new and
    // the payment-method gate — service bookings must not bypass the
    // owner's disable. Count pins, not mere presence.
    expect(commerce.split("assertOwnerOptionEnabled(this.config, 'bookings_new')").length - 1).toBe(2);
    expect(commerce.split('assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod)').length - 1).toBe(3);
    expect(read('ops/ops.module.ts')).toContain("assertOwnerOptionEnabled(this.config, 'ads_new')");
    expect(read('ops/ops.module.ts')).toContain('ownerOptions');
    expect(read('reviews/reviews.module.ts')).toContain("'reviews_new'");
    expect(read('auth/auth.module.ts')).toContain("'registration_new'");
    expect(read('app.module.ts')).toContain('OwnerOptionsModule');
    // raw config writes cannot bypass the audited endpoint
    expect(read('admin/admin.module.ts')).toContain('OWNER_OPTIONS_KEY');
  });
  it('frontend owner section with duration controls', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');
    expect(html).toContain('خيارات المالك — تشغيل وإيقاف بمدة');
    expect(html).toContain("apiGet('/admin/owner-options')");
    expect(html).toContain("apiPost('/admin/owner-options/' + key, body)");
    expect(html).toContain('تشغيل لمدة');
    expect(html).toContain('إيقاف لمدة');
    expect(html).toContain('إلغاء المؤقت');
    expect(html).toContain('ooSectionHTML()');
  });
});
