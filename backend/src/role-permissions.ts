// Role permission shapes (fix round 15 follow-up, B15-6) — pure
// functions, no imports, so the jest unit suite can cover them
// (the unit suite cannot import @nestjs/typeorm v11, ESM-only —
// same rule as delivery-math.ts / refund-rules.ts).
//
// The frontend's role editor sends permissions as a MAP
// `{domain: {r, w, a, d, m}}` (1 = ticked), while the server stores
// an ARRAY of permission codes (`'orders.view'`, …) and the guard
// matches codes exactly. The mapping (API.md §13.39):
//   r -> '<domain>.view'                 w -> '<domain>.create' + '<domain>.update'
//   a -> '<domain>.approve'              d -> '<domain>.delete'
//   m -> '<domain>.manage'
// A domain key that is itself a full code with no action suffix
// (e.g. `'admin.users'`, `'tickets.assign'`) maps its `r` tick to
// that code verbatim, and its w/a/d/m ticks are ignored (no code can
// be derived from them). The map is a VIEW of the array: the array
// stays the truth, and the conversion round-trips for every code the
// codebase uses. Validation failures throw Error — the caller
// (AdminService) converts them to BadRequestException.

export type RolePermsMap = Record<
  string,
  { r: number; w: number; a: number; d: number; m: number }
>;

const ROLE_PERM_ACTIONS: Record<string, string[]> = {
  r: ['view'],
  w: ['create', 'update'],
  a: ['approve'],
  d: ['delete'],
  m: ['manage'],
};
const ROLE_PERM_ACTION_TO_KEY: Record<string, string> = {
  view: 'r',
  create: 'w',
  update: 'w',
  approve: 'a',
  delete: 'd',
  manage: 'm',
};

function emptyPermsRow(): {
  r: number;
  w: number;
  a: number;
  d: number;
  m: number;
} {
  return { r: 0, w: 0, a: 0, d: 0, m: 0 };
}

/** R35 (D-65) — the WHITELIST of permission codes a custom role may hold.
 *  A code is grantable iff it is `<domain>.<action>` with a KNOWN domain
 *  and a KNOWN action, or one of the explicit full codes below. The old
 *  normalize() accepted ANY string, so a crafted request could put
 *  `admin.users`, `admin.config`, `admin.roles`, `admin.audit`,
 *  `admin.delivery_fees` — or the `*` wildcard — into a staff role and
 *  hand a receptionist owner powers. Those are now rejected:
 *    - '*' (the admin wildcard) — no dot, never grantable.
 *    - admin.* — 'users'/'config'/'roles'/'audit'/'delivery_fees' are
 *      not actions, and no admin.* code is in the full-code list, so
 *      every admin.* code is rejected. `admin.reports` is the ONE
 *      exception (full-code list): the seeded accountant role holds it
 *      (it reads the dues summary) and it confers no write power.
 *  The domain set is every domain the codebase actually uses (all
 *  @RequirePermissions codes + BASE_ROLE_PERMISSIONS) PLUS the role
 *  editor's five legacy local domains (cats, merchants, subs, payments,
 *  marketing): the shipped editor sends those keys, and the server has
 *  always stored them as inert codes no guard matches (a pre-existing
 *  editor-mapping gap, NOT changed here — translating them to real
 *  server codes would silently grant powers the owner never
 *  effectively granted). They stay inert; they just must not 400 the
 *  owner's every editor save.
 *  The action set is every action a guard or the editor's r/w/a/d/m
 *  expansion actually produces (view/create/update/approve/delete/
 *  manage/cancel/accept/assign/update_status/apply); the odd-suffix codes
 *  (confirm_payment, cash_proof, update_own, assign, execute) live in
 *  the explicit full-code list so e.g. 'tickets.confirm_payment'
 *  cannot be invented. */
const GRANTABLE_DOMAINS: ReadonlySet<string> = new Set([
  'addresses',
  'ads',
  'badges',
  'bookings',
  'categories',
  'coupons',
  'couriers',
  'deliveries',
  'departments',
  'employee_commissions',
  'employees',
  'expenses',
  'hall-pricing',
  'hosting',
  'jobs',
  'budget',
  'payments',
  'settlements',
  'reviews',
  'receipts',
  'company_tasks',
  'user_reports',
  'news',
  'myorders',
  'notifications',
  'ops',
  'orders',
  'products',
  'refunds',
  'resources',
  'seekers',
  'service_requests',
  'stale_orders',
  'subscriptions',
  'tasks',
  'tickets',
  'vendor_team',
  'vendors',
  'viewing',
  'wallet',
  // Legacy role-editor local domains (see header comment — inert codes).
  'cats',
  'merchants',
  'subs',
  'payments',
  'marketing',
]);
const GRANTABLE_ACTIONS: ReadonlySet<string> = new Set([
  'view',
  'create',
  'update',
  'approve',
  'delete',
  'manage',
  'cancel',
  'accept',
  'assign',
  'update_status',
  'apply',
  // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09).
  'reschedule',
]);
const GRANTABLE_FULL_CODES: ReadonlySet<string> = new Set([
  // تفويض الصلاحيات الكامل (أحمد 2026-12-10): أي صلاحية عند المالك
  // يقدر يمنحها لموظف منصة وتنفذ فعليًا — بما فيها admin.* كلها.
  // الحماية الباقية هي حماية التسلسل (موظف ما يمسحش مديره/المالك)
  // وحماية المالك لنفسه، مش حجب الكود من المنح. '*' بس اللي يفضل
  // غير قابل للمنح (هو هوية المالك نفسه، مش صلاحية).
  'admin.reports',
  'admin.users',
  'admin.config',
  'admin.roles',
  'admin.audit',
  'admin.delivery_fees',
  'admin.reset',
  'admin.seed_demo',
  'admin.storage',
  'admin.backup',
  'company_tasks.delete',
  'user_reports.delete',
  'tickets.assign',
  'vendors.update_own',
  'orders.confirm_payment',
  'bookings.confirm_payment',
  'refunds.cash_proof',
  'refunds.execute',
  // الاستضافة والرصيد (2026-12-08): 'hosting.view' متابعة بس،
  // و'hosting.pay' متابعة + طلب ترقية/دفع + طلب تغيير مزود. 'pay'
  // ليست فعلًا عامًا (لا تُشتق من خريطة r/w/a/d/m) — الكود كامل
  // بذاته، وخانة قراءته في محرر الأدوار هي التي تمنحه.
  'hosting.view',
  'hosting.pay',
  // Authz decisions 2+4 (2026-12-22): non-standard actions, full codes.
  'employee_commissions.view_all',
  'vendor_team.grant',
]);

/** Is this code grantable to a custom role? (Exported for tests.) */
export function isGrantablePermission(code: string): boolean {
  if (typeof code !== 'string' || !code || code === '*') return false;
  if (GRANTABLE_FULL_CODES.has(code)) return true;
  const i = code.lastIndexOf('.');
  if (i <= 0) return false;
  return (
    GRANTABLE_DOMAINS.has(code.slice(0, i)) &&
    GRANTABLE_ACTIONS.has(code.slice(i + 1))
  );
}

/** Reject any code no custom role may hold (see above).
 *  Throws Error — the caller (AdminService) converts it to 400. */
export function assertGrantablePermissions(codes: string[]): void {
  for (const c of codes) {
    if (!isGrantablePermission(c)) {
      throw new Error(`الصلاحية دي ماينفعش تتاخد لدور مخصص: ${c}`);
    }
  }
}

export function rolePermissionsFromMap(map: unknown): string[] {
  if (map == null) return [];
  if (Array.isArray(map)) return normalizeRolePermissions(map);
  if (typeof map !== 'object') {
    throw new Error('الصلاحيات لازم تكون قائمة أكواد أو خريطة صلاحيات صحيحة');
  }
  const out = new Set<string>();
  for (const [domain, ticks] of Object.entries(
    map as Record<string, unknown>,
  )) {
    if (!domain.trim() || typeof ticks !== 'object' || ticks === null) continue;
    const lastDot = domain.lastIndexOf('.');
    const suffix = lastDot > 0 ? domain.slice(lastDot + 1) : '';
    const isFullCode = suffix !== '' && !(suffix in ROLE_PERM_ACTION_TO_KEY);
    for (const [key, actions] of Object.entries(ROLE_PERM_ACTIONS)) {
      const ticked = (ticks as Record<string, unknown>)[key];
      if (ticked !== 1 && ticked !== true) continue;
      if (isFullCode) {
        // A full code (e.g. 'admin.users') only has an r tick.
        if (key === 'r') out.add(domain);
        continue;
      }
      for (const action of actions) out.add(`${domain}.${action}`);
    }
  }
  const codes = [...out].sort();
  assertGrantablePermissions(codes);
  return codes;
}

export function rolePermissionsToMap(codes: string[]): RolePermsMap {
  const out: RolePermsMap = {};
  for (const code of codes) {
    if (typeof code !== 'string' || !code.trim()) continue;
    const lastDot = code.lastIndexOf('.');
    const suffix = lastDot > 0 ? code.slice(lastDot + 1) : '';
    const key = ROLE_PERM_ACTION_TO_KEY[suffix];
    if (key) {
      const domain = code.slice(0, lastDot);
      (out[domain] ??= emptyPermsRow())[key as 'r' | 'w' | 'a' | 'd' | 'm'] = 1;
    } else {
      // A code with no action suffix is its own domain, r tick.
      (out[code] ??= emptyPermsRow()).r = 1;
    }
  }
  return out;
}

/** Accept either stored shape and return the canonical sorted code
 *  array. A code must be a non-empty string; anything else is an
 *  Error (never silently dropped — a dropped permission would look
 *  like a saved tick that does nothing). */
export function normalizeRolePermissions(input: unknown): string[] {
  if (input == null) return [];
  if (Array.isArray(input)) {
    for (const c of input) {
      if (typeof c !== 'string' || !c.trim()) {
        throw new Error('الصلاحيات لازم تكون أكواد صلاحيات غير فاضية');
      }
    }
    const codes = [...new Set((input as string[]).map((c) => c.trim()))].sort();
    assertGrantablePermissions(codes);
    return codes;
  }
  if (typeof input === 'object') return rolePermissionsFromMap(input);
  throw new Error('الصلاحيات لازم تكون قائمة أكواد أو خريطة صلاحيات صحيحة');
}

// ---------------------------------------------------------------------------
// جولة إصلاح الأدوار (F13/F14/F16) — مصفوفة الأدوار و can() من المصدر
// نفسه الذي يفرضه الحارس: مصفوفة الأكواد المخزنة في جدول roles.
// الواجهة كانت تقرأ نسخة محلية مُصلّبة (S.roles في defaultState) لا
// تتحدث أبدًا من الخادم، فكذّب نص can() الحيّ المصفوفة («المحاسب ←
// اعتماد المدفوعات: مسموح» بينما كل المدفوعات غير معلّمة في
// المصفوفة ولا سطح دفع للموظف أصلًا). هذه الدوال هي الحقيقة
// الخادمية التي يجب أن تقرأها الواجهة (عبر GET /admin/roles) بدل
// النسخة المحلية — انظر التقرير.
// ---------------------------------------------------------------------------

/** مجالات المصفوفة الثمانية التي تعرضها شاشة الأدوار (PERM_DOMAINS
 *  في الواجهة)، بمفاتيح الواجهة المحلية. أي كود خارجها لا يظهر في
 *  المصفوفة — لكنه حقيقي ويفرضه الحارس (مثل admin.reports
 *  للمحاسب و tickets.manage للدعم)؛ المصفوفة ناقصة لا الأدوار
 *  زائدة. عدّاد القائمة المنسدلة يجب أن يقرأ matrixTickCount لا
 *  طول المصفوفة (انظر roleMatrixTickCount). */
export const ROLE_MATRIX_DOMAINS: Readonly<Record<string, string>> = {
  cats: 'categories',
  merchants: 'vendors',
  orders: 'orders',
  bookings: 'bookings',
  payments: 'payments',
  subs: 'subscriptions',
  marketing: 'marketing',
  ads: 'ads',
};
/** نطاقات الخادم التي تغطيها المصفوفة (مفاتيحها بعد الترجمة). */
const MATRIX_SERVER_DOMAINS: ReadonlySet<string> = new Set(
  Object.values(ROLE_MATRIX_DOMAINS),
);
/** ترجمة نطاق الواجهة المحلي إلى نطاق الخادم (عكس _rolePerms في
 *  الواجهة) — وتمر أسماء نطاقات الخادم كما هي. */
function serverDomainOf(domain: string): string {
  return ROLE_MATRIX_DOMAINS[domain] ?? domain;
}

/** can() الخادمية: هل تسمح مصفوفة الأكواد المخزنة بالفعل (domain,
 *  action)؟ نفس إسقاط _rolePerms في الواجهة: manage تعني الكل في
 *  نطاقها، و w تعني create/update، و a تعني approve. نطاق
 *  'payments' بلا أكواد خادم مطابقة — اعتماد الدفع الحقيقي هو
 *  orders/bookings.confirm_payment و refunds.execute، فلا دور
 *  موظفين يحمل اعتماد مدفوعات ما لم يحمل أحدها صراحةً. */
export function roleCan(
  codes: string[],
  domain: string,
  action: string,
): boolean {
  if (!Array.isArray(codes)) return false;
  if (codes.includes('*')) return true;
  const dom = serverDomainOf(domain);
  if (codes.includes(`${dom}.*`)) return true;
  if (codes.includes(`${dom}.manage`)) return true;
  // مفاتيح الإجراءات كما في PERM_ACT في الواجهة.
  const ACTION_KEY: Record<string, string> = {
    r: 'r',
    read: 'r',
    view: 'r',
    w: 'w',
    write: 'w',
    edit: 'w',
    a: 'a',
    approve: 'a',
    d: 'd',
    del: 'd',
    delete: 'd',
    m: 'm',
    manage: 'm',
  };
  const key = ACTION_KEY[action] ?? action;
  const acts: string[] =
    key === 'r'
      ? ['view']
      : key === 'w'
        ? ['create', 'update']
        : key === 'a'
          ? dom === 'payments'
            ? ['approve', 'confirm_payment', 'execute']
            : ['approve']
          : key === 'd'
            ? ['delete']
            : key === 'm'
              ? ['manage']
              : [key];
  // اعتماد الدفع عبر تأكيد الإيصالات يعيش تحت orders/bookings لا
  // تحت payments — يُفحص مع نطاق payments أيضًا.
  if (dom === 'payments' && key === 'a') {
    for (const c of [
      'orders.confirm_payment',
      'bookings.confirm_payment',
      'refunds.execute',
    ]) {
      if (codes.includes(c)) return true;
    }
  }
  return acts.some((a) => codes.includes(`${dom}.${a}`));
}

/** عدد الخانات المعلّمة في مصفوفة الأدوار لمصفوفة أكواد مخزنة —
 *  نفس إسقاط _rolePerms في الواجهة حرفيًا (manage ← 4 خانات،
 *  create/update ← خانة w واحدة، والأكواد خارج المجالات الثمانية
 *  لا تُحتسب). القائمة المنسدلة تعرض هذا العدد لا طول المصفوفة،
 *  وإلا ظهر «7 مقابل 4» و «15 مقابل 8» كما في التدقيق. */
export function roleMatrixTickCount(codes: string[]): number {
  const ticks = new Set<string>();
  const domMap: Record<string, string> = {
    orders: 'orders',
    vendors: 'merchants',
    merchants: 'merchants',
    categories: 'cats',
    cats: 'cats',
    subscriptions: 'subs',
    subs: 'subs',
    ads: 'ads',
    bookings: 'bookings',
    payments: 'payments',
    marketing: 'marketing',
    // R2-D501: صف الكوبونات في المصفوفة — خانة «إدارة» وحدها هي الفعّالة.
    coupons: 'coupons',
  };
  const grant = (dom: string, keys: string[]) => {
    for (const k of keys) ticks.add(`${dom}.${k}`);
  };
  for (const raw of codes) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    if (s === '*') {
      for (const d of Object.keys(ROLE_MATRIX_DOMAINS))
        grant(d, ['r', 'w', 'a', 'd']);
      continue;
    }
    const parts = s.split('.');
    const dom = domMap[parts[0]] || null;
    if (!dom) continue;
    const act = parts[1] || '';
    // R2-D501: coupons.manage خانة واحدة («إدارة») في المصفوفة، لا أربع.
    if (dom === 'coupons' && act === 'manage') grant(dom, ['m']);
    else if (act === '*' || act === 'manage') grant(dom, ['r', 'w', 'a', 'd']);
    else if (act === 'view' || act === 'read') grant(dom, ['r']);
    else if (
      act === 'create' ||
      act === 'edit' ||
      act === 'update' ||
      act === 'write'
    )
      grant(dom, ['w']);
    else if (act === 'approve') grant(dom, ['a']);
    else if (act === 'delete' || act === 'del') grant(dom, ['d']);
  }
  return ticks.size;
}

/** أي عدّادات لوحة المعلومات يجوز لهذه الصلاحيات رؤيتها؟ عدّاد
 *  يُحجب يعود null لا 0 خاطئًا (F16: منى رأت طلبات 0 / حجوزات 0
 *  بينما المحاسب رأى 17 / 13 — مرآة محلية فارغة لا عدّاد حقيقي). */
export function dashboardCounterVisibility(permissions: string[]): {
  users: boolean;
  orders: boolean;
  bookings: boolean;
} {
  const has = (code: string) =>
    permissions.includes('*') || permissions.includes(code);
  return {
    users: has('admin.reports'),
    orders: has('orders.view'),
    bookings: has('bookings.view'),
  };
}

/** دمج حفظ المصفوفة (خريطة {domain: {r,w,a,d,m}}) مع الأكواد
 *  الحالية للدور: الخريطة لا تعبّر إلا عن المجالات الثمانية،
 *  فحفظها كان يحذف بصمت كل ما عداها (admin.reports للمحاسب،
 *  tickets/tasks/ops للدعم…) — أول نقرة في المصفوفة كانت تسلب
 *  الدور صلاحيات لا تراها الشاشة أصلًا. القاعدة: كود تُعيد
 *  الخريطة التعبير عنه (نطاقه من الثمانية ولاحقته من
 *  view/create/update/approve/delete/manage) يستبدل بما في الخريطة
 *  — والغائب من الثمانية عن الخريطة يُفرَّغ؛ وما عداه يُحفظ كما هو.
 *  المصفوفة الكاملة (array) تستبدل كل شيء كما قبل — فهي الحقيقة الكاملة الصريحة. */
export function mergeRolePermissionsFromMap(
  existing: string[],
  map: unknown,
): string[] {
  const fresh = rolePermissionsFromMap(map);
  // خريطة فارغة صراحةً تعني «بلا صلاحيات» (نفس عقد permsOf) —
  // لا دمج هنا وإلا استحال مسح دور من المصفوفة.
  if (map && typeof map === 'object' && Object.keys(map).length === 0) {
    return [];
  }
  // قرار جولة إصلاح تدقيق الأدوار (F15 B15-6): الخريطة بيان كامل
  // عن المجالات الثمانية — نطاق من الثمانية غائب عن الخريطة
  // يُفرَّغ (صفر خانات)، فيُزال كوده المخزن. أما الأكواد خارج
  // الثمانية (admin.reports، tickets، tasks، ops، products،
  // notifications، deliveries…) فلا تلمسها الخريطة إطلاقًا — هذا
  // ما يحمي إصلاح الثغرة الأصلية (حفظ المصفوفة كان يحذفها بصمت).
  // واجهة المالك ترسل دائمًا الخريطة كاملة من _rolePerms (كل نطاق
  // يحمل فيه الدور أكوادًا مذكور)، فلا يمسح حفظها شيئًا بالخطأ.
  const MATRIX_ACTIONS: ReadonlySet<string> = new Set([
    'view',
    'create',
    'update',
    'approve',
    'delete',
    'manage',
  ]);
  const mapKeys = new Set(
    map && typeof map === 'object' ? Object.keys(map) : [],
  );
  const kept = (existing ?? []).filter((c) => {
    if (typeof c !== 'string' || !c.trim()) return false;
    const i = c.lastIndexOf('.');
    if (i <= 0) return true;
    const dom = c.slice(0, i);
    const suffix = c.slice(i + 1);
    // قابل للتعبير في الخريطة ⟺ نطاقه من الثمانية ولاحقته فعل
    // مصفوفة — مذكورًا كان في الخريطة أم غائبًا عنها (الغائب
    // يُفرَّغ). غير ذلك لا تستطيع الخريطة لمسه فيُحفظ.
    // R2-D501: نطاق مذكور صراحةً في الخريطة (مثل coupons حين يعلّم
    // المالك خانة «إدارة» أو يلغيها من الشاشة) يُعاد التعبير عنه
    // كذلك — فالمنح والسحب من المصفوفة يعملان — بينما أي كود نطاقه
    // غائب عن الخريطة (couriers/reviews/coupons عند حفظ خانة أخرى
    // من عميل قديم) يُحفظ كما هو ولا يُمسح بصمت أبدًا. وكود كامل
    // مذكور كمفتاح بذاته (admin.reports…) يُعاد التعبير عنه بخانته.
    const expressible =
      (MATRIX_SERVER_DOMAINS.has(dom) || mapKeys.has(dom)) &&
      MATRIX_ACTIONS.has(suffix);
    const explicitFullCode = mapKeys.has(c);
    return !expressible && !explicitFullCode;
  });
  return [...new Set([...kept, ...fresh])].sort();
}

// ---------------------------------------------------------------------------
// الأدوار المبدئية (المصدر الوحيد للحقيقة — كان نسختان: واحدة في
// AdminService وواحدة مضمّنة في seed.ts تطلب التعليقات «أبقهما
// متزامنتين». الآن مصدر واحد يستورده الاثنان).
//
// تحقق F13c: كل مجموعة تطابق وصفها تمامًا — بلا admin.*، بلا
// اعتماد دفع (orders/bookings.confirm_payment)، بلا تنفيذ استرداد
// (refunds.execute)، بلا اعتماد أنشطة/مسؤولي توصيل، بلا إدارة
// أقسام. الأكواد خارج مجالات المصفوفة الثمانية (مثل admin.reports
// و tickets.manage) حقيقية ومقصودة وتفرضها الحرّاس — المصفوفة
// هي التي لا تعرضها، لا الأدوار زائدة عنها.
// ---------------------------------------------------------------------------

/** «موظف استقبال» — 7 أكواد مخزنة = 4 خانات في المصفوفة (الأقسام،
 *  أصحاب الأنشطة، الطلبات، الحجوزات) + products/notifications/
 *  deliveries.view التي لا عمود لها في المصفوفة. */
export const VENDOR_RECEPTIONIST_PERMISSIONS: string[] = [
  'orders.view',
  'bookings.view',
  'products.view',
  'vendors.view',
  'categories.view',
  'notifications.view',
  'deliveries.view',
];

/** الأدوار الثلاثة التي يرسلها نموذج الموظف بالاسم. */
export const STAFF_ROLE_DEFS: {
  name: string;
  description: string;
  permissions: string[];
}[] = [
  {
    name: 'role-content',
    description:
      'مدير محتوى: إدارة الإعلانات والمحتوى والأقسام قراءةً — بلا مدفوعات وبلا إيرادات',
    permissions: [
      'orders.view',
      'bookings.view',
      'products.view',
      'vendors.view',
      'categories.view',
      'ads.view',
      'ads.manage',
      'badges.view',
      'tickets.view',
      'notifications.view',
      'myorders.view',
      'deliveries.view',
      'addresses.manage',
      'hall-pricing.view',
      'viewing.view',
    ],
  },
  {
    name: 'role-accountant',
    description:
      'محاسب: قراءة الاشتراكات والاستردادات والتقارير المالية وقائمة الدخل ومقارنة الفترات والمصروفات — بلا اعتماد وبلا تنفيذ دفع',
    permissions: [
      'orders.view',
      'bookings.view',
      'products.view',
      'vendors.view',
      'subscriptions.view',
      'refunds.view',
      'admin.reports',
      'wallet.view',
      'notifications.view',
      'myorders.view',
      'deliveries.view',
      'addresses.manage',
      'hall-pricing.view',
      'viewing.view',
      // قائمة الدخل (شريحة 1 من 8، 2026-12-08): قراءة فقط — بلا
      // مقارنة الفترات (شريحة 2 من 8، 2026-12-08): قراءة فقط — بلا
      // budget.manage (إدارة الميزانية للمالك أو لمن يُمنح الإدارة).
      // شريحة تصدير التقارير (ميزانية الشركة): قراءة الميزانية
      // والمصروفات فقط — بلا budget.manage/expenses.manage.
      'budget.view',
      'expenses.view',
      // مصروفات متكررة (شريحة الميزانية 7/8): المحاسب يقرأ القواعد
      // والتذكيرات فقط — بلا إدارة قواعد ولا توليد (budget.manage).
    ],
  },
  {
    name: 'role-support',
    description:
      'موظف دعم فني: تذاكر الدعم والمهام ومركز العمليات — بلا مدفوعات وبلا إيرادات',
    permissions: [
      'tickets.view',
      'tickets.manage',
      'tickets.assign',
      'tasks.manage',
      'ops.view',
      'orders.view',
      'bookings.view',
      'vendors.view',
      'products.view',
      'notifications.view',
      'myorders.view',
      'deliveries.view',
      'addresses.manage',
      'badges.view',
    ],
  },
  // ChatGPT roles plan (Ahmed approved 2026-12-15): the two platform
  // manager presets. Separation of duties is the point — operations
  // runs the marketplace but touches no money execution/reporting;
  // finance runs money but approves no vendor/courier and manages no
  // categories/employees. Neither can grant permissions (owner-only
  // grant rule), neither holds admin.users/roles/config/reset/backup
  // or any *.delete, and self-dealing guards still block deciding
  // their own money/status.
  {
    name: 'role-operations-manager',
    description:
      'مدير عمليات المنصة: اعتماد الأنشطة ومسؤولي التوصيل والأقسام والتذاكر والمهام — بلا تنفيذ مالي وبلا تقارير مالية وبلا منح صلاحيات',
    permissions: [
      'vendors.view',
      'vendors.approve',
      'vendors.manage',
      'couriers.approve',
      'couriers.manage',
      'categories.view',
      'categories.manage',
      'orders.view',
      'bookings.view',
      'products.view',
      'tickets.view',
      'tickets.manage',
      'tickets.assign',
      'tasks.manage',
      'ops.view',
      'ads.view',
      'ads.manage',
      'badges.view',
      'badges.manage',
      'employees.view',
      'notifications.view',
      'deliveries.view',
      'user_reports.view',
      'user_reports.manage',
    ],
  },
  {
    name: 'role-finance-manager',
    description:
      'مدير مالية المنصة: التقارير المالية والاشتراكات والاستردادات والميزانية والمصروفات — بلا اعتماد أنشطة وبلا إدارة أقسام/موظفين وبلا منح صلاحيات',
    permissions: [
      'admin.reports',
      'subscriptions.view',
      'subscriptions.manage',
      'refunds.view',
      'refunds.execute',
      'wallet.view',
      'payments.view',
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
      'settlements.view',
      'receipts.view',
      'employee_commissions.view',
      'orders.view',
      'bookings.view',
      'vendors.view',
      'products.view',
      'notifications.view',
      'deliveries.view',
    ],
  },
];

// ---------------------------------------------------------------------------
// ChatGPT roles plan (Ahmed approved 2026-12-15) — the 8 principal
// roles and how each maps onto the EXISTING capacity model (no new
// role column: capacities are earned records + custom roles + team
// rows, resolved per request in rbac.effectivePermissions).
// ---------------------------------------------------------------------------
export const PRINCIPAL_ROLES: {
  key: string;
  nameAr: string;
  source: string;
  template: string | null;
}[] = [
  {
    key: 'platform_super_admin',
    nameAr: 'مالك المنصة',
    source: "users.role='admin' → '*'",
    template: null,
  },
  {
    key: 'platform_operations_manager',
    nameAr: 'مدير عمليات المنصة',
    source: 'custom role (owner-assigned)',
    template: 'role-operations-manager',
  },
  {
    key: 'platform_finance_manager',
    nameAr: 'مدير مالية المنصة',
    source: 'custom role (owner-assigned)',
    template: 'role-finance-manager',
  },
  {
    key: 'vendor_owner',
    nameAr: 'صاحب النشاط',
    source: 'owns ≥1 approved vendor (multi-activity allowed)',
    template: null,
  },
  {
    key: 'vendor_manager',
    nameAr: 'مدير النشاط',
    source: 'vendor team row, role=manager',
    template: 'manager',
  },
  {
    key: 'employee',
    nameAr: 'موظف',
    source: 'platform custom role OR vendor team row',
    template: 'staff',
  },
  {
    key: 'customer',
    nameAr: 'عميل',
    source: 'every account base capacity',
    template: null,
  },
  {
    key: 'courier',
    nameAr: 'مسؤول توصيل',
    source: 'approved courier record (company or حر)',
    template: null,
  },
];

/** Employee role templates for a vendor/company team (Ahmed: vendor
 *  has options over his own employees, scoped to his work only).
 *  Every code must stay inside TEAM_GRANTABLE_PERMISSIONS (vendor/
 *  courier base minus admin-only) — pinned by unit test against
 *  rbac.ts. No template carries vendor_team.manage or
 *  vendors.update_own: granting permissions and the activity's own
 *  identity/payment details stay with the activity owner alone.
 *  Separation: cashier confirms receipts, accountant only reads
 *  money — one person should not do both by template. These raw
 *  lists are the role's full capability; the DEFAULT grant
 *  (employeeTemplatePermissions) strips every sensitive code
 *  (SENSITIVE_TEAM_PERMISSIONS) — sensitive is explicit-only. */
export const EMPLOYEE_ROLE_TEMPLATES: Record<
  string,
  {
    nameAr: string;
    description: string;
    permissions: string[];
  }
> = {
  manager: {
    nameAr: 'مدير نشاط',
    description:
      'يدير طلبات وحجوزات ومنتجات النشاط ويؤكد الإيصالات — بلا منح صلاحيات وبلا بيانات دفع النشاط',
    permissions: [
      'orders.view',
      'orders.update_status',
      'orders.cancel',
      'orders.confirm_payment',
      'bookings.view',
      'bookings.cancel',
      'bookings.reschedule',
      'bookings.confirm_payment',
      'products.view',
      'products.create',
      'products.update',
      'products.delete',
      'deliveries.view',
      'deliveries.assign',
      'payments.view',
      'refunds.view',
      'refunds.cash_proof',
      'wallet.view',
      'subscriptions.view',
      'service_requests.view',
      'service_requests.manage',
      'hall-pricing.view',
      'hall-pricing.manage',
      'viewing.view',
      'viewing.manage',
      'resources.create',
      'jobs.create',
      'vendors.view',
      'categories.view',
      'notifications.view',
      'ads.view',
      'ads.create',
    ],
  },
  supervisor: {
    nameAr: 'مشرف',
    description:
      'يشرف على الطلبات والحجوزات والمنتجات والإسناد — بلا تأكيد إيصالات وبلا حذف منتجات',
    permissions: [
      'orders.view',
      'orders.update_status',
      'orders.cancel',
      'bookings.view',
      'bookings.cancel',
      'bookings.reschedule',
      'products.view',
      'products.create',
      'products.update',
      'deliveries.view',
      'deliveries.assign',
      'payments.view',
      'refunds.view',
      'service_requests.view',
      'service_requests.manage',
      'vendors.view',
      'categories.view',
      'notifications.view',
      'subscriptions.view',
    ],
  },
  sales: {
    nameAr: 'موظف مبيعات',
    description: 'منتجات وطلبات وطلبات خدمة — بلا مدفوعات وبلا تأكيد إيصالات',
    permissions: [
      'orders.view',
      'orders.update_status',
      'bookings.view',
      'products.view',
      'products.create',
      'products.update',
      'service_requests.view',
      'service_requests.manage',
      'vendors.view',
      'categories.view',
      'notifications.view',
      'deliveries.view',
      'ads.view',
      'ads.create',
    ],
  },
  receptionist: {
    nameAr: 'موظف استقبال',
    description:
      'رؤية الطلبات والحجوزات وإعادة الجدولة — بلا تأكيد دفع وبلا إيرادات',
    permissions: [
      'orders.view',
      'bookings.view',
      'bookings.create',
      'bookings.reschedule',
      'products.view',
      'vendors.view',
      'categories.view',
      'notifications.view',
      'deliveries.view',
      'service_requests.view',
    ],
  },
  cashier: {
    nameAr: 'كاشير',
    description:
      'تأكيد إيصالات الطلبات والحجوزات وعرض المدفوعات — بلا إدارة منتجات',
    permissions: [
      'orders.view',
      'orders.confirm_payment',
      'bookings.view',
      'bookings.confirm_payment',
      'payments.view',
      'refunds.view',
      'wallet.view',
      'products.view',
      'notifications.view',
    ],
  },
  accountant: {
    nameAr: 'محاسب النشاط',
    description:
      'قراءة مدفوعات واشتراكات واستردادات النشاط فقط — بلا تأكيد إيصالات (فصل مهام عن الكاشير)',
    permissions: [
      'payments.view',
      'subscriptions.view',
      'refunds.view',
      'wallet.view',
      'orders.view',
      'bookings.view',
      'products.view',
      'vendors.view',
      'notifications.view',
    ],
  },
  staff: {
    nameAr: 'موظف',
    description: 'رؤية أساسية لطلبات وحجوزات ومنتجات النشاط',
    permissions: [
      'orders.view',
      'bookings.view',
      'products.view',
      'notifications.view',
    ],
  },
};

/** Sensitive team permissions — disabled by default for employees
 *  (OPEN POLICY reserved to Ahmed, DESIGN AGREED batch1). Canonical
 *  union of the frontend TEAM_PERMS `sensitive` flags and the backend
 *  catalogue `moneySensitive` flags (rbac.ts derives its flag from
 *  this set, so the two cannot drift apart again). A sensitive code
 *  reaches an employee ONLY by the activity owner's explicit grant
 *  (an explicit permissions list / switch / timed window) — never
 *  from a role template, preset, or an omitted permissions field. */
export const SENSITIVE_TEAM_PERMISSIONS: ReadonlySet<string> = new Set([
  'orders.cancel',
  'products.delete',
  'bookings.cancel',
  'resources.create',
  'payments.view',
  'orders.confirm_payment',
  'bookings.confirm_payment',
  'refunds.view',
  'refunds.create',
  'refunds.cash_proof',
  'subscriptions.view',
  'wallet.view',
  'hall-pricing.manage',
  // Emergency delegation (R6 2026-12-17): vendor_team.manage + an
  // owner-granted <=72h resource-scoped delegation record lets a
  // non-owner edit other members' scheduling grants inside scope —
  // sensitive, explicit owner grant only, never a template default.
  'vendor_team.manage',
  'vendor_team.view',
  'vendor_team.grant',
  // Own-activity delegation (Ahmed 2026-12-15: a vendor may grant ANY
  // permission to his own employees, scoped to his activity): these
  // destructive/money codes are team-grantable ONLY through an
  // explicit grant on that activity's team row (rbac TEAM_GRANTABLE +
  // teamGrantsAll row scoping) and are sensitive, so templates/
  // presets/defaults never carry them.
  'coupons.manage',
  'orders.delete',
  'bookings.delete',
  'deliveries.delete',
  'service_requests.delete',
  'reviews.delete',
  'ads.manage',
  'ads.delete',
  'refunds.execute',
  'viewing.delete',
]);

/** Drop every sensitive code — the disabled-by-default filter for
 *  any default/preset grant. Explicit owner grants do NOT pass
 *  through here (keep-both: explicit sensitive grant stays legal). */
export function withoutSensitiveTeamPermissions(codes: string[]): string[] {
  return codes.filter((c) => !SENSITIVE_TEAM_PERMISSIONS.has(c));
}

/** DEFAULT template permissions for a team role name, or null when
 *  the role has no template (courier — affiliation is its own
 *  flow). Backend enforcement of sensitive-off-by-default: the raw
 *  EMPLOYEE_ROLE_TEMPLATES describe the role's full capability, but
 *  what an invitation/preset grants by default never includes a
 *  sensitive code — the owner adds those explicitly, one by one. */
export function employeeTemplatePermissions(role: string): string[] | null {
  const t = EMPLOYEE_ROLE_TEMPLATES[role];
  return t ? withoutSensitiveTeamPermissions(t.permissions) : null;
}

/** قاعدة أحمد (2026-12-11 19:37) ألغت «سقف منح = صلاحيات المانح»
 *  (permissionsBeyondCeiling القديمة): موظف المنصة لا يمنح أصلًا
 *  مهما كانت صلاحياته، فالحارس بقى assertPlatformOwnerOnly في
 *  rbac.ts — مالك المنصة بس يمنح/يعدّل/يسحب صلاحيات موظفيه. */
