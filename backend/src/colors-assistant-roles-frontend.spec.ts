// ChatGPT all-screens REVISE (batchD sheets 01-70, 2026-12-16):
// saturated category headers/placeholders, assistant role identity
// (sheets 64-70), duplicate offline/no-permission notices (61-62).
// Assistant session-role identity itself landed in 54b306e (merged
// 9c9f3f7); this pins the remaining gaps: neutral shared components,
// selected activity in context, permission-filtered employee chips,
// and one-notice-only behaviour.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('shared calm components: neutral surface, accent chip only', () => {
  it('no full-bleed category/activity/product gradient headers remain', () => {
    expect(HTML).not.toContain("linear-gradient(140deg,'+");
    expect(HTML).not.toContain('filter:saturate(.72)');
    for (const cls of [
      '.cat-band{',
      '.cat-hero{',
      '.biz-band{',
      '.prod-img{',
    ]) {
      const rule = HTML.slice(
        HTML.indexOf(cls),
        HTML.indexOf('}', HTML.indexOf(cls)),
      );
      expect(rule).toContain('var(--dn-accent');
      expect(rule).not.toMatch(/background:linear-gradient\(140deg,#/);
    }
  });
  it('category accents are the calm indigo/slate family, no saturated identity colors', () => {
    const cats = slice("id:'sports'", "id:'outings'");
    const colors = [...cats.matchAll(/color:'(#[0-9a-f]{6})'/g)].map(
      (m) => m[1],
    );
    expect(colors.length).toBeGreaterThanOrEqual(18);
    const allowed = new Set([
      '#0f766e',
      '#c65d4e',
      '#7c6aae',
      '#4f46e5',
      '#8a6d3b',
      '#5b5ea6',
      '#475569',
      '#4338ca',
      '#6d5ba8',
      '#b56576',
      '#38618c',
      '#4a5a6a',
      '#4b3ca3',
      '#5f7290',
      '#6b639e',
    ]);
    for (const c of colors) expect(allowed.has(c)).toBe(true);
    // classified must not use semantic alert red as identity
    expect(cats).not.toContain("color:'#a44a4a'");
    expect(HTML).not.toContain('#a41366');
  });
});

interface AsstSession {
  account: { status: string } | null;
  meRole?: string;
  meVendorIds?: string[];
  currentCustomerId?: string;
  meTeamMemberships?: { vendorId: string; effectiveStatus: string }[];
  businesses?: { id: string; ownerId: string; cat: string; name: string }[];
}

interface AsstSandbox extends vm.Context {
  console: Console;
  role: string;
  vendorTab: string;
  mineTab: string;
  view: { page: string };
  vendorStaff: null;
  VENDOR_BIZ: string;
  esc: (s: unknown) => string;
  escJs: (s: string) => string;
  dnIsEn: () => boolean;
  teamCan: (perm?: string) => boolean;
  teamCanAnyProduct: () => boolean;
  document: { getElementById: () => null };
  S: AsstSession;
  accountActive: () => boolean;
  EMP_SESSION: boolean;
  actingAs: null;
  isTeamEmployeeOf: () => boolean;
  isScopedEmployeeOf: () => boolean;
  asstContextLine?: () => string;
  asstChips?: () => string;
  asstRole?: () => string;
}

interface AsstContext extends AsstSandbox {
  asstContextLine: () => string;
  asstChips: () => string;
  asstRole: () => string;
}

describe('assistant: selected activity + permission-filtered chips', () => {
  const SRC = slice('function asstEn()', 'function openAssistant(){');
  function ctxFor(
    sess: AsstSession,
    over: Partial<AsstSandbox> = {},
  ): AsstContext {
    const ctx: AsstSandbox = {
      console,
      role: 'customer',
      vendorTab: 'products',
      mineTab: 'orders',
      view: { page: 'home' },
      vendorStaff: null,
      VENDOR_BIZ: '',
      esc: (s: unknown) => String(s),
      escJs: (s: string) => String(s).replace(/'/g, "\\'"),
      dnIsEn: () => false,
      teamCan: () => false,
      teamCanAnyProduct: () => false,
      document: { getElementById: () => null },
      S: sess,
      accountActive: () => !!(sess && sess.account),
      EMP_SESSION: false,
      actingAs: null,
      isTeamEmployeeOf: () => false,
      isScopedEmployeeOf: () => false,
      ...over,
    };
    vm.createContext(ctx);
    vm.runInContext(SRC, ctx);
    if (!ctx.asstContextLine || !ctx.asstChips || !ctx.asstRole) {
      throw new Error('assistant frontend functions not found');
    }
    return ctx as AsstContext;
  }
  const acct = { status: 'active' };
  it('vendor context names the selected activity (multi-activity switch)', () => {
    const sess = {
      account: acct,
      meRole: 'vendor',
      meVendorIds: ['b1', 'b2'],
      currentCustomerId: 'u1',
      businesses: [
        { id: 'b1', ownerId: 'u1', cat: 'food', name: 'مطعم النور' },
        { id: 'b2', ownerId: 'u1', cat: 'grocery', name: 'سوبر ماركت الخير' },
      ],
    };
    expect(
      ctxFor(sess, { VENDOR_BIZ: 'b2', role: 'vendor' }).asstContextLine(),
    ).toContain('سوبر ماركت الخير');
    const en = ctxFor(sess, {
      VENDOR_BIZ: 'b1',
      role: 'vendor',
      dnIsEn: () => true,
    });
    expect(en.asstContextLine()).toContain('Business owner');
    expect(en.asstContextLine()).toContain('مطعم النور');
    expect(en.asstContextLine()).not.toContain('Customer');
  });
  it('employee chips only offer permitted work; guest EN is guest', () => {
    const sess = {
      account: acct,
      meRole: 'customer',
      meTeamMemberships: [{ vendorId: 'b1', effectiveStatus: 'active' }],
      businesses: [
        { id: 'b1', ownerId: 'u9', cat: 'food', name: 'مطعم النور' },
      ],
    };
    const none = ctxFor(sess);
    expect(none.asstChips()).not.toContain('الطلبات الجديدة');
    expect(none.asstChips()).not.toContain('أأكد إيصال');
    expect(none.asstContextLine()).toContain('مطعم النور');
    const some = ctxFor(sess, { teamCan: (p: string) => p === 'viewOrders' });
    expect(some.asstChips()).toContain('الطلبات الجديدة');
    expect(some.asstChips()).not.toContain('أأكد إيصال');
    const guest = ctxFor({ account: null }, { dnIsEn: () => true });
    expect(guest.asstRole()).toBe('guest');
    expect(guest.asstContextLine()).toContain('guest');
    expect(guest.asstContextLine()).not.toContain('signed in as: Customer');
  });
});

describe('duplicate notices consolidated', () => {
  it('toast dedupes identical visible message; offline shows one banner, no twin toast', () => {
    const toast = slice('function toast(msg, err){', 'function toastSticky');
    expect(toast).toContain("getAttribute('data-msg-key') === _key");
    expect(HTML).toContain(
      "window.addEventListener('offline', function(){ dnOfflineBanner(true); });",
    );
    expect(HTML).not.toContain(
      "toast('انقطع الاتصال بالإنترنت — البيانات المعروضة قد لا تكون محدّثة.', true)",
    );
    const stale = slice(
      'function dnShowStaleBanner(){',
      'function dnHideStaleBanner',
    );
    expect(stale).toContain('navigator.onLine === false');
  });
});
