// batchC/batchD all-screens capture at main 5559508 (2026-12-16):
// (1) assistant said «عميل»/Customer for every role — asstRole read the
//     panel-view var `role` (defaults 'customer', set only on panel
//     entry) instead of the signed-in session;
// (2) owner wallet unreachable — w4OwnerWalletHTML was only called from
//     the overridden old adminSubs;
// (3) owner subs tab wedged the renderer — w4SubRow fired a commission
//     fetch for EVERY business on EVERY render with no in-flight
//     dedupe, and each resolve called render(), whose rows fired fresh
//     fetches for every still-pending vendor: a fetch/render storm.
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

describe('assistant role from the real session, not the panel-view var', () => {
  const SRC = slice('function asstEn()', 'function openAssistant(){');
  type Session = {
    account: { status: string } | null;
    meRole?: string;
    meVendorIds?: string[];
    currentCustomerId?: string;
    businesses?: { id: string; ownerId: string; cat: string }[];
    meTeamMemberships?: { vendorId: string; effectiveStatus: string }[];
    meCourier?: { id: string };
    meEmployee?: { id: string };
    isOwner?: boolean;
  };
  type AsstSandbox = {
    console: Console;
    role: string;
    vendorTab: string;
    mineTab: string;
    view: { page: string };
    vendorStaff: null;
    VENDOR_BIZ: string;
    esc: (s: string | number | null | undefined) => string;
    escJs: (s: string) => string;
    dnIsEn: () => boolean;
    teamCan: () => boolean;
    teamCanAnyProduct: () => boolean;
    document: { getElementById: () => null };
    S: Session;
    accountActive: () => boolean;
    EMP_SESSION: boolean;
    actingAs: string | null;
    isTeamEmployeeOf: () => boolean;
    isScopedEmployeeOf: () => boolean;
  };
  type AsstCtx = AsstSandbox & {
    asstRole: () => string;
    asstContextLine: () => string;
    asstRoleLabel: () => string;
    asstChips: () => string;
  };
  function ctxFor(sess: Session, over: Partial<AsstSandbox> = {}): AsstCtx {
    const sandbox: AsstSandbox = {
      console,
      // opened from Home, exactly like the batchD capture
      role: 'customer',
      vendorTab: 'products',
      mineTab: 'orders',
      view: { page: 'home' },
      vendorStaff: null,
      VENDOR_BIZ: '',
      esc: (s: string | number | null | undefined) => String(s ?? ''),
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
    const ctx = vm.createContext(sandbox);
    vm.runInContext(SRC, ctx);
    return sandbox as AsstCtx;
  }
  const acct = { status: 'active' };
  it('guest / customer / vendor / employee / courier / company / owner', () => {
    expect(ctxFor({ account: null }).asstRole()).toBe('guest');
    expect(ctxFor({ account: null }).asstContextLine()).toContain('زائر');
    expect(ctxFor({ account: acct, meRole: 'customer' }).asstRole()).toBe(
      'customer',
    );
    expect(
      ctxFor({
        account: acct,
        meRole: 'vendor',
        meVendorIds: ['b1'],
        currentCustomerId: 'u1',
        businesses: [{ id: 'b1', ownerId: 'u1', cat: 'food' }],
      }).asstRole(),
    ).toBe('vendor');
    // vendor team employee: account role stays 'customer' server-side
    expect(
      ctxFor({
        account: acct,
        meRole: 'customer',
        meTeamMemberships: [{ vendorId: 'b1', effectiveStatus: 'active' }],
      }).asstRole(),
    ).toBe('employee');
    expect(
      ctxFor({
        account: acct,
        meRole: 'courier',
        meCourier: { id: 'c1' },
      }).asstRole(),
    ).toBe('courier');
    // delivery company = transport-activity owner account
    const company = ctxFor({
      account: acct,
      meRole: 'vendor',
      meVendorIds: ['b9'],
      currentCustomerId: 'u9',
      businesses: [{ id: 'b9', ownerId: 'u9', cat: 'transport' }],
    });
    expect(company.asstRole()).toBe('company');
    expect(company.asstRoleLabel()).toBe('شركة توصيل');
    expect(company.asstChips()).toContain('مندوب لشركتي');
    const owner = ctxFor({ account: acct, meRole: 'admin', isOwner: true });
    expect(owner.asstRole()).toBe('admin');
    expect(owner.asstContextLine()).toContain('مالك المنصة');
    expect(owner.asstContextLine()).not.toContain('عميل');
  });
  it('platform employee and owner-impersonating-employee are staff, not owner/customer', () => {
    expect(
      ctxFor({
        account: acct,
        meRole: 'customer',
        meEmployee: { id: 'e1' },
      }).asstRole(),
    ).toBe('staff');
    expect(
      ctxFor(
        { account: acct, meRole: 'admin', isOwner: true },
        { actingAs: 'e1' },
      ).asstRole(),
    ).toBe('staff');
  });
  it('EN labels follow the session role', () => {
    const owner = ctxFor(
      { account: acct, meRole: 'admin', isOwner: true },
      { dnIsEn: () => true },
    );
    expect(owner.asstContextLine()).toContain('Platform owner');
    expect(owner.asstContextLine()).not.toContain('Customer');
    const guest = ctxFor({ account: null }, { dnIsEn: () => true });
    expect(guest.asstContextLine()).toContain('guest');
    expect(guest.asstChips()).toContain('create an account');
  });
});

describe('owner wallet wired into the current subs tab', () => {
  it('current adminSubs renders the wallet behind subscriptions.manage', () => {
    const current = slice(
      'adminSubs = function(){\n  if(!W4.subsLoaded',
      'function w4CreatePlan()',
    );
    expect(current).toContain('w4OwnerWalletHTML()');
    expect(current).toContain("hasCode('subscriptions.manage')");
    expect(current).toContain('id="owner-wallet"');
  });
});

describe('subs wedge: commission/statement loaders dedupe + negative-cache', () => {
  const COMM = slice('var W2_VENDOR_COMM = {};', 'function w2VendorCommHTML');
  const STMTS = slice(
    'var W2_VENDOR_COMM_STATEMENTS = {};',
    '/* نافذة دفع العمولة',
  );
  type LoaderSandbox = {
    console: Console;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
    apiGet: (url: string) => Promise<unknown>;
    bizOf: () => null;
    revNormModel: (m: string | null | undefined) => string;
    bizCommRate: () => number;
    S: { subs: Record<string, never> };
    adminTab: string;
    render: () => undefined;
  };
  type LoaderCtx = LoaderSandbox & {
    w2LoadVendorCommission: (id: string) => Promise<{ owed: number } | null>;
    w2LoadVendorCommStatements: (id: string) => Promise<unknown>;
  };
  function loaderCtx(apiGet: (url: string) => Promise<unknown>): LoaderCtx {
    const sandbox: LoaderSandbox = {
      console,
      setTimeout,
      clearTimeout,
      apiGet,
      bizOf: () => null,
      revNormModel: (m: string | null | undefined) => m || 'both',
      bizCommRate: () => 5,
      S: { subs: {} },
      adminTab: 'subs',
      render: () => undefined,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(COMM + STMTS, ctx);
    return sandbox as LoaderCtx;
  }
  it('20 concurrent commission loads for one vendor = 1 request', async () => {
    let calls = 0;
    const ctx = loaderCtx(() => {
      calls++;
      return new Promise((r) => setTimeout(() => r({ owed: 10 }), 20));
    });
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => ctx.w2LoadVendorCommission('b1')),
    );
    expect(calls).toBe(1);
    expect(rs.every((r) => r?.owed === 10)).toBe(true);
    // fresh cache: still no new request
    await ctx.w2LoadVendorCommission('b1');
    expect(calls).toBe(1);
  });
  it('failed commission load is negative-cached, not retried per render', async () => {
    let calls = 0;
    const ctx = loaderCtx(() => {
      calls++;
      return Promise.reject(new Error('429'));
    });
    expect(await ctx.w2LoadVendorCommission('b2')).toBeNull();
    expect(await ctx.w2LoadVendorCommission('b2')).toBeNull();
    expect(await ctx.w2LoadVendorCommission('b2')).toBeNull();
    expect(calls).toBe(1);
  });
  it('20 concurrent statement loads for one vendor = 1 request', async () => {
    let calls = 0;
    const ctx = loaderCtx(() => {
      calls++;
      return new Promise((r) => setTimeout(() => r([]), 20));
    });
    await Promise.all(
      Array.from({ length: 20 }, () => ctx.w2LoadVendorCommStatements('b1')),
    );
    expect(calls).toBe(1);
  });
  it('row fetches commission only for commission-model vendors, renders coalesced', () => {
    const row = slice('function w4SubRow(b){', 'adminSubs = function(){');
    expect(row).toContain('if(revHasComm(w2Model)){');
    expect(row).toContain('w2ScheduleSubsRender()');
    expect(row).not.toContain('if(!_w2hadComm && _d){ try{ render(); }');
  });
});
