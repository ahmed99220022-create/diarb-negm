// خيارات موظفين التاجر حسب نشاطه + مدد مؤقتة (واجهة فقط).
// فحص سلوك مستخرج من frontend/index.html الفعلي — بلا DB/HTTP:
// تصفية الصلاحيات على قسم النشاط، بريسيت الأدوار، مودال المدة
// وملخصه ونداءات الـAPI، حبة النافذة وإنهاؤها، الدعوات المعلّقة
// بحالاتها، وإعادة المزامنة من الخادم عند الخطأ قبل الرسم.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}
function slice(begin: string, end: string): string {
  const i = html.indexOf(begin);
  const j = html.indexOf(end, i);
  if (i < 0 || j < 0) throw new Error(`markers not found: ${begin}..${end}`);
  return html.slice(i, j + end.length);
}

const TEAM_PERMS_SRC = extract(/var TEAM_PERMS = \[[\s\S]*?\n\];/);
const OPTIONS_SRC = slice('/* TEAM-OPTIONS-BEGIN', '/* TEAM-OPTIONS-END */');
const TAB_SRC = slice('/* TEAM-TAB-BEGIN', '/* TEAM-TAB-END */');
const PENDING_SRC = slice('/* TEAM-PENDING-BEGIN', '/* TEAM-PENDING-END */');
const TEAM_PERM_ON_SRC = extract(/function teamPermOn\(m, key\)\{[\s\S]*?\n\}/);
const W4_TEAM_PERM_SRC = extract(/var W4_TEAM_PERM = \{[\s\S]*?\n\};/);
const FMT_CAIRO_SRC = extract(/function w3FmtCairo\(iso\)\{[\s\S]*?\n\}/);
const FMT_CAIRO_DATE_SRC = extract(
  /function w3FmtCairoDate\(iso\)\{[\s\S]*?\n\}/,
);

type PermMeta = {
  key: string;
  code: string;
  group: string;
  cats: string[];
  sensitive?: boolean;
  label?: string;
};
type PermWindow = {
  id?: string;
  code?: string | null;
  effect?: string;
  startsAt?: string;
  endsAt?: string;
};
type Member = {
  id?: string;
  name?: string;
  role?: string;
  active?: boolean;
  created?: string;
  perms?: Record<string, boolean>;
  codes?: string[];
  server?: { permissions: string[] };
  permissionWindows?: PermWindow[];
  effectivePermissions?: string[] | null;
  effectiveStatus?: string | null;
  permissions?: string[];
};
type Biz = { id: string; cat: string; ownerId?: string; name?: string };
type El = {
  value?: string;
  checked?: boolean;
  textContent?: string;
  disabled?: boolean;
};
type ApiBody = Record<string, unknown> & {
  permissions?: string[];
  permissionWindows?: PermWindow[];
  code?: string | null;
  effect?: string;
  name?: string;
};
type Calls = {
  toast: Array<{ msg: string; err?: boolean }>;
  render: number;
  apiGet: string[];
  apiPost: Array<{ p: string; body: ApiBody }>;
  apiPatch: Array<{ p: string; body: ApiBody }>;
  apiDelete: string[];
  dnCreatePost: Array<{ p: string; body: ApiBody }>;
  sync: string[];
  modal: string[];
  closeModal: number;
  w4Err: unknown[];
  order: string[];
};
type W4State = {
  team: Record<string, unknown>;
  teamLoaded: Record<string, number>;
};
type I1State = {
  pending: Record<string, unknown[]>;
  pendingAt: Record<string, number>;
  pendingState: Record<string, string>;
  pendingBusy: Record<string, unknown>;
};
type EnvDefaults = {
  esc: (s: unknown) => string;
  escJs: (s: unknown) => string;
  icon: () => string;
  toast: (msg: string, err?: boolean) => void;
  render: () => void;
  confirm: () => boolean;
  dnConfirm: (msg?: unknown) => Promise<boolean>;
  dnPrompt: (msg?: unknown, def?: unknown) => Promise<string | null>;
  document: {
    getElementById: (id: string) => El | null;
    querySelector: (sel: string) => El | null;
    __els?: Record<string, El>;
  };
  apiGet: (p: string) => Promise<unknown>;
  apiPost: (p: string, body: ApiBody) => Promise<unknown>;
  apiPatch: (p: string, body: ApiBody) => Promise<unknown>;
  apiDelete: (p: string) => Promise<unknown>;
  dnCreatePost: (p: string, body: ApiBody) => Promise<unknown>;
  w4Err: (e: unknown) => void;
  w4SyncTeam: (bizId: string) => Promise<unknown[]>;
  guardVendorOwner: () => boolean;
  teamOf: () => Member[];
  teamMemberOf: (biz: string, id: string) => Member | null;
  bizOf: () => Biz | null;
  catOf: (id: string) => { id: string; name: string };
  roleLabelAr: (r: string) => string;
  isTeamEmployeeOf: () => boolean;
  W4: W4State;
  S: { currentCustomerId: string; vendorTeams: Record<string, unknown> };
  VENDOR_BIZ: string;
  i1PendingInvitationsHTML: () => string;
  openModal: (h: string) => void;
  closeModal: () => void;
  I1: I1State;
};
type Overrides = {
  els?: Record<string, El>;
  query?: Record<string, El>;
  team?: Member[];
  biz?: Biz | null;
  bizId?: string;
  W4?: W4State;
  I1?: I1State;
  env?: Partial<EnvDefaults>;
};
type TeamApi = {
  TEAM_PERMS: PermMeta[];
  TEAM_PERM_GROUPS: Array<{ id: string }>;
  TEAM_ROLE_PRESETS: unknown;
  TEAM_UI: {
    teamError: Record<string, boolean>;
    busy: Record<string, boolean>;
    invitePerms: Record<string, boolean> | null;
    inviteError: string;
    inviteDraft: unknown;
    optionsCatalogue: Record<string, unknown>;
  };
  W4_TEAM_PERM: Record<string, string[]>;
  teamPermMeta: unknown;
  teamPermCode: unknown;
  teamKeyForCode: (code: string) => string;
  teamPermRelevant: unknown;
  teamRelevantPerms: (cat: string) => PermMeta[];
  teamPresetKeys: (role: string, cat: string) => string[];
  teamWindowsOf: unknown;
  teamWindowState: (w: PermWindow) => string;
  teamRegisterServerPerm: unknown;
  teamLabelForCode: (code: string) => string;
  teamAllPermMetas: unknown;
  teamNextBoundaryMs: (
    rows: Array<{ permissionWindows: PermWindow[] }>,
    now: number,
  ) => number;
  teamScheduleBoundaryResync: (
    rows: Array<{ permissionWindows: PermWindow[] }>,
    cb: () => void,
    opts: {
      nowMs: number;
      setTimeoutFn: (fn: () => void, ms: number) => number;
      clearTimeoutFn: () => void;
    },
  ) => number;
  teamInviteConsentHTML: (inv: unknown) => string;
  teamPermanentCodes: unknown;
  teamEffectiveCodes: (m: Member) => string[];
  teamEffectiveOn: (m: Member, key: string) => boolean;
  teamEffectiveStatus: (m: Member) => string;
  teamCairoWallToISO: (v: string) => string | null;
  teamDurationEndsAt: (preset: string, custom: string, now: Date) => string;
  teamWindowSummaryText: (
    name: string,
    label: string | null,
    effect: string,
    endsAt: string,
    whole: boolean,
  ) => string;
  teamTemporaryBannerText: (m: Member) => string;
  teamBizRelevantPerms: (biz: Biz) => PermMeta[];
  vendorTeamTab: (biz: Biz) => string;
  addTeamMember: () => unknown;
  removeTeamMember: unknown;
  setTeamPerm: (id: string, key: string, on: boolean) => unknown;
  teamInviteDraft: unknown;
  teamInviteDraftSave: unknown;
  teamInviteChannelError: unknown;
  toggleTeamMember: unknown;
  applyTeamMemberPreset: (id: string, preset: string) => unknown;
  applyTeamInvitePreset: unknown;
  openTeamWindowModal: (id: string, key: string) => unknown;
  saveTeamWindow: () => unknown;
  endTeamWindow: (id: string, wid: string) => unknown;
  i1PendingInvitationsHTML: (bizId: string) => string;
  i1CancelInvitation: (bizId: string, id: string) => unknown;
  getCtx: () => unknown;
};
const scalarText = (s: unknown): string =>
  typeof s === 'string' || typeof s === 'number' || typeof s === 'boolean'
    ? String(s)
    : '';
const esc = (s: unknown) =>
  scalarText(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const escJs = (s: unknown) =>
  esc(scalarText(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"));

function makeEnv(
  overrides: Overrides = {},
): TeamApi & { calls: Calls; env: EnvDefaults } {
  const calls: Calls = {
    toast: [],
    render: 0,
    apiGet: [],
    apiPost: [],
    apiPatch: [],
    apiDelete: [],
    dnCreatePost: [],
    sync: [],
    modal: [],
    closeModal: 0,
    w4Err: [],
    order: [],
  };
  const els: Record<string, El> = overrides.els || {};
  const defaults: EnvDefaults = {
    esc,
    escJs,
    icon: () => '<svg></svg>',
    toast: (msg: string, err?: boolean) => {
      calls.toast.push({ msg, err });
    },
    render: () => {
      calls.render++;
      calls.order.push('render');
    },
    confirm: () => true,
    dnConfirm: () => Promise.resolve(true),
    dnPrompt: () => Promise.resolve(''),
    document: {
      getElementById: (id: string) => els[id] || null,
      querySelector: (sel: string) => (overrides.query || {})[sel] || null,
    },
    apiGet: (p: string) => {
      calls.apiGet.push(p);
      return Promise.reject(new Error('no catalogue'));
    },
    apiPost: (p: string, body: ApiBody) => {
      calls.apiPost.push({ p, body });
      return Promise.resolve({});
    },
    apiPatch: (p: string, body: ApiBody) => {
      calls.apiPatch.push({ p, body });
      return Promise.resolve({});
    },
    apiDelete: (p: string) => {
      calls.apiDelete.push(p);
      return Promise.resolve({});
    },
    dnCreatePost: (p: string, body: ApiBody) => {
      calls.dnCreatePost.push({ p, body });
      return Promise.resolve({});
    },
    w4Err: (e: unknown) => {
      calls.w4Err.push(e);
      calls.order.push('w4Err');
    },
    w4SyncTeam: (bizId: string) => {
      calls.sync.push(bizId);
      calls.order.push('sync');
      return Promise.resolve([]);
    },
    guardVendorOwner: () => false,
    teamOf: () => overrides.team || [],
    teamMemberOf: (biz: string, id: string) => {
      void biz;
      return (overrides.team || []).find((m) => m.id === id) || null;
    },
    bizOf: () => overrides.biz || null,
    catOf: (id: string) => ({ id, name: 'قسم ' + id }),
    roleLabelAr: (r: string) =>
      (
        ({
          staff: 'موظف',
          manager: 'مدير',
          cashier: 'كاشير',
          receptionist: 'موظف استقبال',
        }) as Record<string, string>
      )[r] || 'موظف',
    isTeamEmployeeOf: () => false,
    W4: overrides.W4 || { team: {}, teamLoaded: {} },
    S: { currentCustomerId: 'owner-1', vendorTeams: {} },
    VENDOR_BIZ: overrides.bizId || 'biz-1',
    i1PendingInvitationsHTML: () =>
      '<section data-pending-marker="1">دعوات</section>',
    openModal: (h: string) => {
      calls.modal.push(h);
    },
    closeModal: () => {
      calls.closeModal++;
    },
    I1: overrides.I1 || {
      pending: {},
      pendingAt: {},
      pendingState: {},
      pendingBusy: {},
    },
  };
  const env = { ...defaults, ...overrides.env };
  const names = Object.keys(env);
  const body = `
    ${FMT_CAIRO_SRC}
    ${FMT_CAIRO_DATE_SRC}
    ${TEAM_PERMS_SRC}
    ${OPTIONS_SRC}
    ${TEAM_PERM_ON_SRC}
    ${W4_TEAM_PERM_SRC}
    var vendorTeamTab, addTeamMember, removeTeamMember, setTeamPerm, toggleTeamMember;
    ${TAB_SRC}
    ${PENDING_SRC}
    return {
      TEAM_PERMS, TEAM_PERM_GROUPS, TEAM_ROLE_PRESETS, TEAM_UI, W4_TEAM_PERM,
      teamPermMeta, teamPermCode, teamKeyForCode, teamPermRelevant,
      teamRelevantPerms, teamPresetKeys, teamWindowsOf, teamWindowState,
      teamRegisterServerPerm, teamLabelForCode, teamAllPermMetas,
      teamNextBoundaryMs, teamScheduleBoundaryResync, teamInviteConsentHTML,
      teamPermanentCodes, teamEffectiveCodes, teamEffectiveOn,
      teamEffectiveStatus, teamCairoWallToISO, teamDurationEndsAt,
      teamWindowSummaryText, teamTemporaryBannerText, teamBizRelevantPerms,
      vendorTeamTab, addTeamMember, removeTeamMember, setTeamPerm,
      teamInviteDraft, teamInviteDraftSave, teamInviteChannelError,
      toggleTeamMember, applyTeamMemberPreset, applyTeamInvitePreset,
      openTeamWindowModal, saveTeamWindow, endTeamWindow,
      i1PendingInvitationsHTML, i1CancelInvitation,
      getCtx: function(){ return TEAM_WINDOW_CTX; },
    };`;
  const factory = vm.compileFunction(body, names) as unknown as (
    ...args: unknown[]
  ) => TeamApi;
  const api = factory(...names.map((n) => env[n as keyof EnvDefaults]));
  return { ...api, calls, env };
}

const future = (ms: number) => new Date(Date.now() + ms).toISOString();

describe('بيانات الصلاحيات والمجموعات والأقسام', () => {
  const e = makeEnv();
  it('١٨ صلاحية، لكل واحدة كود خادم ومجموعة وأقسام، والكود يطابق W4_TEAM_PERM', () => {
    expect(e.TEAM_PERMS).toHaveLength(18);
    const groups = e.TEAM_PERM_GROUPS.map((g) => g.id);
    for (const p of e.TEAM_PERMS) {
      expect(p.code).toBeTruthy();
      expect(groups).toContain(p.group);
      expect(Array.isArray(p.cats) && p.cats.length).toBeTruthy();
      expect(e.W4_TEAM_PERM[p.key]).toEqual([p.code]);
    }
  });
  it('تصفية حسب قسم النشاط: مطعم/طبيب/خدمات منزلية/عقارات', () => {
    const keys = (cat: string) => e.teamRelevantPerms(cat).map((p) => p.key);
    expect(keys('food')).toEqual(
      expect.arrayContaining([
        'viewOrders',
        'createProducts',
        'confirmOrderReceipts',
        'assignDeliveries',
      ]),
    );
    expect(keys('food')).not.toContain('viewServiceRequests');
    expect(keys('doctors')).toEqual(
      expect.arrayContaining([
        'viewBookings',
        'manageResources',
        'confirmBookingReceipts',
        'viewPayments',
      ]),
    );
    expect(keys('doctors')).not.toContain('viewOrders');
    expect(keys('doctors')).not.toContain('createProducts');
    expect(keys('homesvc')).toEqual(
      expect.arrayContaining(['viewServiceRequests', 'manageServiceRequests']),
    );
    expect(keys('homesvc')).not.toContain('viewOrders');
    expect(keys('estate')).toEqual(
      expect.arrayContaining(['viewBookings', 'createProducts']),
    );
    expect(keys('estate')).not.toContain('viewPayments'); // بلا دفع داخل التطبيق
    expect(keys('transport')).toContain('assignDeliveries');
    expect(keys('jobs')).toEqual([]); // تبويب الوظائف للمالك بس — لا سطح موظف
    expect(keys('unknown-cat')).toHaveLength(18); // قسم غير معروف: الكل
    expect(keys('')).toHaveLength(18);
  });
  it('بريسيت الأدوار مصفّى على القسم وقابل للتعديل كنقطة بداية', () => {
    // DESIGN AGREED batch1: sensitive permissions OFF by default in
    // every preset (OPEN POLICY reserved to Ahmed) — manual confirm only.
    expect(e.teamPresetKeys('manager', 'doctors')).toEqual(
      e
        .teamRelevantPerms('doctors')
        .filter((p) => !p.sensitive)
        .map((p) => p.key),
    );
    const cashierDoc = e.teamPresetKeys('cashier', 'doctors');
    expect(cashierDoc).not.toContain('viewPayments');
    expect(cashierDoc).not.toContain('confirmBookingReceipts');
    expect(cashierDoc).not.toContain('viewOrders');
    expect(e.teamPresetKeys('cashier', 'food')).not.toContain(
      'confirmOrderReceipts',
    );
    expect(e.teamPresetKeys('cashier', 'food')).not.toContain('viewRefunds'); // refunds.view sensitive, aligned with backend
    expect(e.teamPresetKeys('staff', 'homesvc')).toEqual(
      expect.arrayContaining(['viewBookings', 'viewServiceRequests']),
    );
    expect(e.teamPresetKeys('receptionist', 'food')).toEqual(
      expect.arrayContaining(['viewOrders', 'updateOrderStatus']),
    );
  });
});

describe('المدد المؤقتة — حساب وملخص وفعلي', () => {
  const e = makeEnv();
  it('بريسيت المدة: ساعة/3 أيام/أسبوع/شهر وآخر اليوم بتوقيت القاهرة', () => {
    const now = new Date('2026-12-15T10:00:00.000Z'); // 12:00 القاهرة شتاءً
    expect(e.teamDurationEndsAt('hour', '', now)).toBe(
      '2026-12-15T11:00:00.000Z',
    );
    expect(e.teamDurationEndsAt('d3', '', now)).toBe(
      '2026-12-18T10:00:00.000Z',
    );
    expect(e.teamDurationEndsAt('week', '', now)).toBe(
      '2026-12-22T10:00:00.000Z',
    );
    expect(e.teamDurationEndsAt('month', '', now)).toBe(
      '2027-01-14T10:00:00.000Z',
    );
    expect(e.teamDurationEndsAt('dayEnd', '', now)).toBe(
      '2026-12-15T21:59:00.000Z',
    );
  });
  it('datetime-local يُقرأ بتوقيت القاهرة صيفًا وشتاءً', () => {
    expect(e.teamCairoWallToISO('2026-01-15T12:00')).toBe(
      '2026-01-15T10:00:00.000Z',
    );
    expect(e.teamCairoWallToISO('2026-07-15T12:00')).toBe(
      '2026-07-15T09:00:00.000Z',
    );
    expect(e.teamCairoWallToISO('')).toBeNull();
  });
  it('ملخص عربي واضح: مين وإيه واتجاه ولحد إمتى ويرجع لإيه', () => {
    const s = e.teamWindowSummaryText(
      'سارة',
      'عرض المدفوعات والتسويات',
      'allow',
      '2026-12-22T10:00:00.000Z',
      false,
    );
    expect(s).toContain('عرض المدفوعات والتسويات');
    expect(s).toContain('سارة');
    expect(s).toContain('هيتفعّل لفترة');
    expect(s).toContain('2026-12-22 12:00');
    expect(s).toContain('بتوقيت القاهرة');
    expect(s).toContain('للوضع الدائم (معطّلة)');
    const whole = e.teamWindowSummaryText(
      'سارة',
      null,
      'deny',
      '2026-12-22T10:00:00.000Z',
      true,
    );
    expect(whole).toContain('العضو كله');
    expect(whole).toContain('هيتعطّل لفترة');
  });
  it('الفعلي من النوافذ: allow تضيف وdeny تشيل والمستقبل لا يشتغل والعضو كله يقفل', () => {
    const m: Member = {
      active: true,
      codes: ['bookings.view'],
      permissionWindows: [
        {
          id: 'w1',
          code: 'payments.view',
          effect: 'allow',
          endsAt: future(3600000),
        },
        {
          id: 'w2',
          code: 'bookings.view',
          effect: 'deny',
          endsAt: future(3600000),
        },
        {
          id: 'w3',
          code: 'orders.view',
          effect: 'allow',
          startsAt: future(3600000),
          endsAt: future(7200000),
        },
        {
          id: 'w4',
          code: 'refunds.view',
          effect: 'allow',
          endsAt: future(-1000),
        },
      ],
    };
    expect(e.teamEffectiveOn(m, 'viewPayments')).toBe(true);
    expect(e.teamEffectiveOn(m, 'viewBookings')).toBe(false);
    expect(e.teamEffectiveOn(m, 'viewOrders')).toBe(false);
    expect(e.teamEffectiveOn(m, 'viewRefunds')).toBe(false);
    const wholeDeny = {
      ...m,
      permissionWindows: [
        { id: 'w9', code: null, effect: 'deny', endsAt: future(3600000) },
      ],
    };
    expect(e.teamEffectiveCodes(wholeDeny)).toEqual([]);
    expect(e.teamEffectiveStatus(wholeDeny)).toBe('inactive');
    const wholeAllow = {
      active: false,
      codes: [],
      permissionWindows: [
        { id: 'w8', code: null, effect: 'allow', endsAt: future(3600000) },
      ],
    };
    expect(e.teamEffectiveStatus(wholeAllow)).toBe('active');
    // effectivePermissions من الخادم تتقدم على الحساب المحلي
    expect(
      e.teamEffectiveCodes({
        codes: [],
        effectivePermissions: ['orders.view'],
        permissionWindows: [],
      }),
    ).toEqual(['orders.view']);
    // غياب الحالة خالص (خادم قديم) لا يقفل الموظف
    expect(e.teamEffectiveStatus({ permissions: ['orders.view'] })).toBe(
      'active',
    );
  });
  it('شريط الموظف يذكر المدد المؤقتة ولحد إمتى بتوقيت القاهرة', () => {
    const txt = e.teamTemporaryBannerText({
      permissionWindows: [
        {
          id: 'w1',
          code: 'payments.view',
          effect: 'allow',
          endsAt: '2026-12-22T10:00:00.000Z',
        },
      ],
    });
    expect(txt).toContain(
      'عرض المدفوعات والتسويات مفعّل لفترة لحد 2026-12-22 12:00',
    );
    expect(txt).toContain('بتوقيت القاهرة');
    expect(html).toContain('teamTemporaryBannerText(_mem)');
    expect(html).toContain('teamEffectiveCodes(mem)');
  });
});

describe('شاشة الفريق — مجمّعة حسب القسم وسهلة على الموبايل', () => {
  const member: Member = {
    id: 'm1',
    name: 'سارة',
    role: 'receptionist',
    active: true,
    created: '2026-12-01 10:00',
    perms: { viewBookings: true, viewOrders: true },
    codes: ['bookings.view', 'orders.view', 'custom.thing'],
    server: { permissions: ['bookings.view', 'orders.view', 'custom.thing'] },
    permissionWindows: [
      {
        id: 'w1',
        code: 'payments.view',
        effect: 'allow',
        endsAt: future(86400000),
      },
    ],
    effectivePermissions: null,
    effectiveStatus: null,
  };
  const biz = {
    id: 'biz-1',
    cat: 'doctors',
    ownerId: 'owner-1',
    name: 'عيادة',
  };
  function renderTab(
    over: { team?: Member[]; W4?: W4State; teamError?: boolean } = {},
  ) {
    const e = makeEnv({
      team: over.team ?? [member],
      biz,
      W4: over.W4 ?? { team: {}, teamLoaded: { 'biz-1': Date.now() } },
    });
    if (over.teamError) e.TEAM_UI.teamError['biz-1'] = true;
    return { e, h: e.vendorTeamTab(biz) };
  }
  it('مجموعات قسم الطبيب بس، وخارج القسم محفوظ ظاهر، وكود بلا خانة لا يختفي', () => {
    const { h } = renderTab();
    expect(h).toContain('<fieldset');
    expect(h).toContain('<legend');
    expect(h).toContain('الحجوزات والمواعيد');
    expect(h).toContain('المدفوعات والاستردادات');
    expect(h).not.toContain('الطلبات والتوصيل (');
    expect(h).toContain('صلاحيات ممنوحة خارج قسمك (1)');
    expect(h).toContain('عرض الطلبات'); // داخل قسم خارج-القسم
    expect(h).toContain('أكواد بلا خانة (1 دائمة، 0 مدة مؤقتة)');
    expect(h).toContain('custom.thing');
    expect(h).toContain('دعوات معلّقة — مستنية قبول العميل'); // الدعوات المعلّقة مرسومة فعلًا
  });
  it('مفاتيح كبيرة ووصول: switch وaria باسم العضو والصلاحية وfocus-key وعدّاد', () => {
    const { h } = renderTab();
    expect(h).toContain('role="switch"');
    expect(h).toContain(
      'aria-label="تفعيل دائم لصلاحية عرض الحجوزات للموظف سارة"',
    );
    expect(h).toContain('data-focus-key="team-perm-m1-viewBookings"');
    expect(h).toContain('id="tm-m-m1-viewBookings"');
    expect(h).toContain('min-height:48px');
    expect(h).toContain('min-height:44px');
    expect(h).toContain('مفعّلة دلوقتي');
    expect(h).toContain('حساسة');
    expect(h).toContain('applyTeamMemberPreset');
    expect(h).toContain('openTeamWindowModal');
    expect(h).toContain('العضو كله لمدة…');
  });
  it('حبة النافذة النشطة + زر إنهاء المدة', () => {
    const { h } = renderTab();
    expect(h).toContain('عرض المدفوعات والتسويات — مفعّل لفترة حتى');
    expect(h).toContain('إنهاء المدة');
    expect(h).toContain("endTeamWindow('m1','w1')");
  });
  it('تحميل وفراغ وخطأ مع إعادة محاولة — ثلاث حالات مختلفة', () => {
    const loading = renderTab({ team: [], W4: { team: {}, teamLoaded: {} } });
    expect(loading.h).toContain('جاري تحميل فريقك');
    const empty = renderTab({ team: [] });
    expect(empty.h).toContain('لا يوجد أعضاء في فريقك بعد');
    const err = renderTab({
      team: [],
      W4: { team: {}, teamLoaded: {} },
      teamError: true,
    });
    expect(err.h).toContain('ماقدرناش نحمّل فريقك');
    expect(err.h).toContain('teamRetrySync');
  });
  it('دعوة: خيارات القسم وبريسيت وصلاحية مؤقتة اختيارية في النموذج', () => {
    const { h } = renderTab();
    expect(h).toContain('id="tm-perm-viewBookings"');
    expect(h).not.toContain('id="tm-perm-viewOrders"');
    expect(h).toContain('applyTeamInvitePreset(this.value)');
    expect(h).toContain('id="tm-temp-perm"');
    expect(h).toContain('id="tm-temp-duration"');
    expect(h).toContain('type="datetime-local"');
    expect(h).toContain('id="tm-perm-summary"');
  });
});

describe('مودال المدة ونداءات الـAPI', () => {
  const member: Member = {
    id: 'm1',
    name: 'سارة',
    active: true,
    perms: { viewBookings: true },
    codes: ['bookings.view'],
    server: { permissions: ['bookings.view'] },
    permissionWindows: [
      {
        id: 'w1',
        code: 'payments.view',
        effect: 'allow',
        endsAt: future(3600000),
      },
    ],
  };
  const biz = { id: 'biz-1', cat: 'doctors', ownerId: 'owner-1' };
  it('المودال: اتجاه وبريسيتات وdatetime-local وملخص قبل الحفظ', () => {
    const e = makeEnv({
      team: [member],
      biz,
      els: { 'tm-win-summary': { textContent: '' } },
      query: {
        'input[name="tm-win-effect"]:checked': { value: 'allow' },
        'input[name="tm-win-preset"]:checked': { value: 'week' },
      },
    });
    e.openTeamWindowModal('m1', 'viewPayments');
    const modal = e.calls.modal[0];
    for (const label of [
      'تفعيل مؤقت',
      'تعطيل مؤقت',
      'ساعة',
      'لآخر اليوم',
      '3 أيام',
      'أسبوع',
      'شهر',
      'حتى تاريخ ووقت',
    ]) {
      expect(modal).toContain(label);
    }
    expect(modal).toContain('type="datetime-local"');
    expect(modal).toContain('id="tm-win-summary"');
    expect(modal).toContain('حساسة');
  });
  it('حفظ مدة صلاحية: POST windows بالكود والاتجاه والنهاية، وتوست بالملخص', async () => {
    const summaryEl = { textContent: '' };
    const e = makeEnv({
      team: [member],
      biz,
      els: {
        'tm-win-summary': summaryEl,
        'tm-win-save': { disabled: false, textContent: '' },
      },
      query: {
        'input[name="tm-win-effect"]:checked': { value: 'allow' },
        'input[name="tm-win-preset"]:checked': { value: 'custom' },
      },
    });
    e.env.document.getElementById = (id: string) =>
      id === 'tm-win-until'
        ? { value: '2099-01-15T12:00' }
        : e.env.document.__els?.[id] || summaryEl;
    e.openTeamWindowModal('m1', 'viewPayments');
    e.saveTeamWindow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.apiPost).toHaveLength(1);
    expect(e.calls.apiPost[0].p).toBe('/vendors/biz-1/team/m1/windows');
    expect(e.calls.apiPost[0].body).toEqual({
      code: 'payments.view',
      effect: 'allow',
      endsAt: '2099-01-15T10:00:00.000Z',
    });
    expect(e.calls.toast[0].msg).toContain('عرض المدفوعات والتسويات');
    expect(e.calls.toast[0].msg).toContain('هيتفعّل لفترة');
    expect(e.calls.closeModal).toBe(1);
    expect(e.calls.sync).toContain('biz-1');
  });
  it('مدة العضو كله: code=null', async () => {
    const e = makeEnv({
      team: [member],
      biz,
      els: { 'tm-win-summary': { textContent: '' } },
      query: {
        'input[name="tm-win-effect"]:checked': { value: 'deny' },
        'input[name="tm-win-preset"]:checked': { value: 'hour' },
      },
    });
    e.openTeamWindowModal('m1', '');
    e.saveTeamWindow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.apiPost[0].body.code).toBeNull();
    expect(e.calls.apiPost[0].body.effect).toBe('deny');
  });
  it('إنهاء المدة: DELETE windows/:id بعد تأكيد', async () => {
    const e = makeEnv({ team: [member], biz });
    e.endTeamWindow('m1', 'w1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.apiDelete).toEqual(['/vendors/biz-1/team/m1/windows/w1']);
    expect(e.calls.toast[0].msg).toContain('انتهت مدة');
  });
});

describe('حفظ دائم وبريسيت ودعوة — بلا مسح منح خارجي وإعادة مزامنة عند الخطأ', () => {
  const biz = { id: 'biz-1', cat: 'doctors', ownerId: 'owner-1' };
  const mkMember = (): Member => ({
    id: 'm1',
    name: 'سارة',
    active: true,
    perms: { viewBookings: true, viewOrders: true },
    codes: ['bookings.view', 'orders.view', 'custom.thing'],
    server: { permissions: ['bookings.view', 'orders.view', 'custom.thing'] },
    permissionWindows: [],
  });
  it('تبديل مفتاح يحفظ خارج القسم والكود بلا خانة، والتوست يسمي الصلاحية والاتجاه', async () => {
    const e = makeEnv({ team: [mkMember()], biz });
    e.setTeamPerm('m1', 'viewPayments', true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.apiPatch[0].p).toBe('/vendors/biz-1/team/m1');
    expect(e.calls.apiPatch[0].body.permissions).toEqual(
      expect.arrayContaining([
        'bookings.view',
        'orders.view',
        'custom.thing',
        'payments.view',
      ]),
    );
    expect(e.calls.toast[0].msg).toContain('اتفعّلت «عرض المدفوعات والتسويات»');
    expect(e.calls.toast[0].msg).toContain('بشكل دائم');
  });
  it('صلاحية حساسة بلا تأكيد لا تُحفظ', async () => {
    const e = makeEnv({
      team: [mkMember()],
      biz,
      env: { dnConfirm: () => Promise.resolve(false) },
    });
    e.setTeamPerm('m1', 'viewPayments', true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.apiPatch).toHaveLength(0);
  });
  it('خطأ الحفظ: إعادة مزامنة من الخادم قبل الرسم، لا قيمة متفائلة', async () => {
    const e = makeEnv({
      team: [mkMember()],
      biz,
      env: {
        apiPatch: () => Promise.reject(new Error('boom')),
      },
    });
    e.setTeamPerm('m1', 'viewBookings', false);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.order).toContain('sync');
    expect(e.calls.order.lastIndexOf('render')).toBeGreaterThan(
      e.calls.order.indexOf('sync'),
    );
    expect(e.TEAM_UI.busy.m1).toBeFalsy();
  });
  it('بريسيت عضو يحفظ خارج القسم ولا يمسه', async () => {
    const e = makeEnv({ team: [mkMember()], biz });
    e.applyTeamMemberPreset('m1', 'cashier');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const perms = e.calls.apiPatch[0].body.permissions;
    expect(perms).toEqual(
      expect.arrayContaining(['orders.view', 'custom.thing']),
    );
    expect(perms).not.toContain('payments.view'); // sensitive OFF by default in presets
    expect(perms).not.toContain(
      'manageResources'.length ? 'resources.create' : '',
    );
  });
  it('دعوة بصلاحية مؤقتة: permissionWindows في جسم الإنشاء', async () => {
    const els: Record<string, El> = {
      'tm-name': { value: 'سارة' },
      'tm-phone': { value: '01000000000' },
      'tm-role': { value: 'staff' },
      'tm-perm-viewBookings': { checked: true },
      'tm-temp-perm': { value: 'viewPayments' },
      'tm-temp-effect': { value: 'allow' },
      'tm-temp-duration': { value: 'week' },
      'tm-temp-until': { value: '' },
    };
    const e = makeEnv({ team: [], biz, els });
    e.addTeamMember();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.dnCreatePost[0].p).toBe('/vendors/biz-1/team-invitations');
    expect(e.calls.dnCreatePost[0].body.permissions).toEqual(['bookings.view']);
    expect(e.calls.dnCreatePost[0].body.permissionWindows).toHaveLength(1);
    expect(e.calls.dnCreatePost[0].body.permissionWindows![0].code).toBe(
      'payments.view',
    );
    expect(e.calls.dnCreatePost[0].body.permissionWindows![0].effect).toBe(
      'allow',
    );
    expect(
      new Date(
        e.calls.dnCreatePost[0].body.permissionWindows![0].endsAt!,
      ).getTime(),
    ).toBeGreaterThan(Date.now());
  });
  it('قناة الدعوة غير متاحة: حالة ثابتة والمدخلات والمفاتيح محفوظة بعد render، والنجاح يمسح', async () => {
    const els: Record<string, El> = {
      'tm-name': { value: 'سارة أحمد' },
      'tm-phone': { value: '01000000000' },
      'tm-role': { value: 'cashier' },
      'tm-expires': { value: '2027-01-01T10:00' },
      'tm-perm-viewOrders': { checked: true },
      'tm-perm-viewPayments': { checked: true },
      'tm-temp-perm': { value: 'viewPayments' },
      'tm-temp-effect': { value: 'deny' },
      'tm-temp-duration': { value: 'custom' },
      'tm-temp-until': { value: '2027-01-02T10:00' },
    };
    let fail = true;
    const e = makeEnv({
      team: [],
      biz,
      els,
      env: {
        dnCreatePost: (p: string, body: ApiBody) => {
          e.calls.dnCreatePost.push({ p, body });
          return fail
            ? Promise.reject(
                Object.assign(new Error('Network Error'), { status: 0 }),
              )
            : Promise.resolve({});
        },
      },
    });
    e.TEAM_UI.invitePerms = { viewOrders: true, viewPayments: true };
    e.addTeamMember();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Persistent Arabic unavailable state, not just a toast:
    expect(e.TEAM_UI.inviteError).toContain('قناة الدعوة غير متاحة دلوقتي');
    expect(e.TEAM_UI.inviteError).toContain('محفوظة زي ما هي');
    expect(e.TEAM_UI.busy.__invite).toBeFalsy();
    // Entered data + switches survive a full re-render:
    e.env.W4.teamLoaded['biz-1'] = Date.now();
    const h = e.vendorTeamTab(biz);
    expect(h).toContain('value="سارة أحمد"');
    expect(h).toContain('value="01000000000"');
    expect(h).toContain('<option value="cashier" selected>');
    expect(h).toContain('value="2027-01-01T10:00"');
    expect(h).toContain('<option value="viewPayments" selected>');
    expect(h).toContain('<option value="deny" selected>');
    expect(h).toContain('<option value="custom" selected>');
    expect(h).toContain('value="2027-01-02T10:00"');
    expect(h).toContain('قناة الدعوة غير متاحة دلوقتي');
    expect(h).toContain('role="alert"');
    // Retry with the same data succeeds and clears the draft:
    fail = false;
    e.addTeamMember();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.dnCreatePost).toHaveLength(2);
    expect(e.calls.dnCreatePost[1].body.name).toBe('سارة أحمد');
    expect(e.TEAM_UI.inviteError).toBe('');
    expect(e.TEAM_UI.inviteDraft).toBeNull();
    expect(e.TEAM_UI.invitePerms).toBeNull();
  });
});

describe('الدعوات المعلّقة — حالات وإلغاء', () => {
  it('تحميل ثم فراغ ثم خطأ مع إعادة محاولة', () => {
    const I1: I1State = {
      pending: {},
      pendingAt: {},
      pendingState: {},
      pendingBusy: {},
    };
    const e = makeEnv({
      I1,
      env: { apiGet: () => new Promise(() => undefined) },
    });
    expect(e.i1PendingInvitationsHTML('biz-1')).toContain(
      'جاري تحميل الدعوات المعلّقة',
    );
    I1.pending['biz-1'] = [];
    I1.pendingState['biz-1'] = 'ready';
    I1.pendingAt['biz-1'] = Date.now();
    expect(e.i1PendingInvitationsHTML('biz-1')).toContain(
      'لا توجد دعوات معلّقة',
    );
    I1.pendingState['biz-1'] = 'error';
    delete I1.pending['biz-1'];
    const err = e.i1PendingInvitationsHTML('biz-1');
    expect(err).toContain('ماقدرناش نحمّل الدعوات المعلّقة');
    expect(err).toContain('i1RetryPending');
    return Promise.resolve();
  });
  it('قائمة بصلاحيات ومدة مؤقتة وزر إلغاء، والإلغاء DELETE بعد تأكيد', async () => {
    const I1: I1State = {
      pending: {
        'biz-1': [
          {
            id: 'inv1',
            inviteeName: 'سارة',
            role: 'cashier',
            status: 'pending',
            permissions: ['payments.view'],
            permissionWindows: [
              {
                id: 'w1',
                code: 'refunds.view',
                effect: 'allow',
                endsAt: future(86400000),
              },
            ],
          },
        ],
      },
      pendingAt: { 'biz-1': Date.now() },
      pendingState: { 'biz-1': 'ready' },
      pendingBusy: {},
    };
    const e = makeEnv({ I1 });
    const h = e.i1PendingInvitationsHTML('biz-1');
    expect(h).toContain('سارة');
    expect(h).toContain('دعوة معلّقة');
    expect(h).toContain('عرض المدفوعات والتسويات');
    expect(h).toContain('عرض استردادات النشاط مفعّل لفترة');
    expect(h).toContain("i1CancelInvitation('biz-1','inv1')");
    e.i1CancelInvitation('biz-1', 'inv1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(e.calls.apiDelete).toContain('/vendors/biz-1/team-invitations/inv1');
  });
});

describe('دبابيس مصدر — مالك بس وكتالوج اختياري وجسر window', () => {
  it('تبويب الفريق مخفي عن الموظف وغير المالك كما كان', () => {
    expect(TAB_SRC).toContain('isTeamEmployeeOf(b.id)) return');
    expect(TAB_SRC).toContain('b.ownerId !== S.currentCustomerId) return');
    expect(html).toContain("vendorVis('team') && !vendorStaff");
  });
  it('كتالوج permission-options اختياري وغيابه لا يكسر التصفية المحلية', () => {
    expect(TAB_SRC).toContain('/team/permission-options');
    expect(TAB_SRC).toContain('اختياري — غيابه مش خطأ');
    const e = makeEnv();
    expect(
      e.teamBizRelevantPerms({ id: 'x', cat: 'doctors' }).map((p) => p.key),
    ).toContain('viewBookings');
    e.TEAM_UI.optionsCatalogue.x = ['bookings.view'];
    expect(
      e.teamBizRelevantPerms({ id: 'x', cat: 'doctors' }).map((p) => p.key),
    ).toEqual(['viewBookings']);
  });
  it('الدوال الجديدة مسجلة في جسر window للمعالجات المضمّنة', () => {
    for (const n of [
      'openTeamWindowModal',
      'saveTeamWindow',
      'endTeamWindow',
      'applyTeamMemberPreset',
      'applyTeamInvitePreset',
      'updateTeamWindowSummary',
      'teamRetrySync',
      'i1RetryPending',
      'i1CancelInvitation',
    ]) {
      expect(html).toContain(`__bridge('${n}'`);
    }
  });
});

describe('تدقيق العقد 2026-12-15 — إصلاحات الواجهة', () => {
  const e = makeEnv();
  it('المنع يكسب السماح مهما كان الترتيب، وغير النشط بلا أكواد، ونهاية مشوّهة = منتهية', () => {
    const allow = {
      id: 'a',
      code: 'payments.view',
      effect: 'allow',
      endsAt: future(3600000),
    };
    const deny = {
      id: 'd',
      code: 'payments.view',
      effect: 'deny',
      endsAt: future(3600000),
    };
    for (const windows of [
      [allow, deny],
      [deny, allow],
    ]) {
      expect(
        e.teamEffectiveCodes({
          active: true,
          codes: [],
          permissionWindows: windows,
        }),
      ).not.toContain('payments.view');
    }
    const wholeAllow = {
      id: 'wa',
      code: null,
      effect: 'allow',
      endsAt: future(3600000),
    };
    const wholeDeny = {
      id: 'wd',
      code: null,
      effect: 'deny',
      endsAt: future(3600000),
    };
    for (const windows of [
      [wholeAllow, wholeDeny],
      [wholeDeny, wholeAllow],
    ]) {
      expect(
        e.teamEffectiveStatus({
          active: false,
          codes: [],
          permissionWindows: windows,
        }),
      ).toBe('inactive');
      expect(
        e.teamEffectiveCodes({
          active: true,
          codes: ['orders.view'],
          permissionWindows: windows,
        }),
      ).toEqual([]);
    }
    // عضو معطّل دائمًا بلا سماح عضوية: أكواده الدائمة ما تظهرش فعليًا
    expect(
      e.teamEffectiveCodes({
        active: false,
        codes: ['orders.view', 'payments.view'],
        permissionWindows: [],
      }),
    ).toEqual([]);
    // نهاية غايبة/مشوّهة لا تمنح للأبد
    expect(e.teamWindowState({ code: 'orders.view', effect: 'allow' })).toBe(
      'past',
    );
    expect(
      e.teamWindowState({
        code: 'orders.view',
        effect: 'allow',
        endsAt: 'garbage',
      }),
    ).toBe('past');
    expect(
      e.teamEffectiveCodes({
        active: true,
        codes: [],
        permissionWindows: [
          { id: 'x', code: 'payments.view', effect: 'allow' },
        ],
      }),
    ).not.toContain('payments.view');
  });

  it('كتالوج الخادم: خيارات بلا خانة محلية تظهر باسمها وحساسيتها وقابلة للمدة', () => {
    const env = makeEnv();
    env.TEAM_UI.optionsCatalogue.biz = [
      {
        code: 'orders.view',
        labelAr: 'عرض طلبات النشاط',
        groupAr: 'الطلبات',
        moneySensitive: false,
      },
      {
        code: 'wallet.view',
        labelAr: 'عرض محفظة الاستردادات',
        groupAr: 'الفلوس والتقارير',
        moneySensitive: true,
      },
      {
        code: 'refunds.create',
        labelAr: 'إنشاء طلب استرداد',
        groupAr: 'الاستردادات',
        moneySensitive: true,
      },
    ];
    const rel = env.teamBizRelevantPerms({ id: 'biz', cat: 'food' });
    expect(rel.map((p) => p.code)).toEqual([
      'orders.view',
      'wallet.view',
      'refunds.create',
    ]);
    const wallet = rel.find((p) => p.code === 'wallet.view');
    expect(wallet?.label).toContain('محفظة');
    expect(wallet?.sensitive).toBe(true);
    expect(env.teamLabelForCode('wallet.view')).toContain('محفظة');
    expect(env.teamKeyForCode('wallet.view')).toBe('srv:wallet.view');
  });

  it('نافذة على كود بلا خانة ظاهرة بحبة وزر إنهاء حتى قبل وصول الكتالوج', () => {
    const member: Member = {
      id: 'm9',
      name: 'سارة',
      role: 'staff',
      active: true,
      created: '2026-12-15',
      perms: {},
      codes: [],
      server: { permissions: [] },
      permissionWindows: [
        {
          id: 'w9',
          code: 'wallet.view',
          effect: 'deny',
          endsAt: future(86400000),
        },
      ],
    };
    const env = makeEnv({
      team: [member],
      biz: { id: 'biz-1', cat: 'food', ownerId: 'owner-1' },
    });
    env.env.W4.teamLoaded['biz-1'] = Date.now();
    const h = env.vendorTeamTab({
      id: 'biz-1',
      cat: 'food',
      ownerId: 'owner-1',
    });
    expect(h).toContain('wallet.view');
    expect(h).toContain('معطّل لفترة');
    expect(h).toContain("endTeamWindow('m9','w9')");
  });

  it('فشل الكتالوج يعاد بعد 30 ثانية لا يقفل الجلسة، وبطاقة المدعو تعرض المعروض عليه', () => {
    expect(TAB_SRC).toContain('Date.now() - last < 30000');
    expect(TAB_SRC).not.toContain('optionsAttempt[bizId] = true');
    const consent = e.teamInviteConsentHTML({
      permissions: ['orders.view', 'wallet.view'],
      permissionWindows: [
        {
          id: 'w1',
          code: 'payments.view',
          effect: 'deny',
          startsAt: new Date(Date.now() - 86400000).toISOString(),
          endsAt: new Date(Date.now() - 86400000 + 7 * 86400000).toISOString(),
        },
      ],
    });
    expect(consent).toContain('عرض الطلبات');
    expect(consent).toContain('wallet.view');
    expect(consent).toContain('معطّلة لفترة');
    expect(consent).toContain('من أول ما تقبل الدعوة');
    expect(html).toContain('teamInviteConsentHTML(inv)');
  });

  it('حدود المدة: أقرب بداية/نهاية جاية والمؤقّت يصحّي عندها', () => {
    const now = Date.now();
    const rows = [
      {
        permissionWindows: [
          { startsAt: future(7200000), endsAt: future(10800000) },
          { startsAt: future(-3600000), endsAt: future(3600000) },
        ],
      },
    ];
    expect(e.teamNextBoundaryMs(rows, now)).toBeGreaterThan(now + 3500000);
    expect(e.teamNextBoundaryMs(rows, now)).toBeLessThan(now + 3700000);
    expect(e.teamNextBoundaryMs([{ permissionWindows: [] }], now)).toBe(0);
    let fired = 0;
    let delay = 0;
    let cb: (() => void) | null = null;
    const at = e.teamScheduleBoundaryResync(
      rows,
      () => {
        fired++;
      },
      {
        nowMs: now,
        setTimeoutFn: (fn: () => void, ms: number) => {
          cb = fn;
          delay = ms;
          return 1;
        },
        clearTimeoutFn: () => undefined,
      },
    );
    expect(at).toBeGreaterThan(now);
    expect(delay).toBeGreaterThan(3600000);
    (cb as (() => void) | null)?.();
    // الحد لسه في المستقبل الحقيقي: يعيد الجدولة ولا يطلق بدري
    expect(fired).toBe(0);
  });

  it('w4Err: 403 يعرض سبب الخادم العربي ولا يفتح تسجيل الدخول، 401 وحده نهاية جلسة', () => {
    const src = extract(/function w4Err\(e\)\{[\s\S]*?\n\}/);
    const toasts: string[] = [];
    let logins = 0;
    const w4Err = (
      vm.compileFunction(`${src}; return w4Err;`, [
        'toast',
        'openLogin',
      ]) as unknown as (
        toast: (m: string) => number,
        openLogin: () => void,
      ) => (e: { status: number; message: string }) => void
    )(
      (m: string) => toasts.push(m),
      () => {
        logins++;
      },
    );
    w4Err({ status: 403, message: 'منح الصلاحيات لصاحب النشاط بس' });
    expect(toasts[0]).toContain('لصاحب النشاط بس');
    expect(logins).toBe(0);
    w4Err({ status: 403, message: 'Missing permission(s): employees.manage' });
    expect(toasts[1]).toContain('مش مسموحة لحسابك');
    expect(logins).toBe(0);
    w4Err({ status: 401, message: 'Unauthorized' });
    expect(toasts[2]).toContain('تم إنهاء جلستك');
    expect(logins).toBe(1);
  });
});
