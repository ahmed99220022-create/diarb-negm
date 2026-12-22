// Server-enforced RBAC (Ahmed 2026-11-25 20:14).
// The SAME permission model the frontend uses: read/write/approve/delete
// per section, managed by Ahmed (super admin) from the admin panel via the
// `roles` table. The `roles` table is the SINGLE source of truth — the
// server loads the caller's effective permissions from the DB on every
// guarded request, so a change Ahmed makes in the panel applies
// immediately, and no role can bypass the server by calling the API
// directly (the frontend only HIDES UI; the server DECIDES).
//
// Permission codes: "<section>.<action>"
//   sections: orders, bookings, products, vendors, categories, deliveries,
//             couriers, subscriptions, addresses, notifications,
//             admin.users, admin.reports, admin.config, admin.roles,
//             admin.audit, admin.delivery_fees,
//             jobs, seekers (fix round 8 — jobs board)
//   actions: view, create, update, approve, delete, manage
// Wildcard "*" = everything (super_admin only).
import {
  Injectable,
  CanActivate,
  ExecutionContext,
  SetMetadata,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  type EntityTarget,
  type FindOptionsSelect,
  type ObjectLiteral,
} from 'typeorm';
import {
  RoleEntity,
  User,
  Vendor,
  Courier,
  Employee,
  VendorTeamMember,
  OptionToggle,
  Order,
  Booking,
  BookableResource,
  Product,
  RefundRequest,
  Delivery,
  Subscription,
  SubscriptionPaymentReceipt,
  PaymentReceipt,
  AdCampaign,
  Job,
  JobApplication,
  ViewingRequest,
  ServiceRequest,
  Settlement,
  Coupon,
  Review,
  CommissionStatement,
  type TeamPermissionWindow,
} from './entities';
import type { AuthedUser } from './common';
import { isGrantExpired, effectiveAccountStatus } from './grant-duration';
import { SENSITIVE_TEAM_PERMISSIONS } from './role-permissions';
import {
  resolveOptionToggle,
  toggleScopeId,
  type OptionToggleRow,
  type OptionToggleScope,
} from './option-toggles';
import { platformOwnerEmail } from './platform-owner';
import {
  emergencyDelegationState,
  normalizeEmergencyDelegation,
  DELEGATED_SCHEDULING_PERMISSIONS,
} from './emergency-delegation';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fail-closed DB-error classification (Hassan batch 2 + Claude,
 *  2026-12-21). ONLY a proven PostgreSQL 42P01 (undefined_table —
 *  code deployed before its migration ran) may be tolerated as
 *  "no rows"; the code must arrive in the structured `code` field
 *  (TypeORM wraps the pg error as `driverError`), never inferred
 *  from a message substring. Every other DB failure (timeout
 *  57014, connection loss, …) is NOT "not found": scope/toggle
 *  resolution must deny, never fall back to caller-supplied
 *  vendorId or to the un-vetoed base permission set. */
export function isProvenMissingTableError(e: unknown): boolean {
  const err = e as {
    code?: unknown;
    driverError?: { code?: unknown } | null;
  } | null;
  return err?.code === '42P01' || err?.driverError?.code === '42P01';
}

export const SCOPE_RESOLUTION_DENIED =
  'تعذّر التحقق من نطاق النشاط — الإجراء مرفوض احتياطيًا';

/** One scope-resolution row read: a missing row is `null`, a proven
 *  missing table is `null`, and ANY other DB error denies with 403
 *  instead of masquerading as "row not found" (which used to let a
 *  caller-supplied ?vendorId=/body vendorId establish the target). */
export async function findScopeRow<T>(
  ds: DataSource | EntityManager,
  entity: EntityTarget<T>,
  where: Record<string, unknown>,
  select?: Record<string, boolean>,
): Promise<T | null> {
  try {
    // T may be a plain row interface (ScopeTargetRow), which does
    // not satisfy TypeORM's ObjectLiteral index signature; the
    // entity target itself is always a real entity class.
    const repo = ds.getRepository(entity as EntityTarget<ObjectLiteral>);
    return (await repo.findOne({ where, select })) as T | null;
  } catch (e) {
    if (isProvenMissingTableError(e)) return null;
    throw new ForbiddenException(SCOPE_RESOLUTION_DENIED);
  }
}

/** Explicit platform authority levels (2026-12-21, documented
 *  decision — see the policy table at assertPlatformOwnerOnly):
 *   - 'platform-owner': DB role admin AND the owner email
 *     (platformOwnerEmail()), re-read from the DB. Ahmed alone.
 *   - 'admin': DB role admin with any other email. Holds the '*'
 *     wildcard for NAMED delegable operations, but is NOT the
 *     owner identity: no permission granting, no destructive
 *     execution, no self-dealing exemption, no acting on the
 *     owner or another admin, no kill-switch exemption.
 *   - 'delegated': non-admin holding an explicit granted code
 *     (custom role / team row), scoped exactly as granted.
 *   - 'none': no platform authority beyond earned capacities. */
export type PlatformAuthorityLevel =
  'platform-owner' | 'admin' | 'delegated' | 'none';

export function platformAuthorityLevel(
  dbUser: { role?: string | null; email?: string | null } | null | undefined,
  delegated = false,
): PlatformAuthorityLevel {
  if (dbUser?.role === 'admin') {
    return (dbUser.email ?? '').trim().toLowerCase() === platformOwnerEmail()
      ? 'platform-owner'
      : 'admin';
  }
  return delegated ? 'delegated' : 'none';
}

/** True only for the Platform Owner identity row: DB role admin AND
 *  the owner email. THE single definition (adversarial audit2
 *  2026-12-21: a merge duplicated it and broke the build) — shared
 *  by every owner-only execution check so "admin" alone can never
 *  drift back into meaning "owner". */
export function isPlatformOwnerRow(
  dbUser: { role?: string | null; email?: string | null } | null | undefined,
): boolean {
  return platformAuthorityLevel(dbUser) === 'platform-owner';
}

/** Express request shape PermissionsGuard reads/writes (no `any`). */
interface PermissionsRequest {
  user?: AuthedUser;
  effectivePermissions?: string[];
  scopeVendorId?: string | null;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: { vendorId?: unknown } | null;
  path?: string;
  url?: string;
  originalUrl?: string;
  method?: string;
}

/** Minimal row shape the scope resolver reads across entity types:
 *  every field optional because each entity carries only its own
 *  subset (vendor rows have no vendorId, deliveries no userId…). */
/** One row of the capacity-count query (count(*) arrives as a
 *  string from pg, hence string | number before Number()). */
interface CapacityCountRow {
  av: string | number;
  sv: string | number;
  ac: string | number;
  sc: string | number;
}

interface ScopeTargetRow {
  id?: string | null;
  ownerId?: string | null;
  vendorId?: string | null;
  userId?: string | null;
  resourceId?: string | null;
  jobId?: string | null;
  orderId?: string | null;
  courierId?: string | null;
}

/** Base role rows (mirrors backup-math BASE_ROLE_NAMES). */
export const BASE_ROLE_NAMES: readonly string[] = [
  'admin',
  'customer',
  'vendor',
  'courier',
];
export function isBaseRoleName(name: string | null | undefined): boolean {
  return !!name && BASE_ROLE_NAMES.includes(name.trim().toLowerCase());
}

export const PERMISSIONS_KEY = 'permissions';
export const RequirePermissions = (...perms: string[]) =>
  SetMetadata(PERMISSIONS_KEY, perms);

/** Base permissions per primary role. Admin-created custom roles (roles table)
 *  override these for staff users; super_admin always has "*". */
export const BASE_ROLE_PERMISSIONS: Record<string, string[]> = {
  admin: ['*'],
  customer: [
    'vendors.create',
    'orders.create',
    'orders.view',
    'orders.cancel',
    'bookings.create',
    'bookings.view',
    'bookings.cancel',
    'products.view',
    'vendors.view',
    'categories.view',
    'addresses.manage',
    'notifications.view',
    'deliveries.view',
    'badges.view',
    'tickets.create',
    'tickets.view',
    'ads.view',
    'myorders.view',
    // R35 F-Ads (D6): ordinary residents may post classifieds
    // (kind 'listing') — the owner-approval gate still applies, and
    // a sponsored campaign still requires owning the vendor (checked
    // in createAd); the permission alone buys no campaign.
    'ads.create',
    // Fix round 14 (B4): hall pricing quote + viewing requests —
    // any signed-in user may ask a hall's price and request a viewing.
    'hall-pricing.view',
    'viewing.create',
    'viewing.view',
    // Fix round 8 — jobs board: any signed-in user may apply to a job
    // and publish a seeker profile.
    'jobs.apply',
    'seekers.create',
    // Fix round 14 — refunds-only wallet: the customer reads his
    // wallet + refund requests and files refund requests. There is
    // no top-up permission because no top-up exists anywhere.
    'refunds.create',
    'refunds.view',
    'wallet.view',
    // Fix round 15 follow-up (BD-NEW-1): home-service requests —
    // the customer files a request and reads his own; a vendor
    // reads/accepts the requests matching his service types.
    'service_requests.create',
    'service_requests.view',
  ],
  vendor: [
    'vendors.create',
    'resources.create',
    'orders.create',
    'orders.view',
    'orders.confirm_payment',
    'orders.update_status',
    'orders.cancel',
    'bookings.create',
    'bookings.view',
    'bookings.confirm_payment',
    'bookings.cancel',
    'bookings.reschedule',
    // فكرة 1 (موظفين التاجر): عرض مدفوعات النشاط صلاحية جانب تاجر
    // قابلة للمنح للموظف صراحةً — بلا منحها تبويب المدفوعات مخفي
    // عنه والـ API يرفضه (listVendorPayments/listPendingReceipts).
    'payments.view',
    'products.view',
    'products.create',
    'products.update',
    'products.delete',
    'vendors.view',
    'vendors.update_own',
    'categories.view',
    'addresses.manage',
    'notifications.view',
    'deliveries.view',
    'deliveries.assign',
    'subscriptions.view',
    'badges.view',
    'tickets.create',
    'tickets.view',
    'vendor_team.manage',
    // Authz decision 4 (2026-12-22): view = read-only team list
    // (manage implies it); grant = explicit ceiling code that lets a
    // delegated manager grant/revoke inside his own effective codes.
    // Both sensitive, explicit owner grant only (role-permissions).
    'vendor_team.view',
    'vendor_team.grant',
    'ads.create',
    'ads.view',
    'myorders.view',
    // Fix round 15 follow-up (BD-NEW-1): the vendor files requests
    // like any customer, and manages (accepts/assigns) the requests
    // matching his own service types.
    'service_requests.create',
    'service_requests.view',
    'service_requests.manage',
    // Fix round 14 (B4): the activity OWNER sets his own hall prices
    // and viewing hours (never the admin) and manages viewing requests.
    // Any signed-in user may request a viewing (like bookings.create).
    'hall-pricing.view',
    'hall-pricing.manage',
    'viewing.create',
    'viewing.view',
    'viewing.manage',
    // Fix round 8 — jobs board: a vendor posts jobs for his own business.
    'jobs.create',
    'jobs.apply',
    'seekers.create',
    // Fix round 14 — refunds-only wallet: the business reads his own
    // refund requests + settlement and submits cash-payout proof.
    'refunds.view',
    'refunds.cash_proof',
    'wallet.view',
  ],
  courier: [
    'vendors.create',
    'orders.create',
    'orders.view',
    'bookings.create',
    'bookings.view',
    'products.view',
    'vendors.view',
    'categories.view',
    'addresses.manage',
    'notifications.view',
    'deliveries.view',
    'deliveries.accept',
    'deliveries.update_status',
    'badges.view',
    'tickets.create',
    'tickets.view',
    'ads.view',
    'myorders.view',
    // Fix round 14 (B4): any signed-in user may request a viewing.
    'hall-pricing.view',
    'viewing.create',
    'viewing.view',
    // Fix round 8 — jobs board.
    'jobs.apply',
    'seekers.create',
    // Fix round 14 — refunds-only wallet: read-only for couriers too.
    'wallet.view',
    // Fix round 15 follow-up (BD-NEW-1): a courier files home-service
    // requests like any other customer.
    'service_requests.create',
    'service_requests.view',
  ],
};

export const ADMIN_PERMISSIONS = [
  'vendors.approve',
  'vendors.manage',
  'categories.manage',
  'couriers.approve',
  'couriers.manage',
  'subscriptions.manage',
  'admin.users',
  'admin.reports',
  'admin.config',
  'admin.roles',
  'admin.audit',
  'admin.delivery_fees',
  // Friend-prompt expansion (2026-11-25): admin-only management perms.
  'badges.manage',
  'tickets.manage',
  'tickets.assign',
  'tasks.manage',
  'ops.view',
  'ads.manage',
  'coupons.manage',
  'employees.manage',
  'departments.manage',
  'refunds.execute',
  // عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01):
  // view = قراءة تقرير العمولات (المالك الكل، والموظف بتاعه بس —
  // النطاق يُفرض في الخدمة)؛ manage = تحديد النسبة وتعليم السداد
  // وتغيير الجالب — الخدمة تعيد التحقق من دور المالك (assertOwner)
  // فالكود وحده لا يمنح موظفًا هذه الأفعال (نفس نمط عائلة F6).
  'employee_commissions.view',
  // Authz decision 2 (2026-12-22): view = own report only;
  // view_all = separate whole-team read grant (accountant/supervisor).
  'employee_commissions.view_all',
  'employee_commissions.manage',
  // Fix round 14 — refund review (approve/reject/cash) + wallet read.
  'refunds.view',
  'refunds.create',
  // مصروفات الشركة (Ahmed 2026-12-08 20:34): قراءة فقط وإدارة.
  'expenses.view',
  'expenses.manage',
  // الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، 2026-12-08):
  // قراءة المقارنة فقط، وتحديد/تعديل/مسح الميزانيات ونسخ الشهور.
  // مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8، Ahmed 2026-12-08):
  // قراءة القواعد والتذكيرات فقط، وإدارة القواعد والتوليد.
  // تنبيه دمج: شريحتا التدفق النقدي والتخطيطية سجلتا budget.view/
  // manage أيضًا بمعنى مختلف (تسجيل التكاليف / تحديد الميزانيات) —
  // عند الدمج يُوحَّد المعنى: budget.manage = كل إدارة الميزانية
  // (قواعد متكررة + ميزانيات + تسجيل تكاليف)، لا ثلاثة معانٍ.
  'budget.view',
  'budget.manage',
  // Fix round 3 (F6): owner-only hard deletes — admin role only.
  'orders.delete',
  'bookings.delete',
  // Fix round 4 (G2): owner-only support-ticket delete.
  'tickets.delete',
  // R64 (D1): owner-only hard deletes for the kinds that had no
  // delete route (reviews, subscriptions, deliveries, refund
  // requests, payment receipts, service requests, settlements,
  // delivery companies). Admin role only — like the F6 family, the
  // service also re-checks the DB role (assertOwner), so a custom
  // role granted one of these codes still cannot delete.
  'reviews.delete',
  'subscriptions.delete',
  'deliveries.delete',
  'refunds.delete',
  'receipts.delete',
  'service_requests.delete',
  'settlements.delete',
  'couriers.delete',
  // R64 Path A (D17/D21/D19): the owner-only platform reset + demo
  // seed, the single-object storage delete, and the two B7 per-entity
  // deletes (company tasks, user reports). Same owner-only rule as
  // the F6 family: the service re-checks the DB role (assertOwner).
  'admin.reset',
  'admin.seed_demo',
  'admin.storage',
  // النسخة الاحتياطية الكاملة (أحمد 2026-12-11): صلاحية واحدة ممنوحة
  // صراحةً تشمل الإنشاء/القائمة/التنزيل/الحذف — الممنوح ينزّل قاعدة
  // كاملة ويحذف نسخ المالك (الافتراضي الموثق حتى يقرر أحمد فصل الحذف
  // أو منع المنح). admin.* فلا تصلها فرق التجار أبدًا.
  'admin.backup',
  'company_tasks.delete',
  'user_reports.delete',
  // بلاغات المستخدمين (تدقيق صلاحيات 2026-12-14): عرض/حسم البلاغات
  // صلاحية مستقلة عن admin.reports المالية — المحاسب لا يحظر إعلانًا
  // ولا يعطّل نشاطًا لمجرد أنه يقرأ التقارير المالية.
  'user_reports.view',
  'user_reports.manage',
  // Adversarial audit 2026-12-21: these real route/service codes
  // were in NEITHER list, so the base-role strip (which only knew
  // ADMIN_ONLY) let them be written on the customer base row and
  // distributed to every customer. They are admin/financial codes:
  // explicit custom-role grant only, never a base role.
  'hosting.view',
  'hosting.pay',
  'stale_orders.cancel',
  'stale_orders.manage',
  'viewing.delete',
  'ads.delete',
];

/** D1 (fix-temppass, 2026-12-08) — is this user an ACTIVE employee?
 *  The orders/bookings read-all gate (unscopedStaffMayReadAll) cannot
 *  tell a matrix-role employee from a plain customer by permissions
 *  alone: the customer base itself carries orders.view / bookings.view,
 *  so the gate needs a staff signal. The old signal was
 *  User.customRoleId only — an employee whose powers come from the
 *  Employee record (job-title matrix, e.g. منى the receptionist) has
 *  no customRoleId and fell through to the scoped branch (own rows
 *  only = empty list while the dashboard shows platform counts).
 *  Suspended/terminated records never count: the gate must close the
 *  moment the record stops being active. */
export async function hasActiveEmployeeRecord(
  ds: DataSource,
  userId: string,
): Promise<boolean> {
  const emp = await ds.getRepository(Employee).findOne({ where: { userId } });
  return !!emp && emp.accountStatus === 'active';
}

/** Resolve a user's effective permissions from the DB (single source of truth).
 *  - admin role -> ['*']
 *  - customRoleId set (staff) -> that role's permissions (scoped to scopeVendorId)
 *  - otherwise -> base permissions of the primary role, UNION any DB role
 *    row whose name matches the primary role (so Ahmed can edit base roles too).
 *  R35 (D-62 / delivery D1) — roles are NON-exclusive (spec): one account
 *  can be a vendor AND a courier AND a customer at once, and the single
 *  `role` column only names the PRIMARY one. The old code resolved from
 *  that column alone, so a vendor who was later approved as a courier
 *  kept the `vendor` column and lost `deliveries.accept` (403 on every
 *  accept), and vice versa. Now the effective set is the UNION of the
 *  base permissions of EVERY capacity the user actually holds:
 *  customer (every account WITHOUT a custom role — a custom role
 *  REPLACES the customer base, per the pinned R15 R-10 / F15 B15-6
 *  checks: a role holder's effective set is the role's permissions,
 *  not role + everything a customer can do), vendor (owns >= 1
 *  approved business, or a suspended one while the role column still
 *  says 'vendor' — B-05 vs B15-2), courier (approved courier record,
 *  or a suspended one while the role column still says 'courier'),
 *  plus the
 *  custom role when one is assigned, plus the DB role-row extras for
 *  each held role name.
 *  The `role` column stays as the display/primary role only; it no
 *  longer gates capabilities. */
export type EffectivePermissions = {
  permissions: string[];
  scopeVendorId: string | null;
  customRoleId: string | null;
  customRolePermissions: string[];
  /** Explicit authority level (see PlatformAuthorityLevel). '*'
   *  alone never proves owner identity — only 'platform-owner'
   *  (admin + owner email) does. */
  authorityLevel?: PlatformAuthorityLevel;
};

/** ONE timed-toggle registry (unification decision 2026-12-15):
 *  option_toggles (option-toggles.ts) is the only timed
 *  enable/disable engine for permission codes — global > vendor >
 *  employee/user veto hierarchy, lazy auto-revert. The dc8ab63
 *  AppConfig timed-options registry and the prio feature_toggles
 *  table were NOT carried into the unified candidate (duplicate
 *  registries for the same switches); platform feature switches
 *  stay in owner-options (different keys: orders/payments/news).
 *  At global/user/vendor scope an explicit disable vetoes the code
 *  here; an explicit enable never manufactures a permission (the
 *  only granting surface is the team context, teamOptionEnabled).
 *  Owner identity ('*') is never vetoed — lockout protection. */
export async function effectivePermissions(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  preloadedDbUser?: User | null,
): Promise<EffectivePermissions> {
  const base = await effectivePermissionsInner(ds, user, preloadedDbUser);
  // Only the Platform Owner identity is never vetoed (lockout
  // protection). A non-owner admin's '*' is the Admin level: the
  // guard still applies the global/user kill-switch to him per
  // required code (platformOptionVeto), so '*' here must not be
  // read as owner exemption by any caller.
  if (base.authorityLevel === 'platform-owner') return base;
  if (base.permissions.includes('*')) return base;
  if (!base.permissions.length) return base;
  const clauses: Array<{ scope: OptionToggleScope; scopeId: string }> = [
    { scope: 'global', scopeId: '' },
    { scope: 'user', scopeId: user.id },
  ];
  if (base.scopeVendorId) {
    clauses.push({
      scope: 'vendor',
      scopeId: toggleScopeId('vendor', { vendorId: base.scopeVendorId }),
    });
  }
  let rows: OptionToggleRow[] = [];
  try {
    rows = await optionToggleRows(
      ds,
      [...new Set([...base.permissions, ...base.customRolePermissions])],
      clauses,
    );
  } catch {
    // Fail closed (2026-12-21): optionToggleRows already tolerates
    // a PROVEN 42P01 (pre-migration table = no toggles). Any other
    // toggle-read failure (DB timeout, connection loss) must NOT
    // return the un-vetoed base set — a global/user disable could
    // be hiding behind the error. No permissions at all until the
    // toggle state is readable again.
    return { ...base, permissions: [], customRolePermissions: [] };
  }
  if (!rows.length) return base;
  const vetoed = (perm: string) =>
    resolveOptionToggle(
      rows.filter((r) => r.optionKey === perm),
      true,
    ).vetoed;
  return {
    ...base,
    permissions: base.permissions.filter((p) => !vetoed(p)),
    customRolePermissions: base.customRolePermissions.filter((p) => !vetoed(p)),
  };
}

async function effectivePermissionsInner(
  // R4-D440: EntityManager مقبول — كل الاستعلامات getRepository،
  // فيعمل الفحص على اتصال معاملة قائمة بدل احتجاز اتصال ثانٍ.
  ds: DataSource | EntityManager,
  user: AuthedUser,
  // BLOCKER-PERF: caller already loaded the DB user row this request
  // (listVendors) — reuse it instead of an identical re-load. Still
  // the DB row, never JWT claims.
  preloadedDbUser?: User | null,
): Promise<EffectivePermissions> {
  // The DB user is the single source of truth — the JWT only identifies the
  // user (id). The role MUST come from the DB: a token issued before Ahmed
  // approved a merchant (role customer) would otherwise keep resolving to
  // customer permissions forever, and the merchant could never add products
  // until he logged in again (found by E2E 2026-11-27).
  const dbUser =
    preloadedDbUser !== undefined
      ? preloadedDbUser
      : await ds.getRepository(User).findOne({ where: { id: user.id } });
  if (!dbUser)
    return {
      permissions: [],
      scopeVendorId: null,
      customRoleId: null,
      customRolePermissions: [],
      authorityLevel: 'none',
    };
  // R35 (D-68): a suspended (or otherwise non-active) account holds NO
  // permissions — the guard already rejects the request, but the
  // permission list itself must never grant anything to a suspended
  // user either (defence in depth; the frontend hides on this list).
  // إيقاف لمدة خلصت مدته = الحساب نشط تاني (grant-duration)؛
  // الحظر والإيقاف الدائم زي ما هما بالظبط.
  if (
    effectiveAccountStatus(dbUser.status, dbUser.statusExpiresAt) !== 'active'
  )
    return {
      permissions: [],
      scopeVendorId: null,
      customRoleId: null,
      customRolePermissions: [],
      authorityLevel: 'none',
    };
  if (dbUser.role === 'admin')
    return {
      permissions: ['*'],
      scopeVendorId: null,
      customRoleId: null,
      customRolePermissions: ['*'],
      authorityLevel: platformAuthorityLevel(dbUser),
    };
  // جولة إصلاح تدقيق الأدوار (فجوة الإيقاف المؤقت): موظف موقوف أو
  // منتهٍ يحتفظ بـ customRoleId في صف المستخدم، لكن صلاحيات الدور
  // يجب ألا تسري وهو غير نشط. الإيقاف مؤقت بطبيعته فلا يُمسح الدور
  // (ليعود تلقائيًا عند إعادة التفعيل) — بل يُتجاهل هنا فقط مع
  // نطاقه؛ أما الإنهاء فيمسحه updateEmployee نفسه. قدرات
  // التاجر/الكوريير المكتسبة لا تتأثر (تُحسب من السجلات لا من الدور).
  const empRow = await ds
    .getRepository(Employee)
    .findOne({ where: { userId: user.id } });
  // مدة منح الدور خلصت = الدور ونطاقه يتجاهلوا زي الموظف الموقوف
  // بالظبط (العمود يفضل لحد ما المالك يجدد/يسحب، والقدرات
  // المكتسبة تاجر/مندوب/عميل ترجع تشتغل عادي).
  const roleGrantExpired = isGrantExpired(dbUser.customRoleExpiresAt);
  const staffInactive =
    (!!empRow && empRow.accountStatus !== 'active') || roleGrantExpired;
  const customRoleId = staffInactive ? null : (dbUser.customRoleId ?? null);
  // Team L (staff provenance): scopeVendorId is meaningful ONLY as the
  // scope of an explicit custom-role grant. A stale scope on a plain
  // customer (role revoked / never assigned) must grant nothing — the
  // customer base itself carries orders.view, so scope alone used to
  // open that vendor's orders/PII. Refined below once the role row is
  // resolved (a base-role row is not a custom grant either).
  const scopeVendorId =
    !staffInactive && customRoleId ? (dbUser.scopeVendorId ?? null) : null;
  // Held capacities, from the records themselves — never from the role column
  // alone. An APPROVED record always counts (that is the D1 fix: a
  // courier-role user who owns an approved business keeps the vendor
  // base). A SUSPENDED record counts only while the user's role column
  // still names that role — the two pinned behaviours differ exactly
  // there: R18 B-05 suspends via PATCH /vendors/:id/status, which leaves
  // role='vendor', so the owner keeps the base and the SERVICE rejects
  // his create/update with the Arabic suspended-vendor 400 (R4-D502); F15 B15-2 revoke
  // suspends AND demotes the role column to 'customer'
  // (demoteIfNothingApproved), so the revoked user loses the base
  // entirely. 'pending' / 'rejected' records never held the capacity
  // (the role column stays 'customer' until approval).
  // BLOCKER-PERF: the four capacity counts in ONE round trip (same
  // predicates). Fake-DataSource unit specs without .query keep the
  // repository-count path.
  const [
    approvedVendorCount,
    suspendedVendorCount,
    approvedCourierCount,
    suspendedCourierCount,
  ] =
    typeof ds.query === 'function'
      ? await ds
          .query<CapacityCountRow[]>(
            `SELECT
           (SELECT count(*) FROM vendors WHERE "ownerId" = $1::uuid AND status = 'approved') AS av,
           (SELECT count(*) FROM vendors WHERE "ownerId" = $1::uuid AND status = 'suspended') AS sv,
           (SELECT count(*) FROM couriers WHERE "userId" = $1::text AND status = 'approved') AS ac,
           (SELECT count(*) FROM couriers WHERE "userId" = $1::text AND status = 'suspended') AS sc`,
            [user.id],
          )
          .then((r): [number, number, number, number] => [
            Number(r[0].av),
            Number(r[0].sv),
            Number(r[0].ac),
            Number(r[0].sc),
          ])
      : await Promise.all([
          ds
            .getRepository(Vendor)
            .count({ where: { ownerId: user.id, status: 'approved' } }),
          ds
            .getRepository(Vendor)
            .count({ where: { ownerId: user.id, status: 'suspended' } }),
          ds
            .getRepository(Courier)
            .count({ where: { userId: user.id, status: 'approved' } }),
          ds
            .getRepository(Courier)
            .count({ where: { userId: user.id, status: 'suspended' } }),
        ]);
  const hasVendorCapacity =
    approvedVendorCount > 0 ||
    (dbUser.role === 'vendor' && suspendedVendorCount > 0);
  const hasCourierCapacity =
    approvedCourierCount > 0 ||
    (dbUser.role === 'courier' && suspendedCourierCount > 0);
  // R35 correction (found by test-e2e.py R15 R-10 / F15 B15-6): a CUSTOM
  // role REPLACES the customer base — a staff holder's effective set is
  // the role's permissions, not role + everything a customer can do
  // (the pinned checks assert `vendors.create` / `bookings.view` are
  // ABSENT for a role-content / patched-role holder). The customer base
  // is unioned only when the user holds NO custom role. The EARNED
  // capacities still union in both cases: a receptionist who also owns
  // an approved business keeps the vendor base, and one who is also an
  // approved courier keeps the courier base (delivery D1).
  const heldRoles = customRoleId ? ([] as string[]) : ['customer'];
  if (hasVendorCapacity) heldRoles.push('vendor');
  if (hasCourierCapacity) heldRoles.push('courier');
  const perms = new Set<string>();
  for (const name of heldRoles) {
    for (const p of BASE_ROLE_PERMISSIONS[name] ?? []) perms.add(p);
  }
  // DB role-row extras for every held role (Ahmed can edit base roles).
  // NOTE: never query with an empty `where` array — TypeORM treats
  // `find({ where: [] })` as "no conditions" and returns EVERY role
  // row, including the seeded admin row holding ['*'] (that silently
  // granted owner powers to every custom-role holder with no vendor or
  // courier record — caught by the R35 probe, (3a)).
  const roleRows = heldRoles.length
    ? await ds.getRepository(RoleEntity).find({
        where: heldRoles.map((name) => ({ name })),
      })
    : [];
  // Team L (base-role least privilege): DB base-role rows are unioned
  // into EVERY holder of the capacity, so an admin-only code written
  // on the customer/vendor/courier row would reach everyone. Such
  // codes are stripped at read time (and refused at write time in
  // AdminService); they are grantable only via an explicit custom role.
  for (const r of roleRows)
    for (const p of r.permissions ?? []) {
      // Fail-closed classification: anything that is not a base
      // capability code is admin-only for base-row purposes, even
      // if a future code is forgotten from ADMIN_PERMISSIONS.
      if (isAdminOnlyPermission(p)) continue;
      perms.add(p);
    }
  if (customRoleId) {
    // Adv5 P2-1: a legacy row may carry the role NAME instead of a
    // UUID; looking that up by id reaches Postgres as a uuid cast
    // and 500s. Resolve by id only for a real UUID, else by name.
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        customRoleId,
      );
    const r = await ds.getRepository(RoleEntity).findOne({
      where: isUuid ? { id: customRoleId } : { name: customRoleId },
    });
    // Team L (staff provenance): a customRoleId resolving to a BASE
    // role row (admin/customer/vendor/courier) is not a staff grant —
    // the seeded admin row carries '*', so assigning it as a custom
    // role used to hand out owner powers. It resolves to NO custom
    // role (and no scope); the holder keeps only earned capacities.
    // '*' inside any custom role row is likewise never honoured: the
    // wildcard is the owner identity, not a grantable code.
    if (!r || isBaseRoleName(r.name)) {
      return {
        permissions: [...perms].sort(),
        scopeVendorId: null,
        customRoleId: null,
        customRolePermissions: [],
        authorityLevel: 'none',
      };
    }
    const customRolePermissions = [
      ...new Set((r.permissions ?? []).filter((p) => p !== '*')),
    ].sort();
    for (const p of customRolePermissions) perms.add(p);
    // F32: the returned customRoleId is the ACTIVE one (null while the
    // employee record is suspended/terminated) — the single source of
    // truth for the staff gates in commerce/admin, which must never
    // read the raw column (a suspended employee keeps the column value
    // but must lose the staff powers until re-activation).
    return {
      permissions: [...perms].sort(),
      scopeVendorId,
      customRoleId,
      customRolePermissions,
      authorityLevel: 'delegated',
    };
  }
  return {
    permissions: [...perms].sort(),
    scopeVendorId: null,
    customRoleId,
    customRolePermissions: [],
    authorityLevel: 'none',
  };
}

/** Admin-only permissions: codes in ADMIN_PERMISSIONS that NO base
 *  role (customer / vendor / courier) holds. Team membership must
 *  never grant one (see teamGrantsAll) — EXCEPT the own-activity
 *  codes in TEAM_OWN_ACTIVITY_PERMISSIONS, which a vendor may grant
 *  his own employees for his own activity's rows only. Every other
 *  admin-only code (admin.*, subscriptions.manage, vendors.*,
 *  couriers.*, budget/expenses…) stays with the platform owner and
 *  the custom roles he explicitly grants — never reachable by
 *  stuffing a string into a team row. */
const ADMIN_ONLY_PERMISSIONS: ReadonlySet<string> = new Set(
  ADMIN_PERMISSIONS.filter(
    (p) =>
      !Object.values(BASE_ROLE_PERMISSIONS).some((base) => base.includes(p)),
  ),
);

/** صلاحيات يقدر التاجر يمنحها لموظفينه/مناديبه (فكرة 2 — توضيحات
 *  أحمد 2026-12-10: «شركة التوصيل عندها كامل الصلاحيات تدي صلاحيات
 *  إيه ولمين من موظفينها/مناديبها، ضمن صلاحيات جانب التاجر؛
 *  admin-only تفضل محجوبة»). القائمة = كل صلاحيات جانبي التاجر
 *  والمندوب الأساسيتين، ناقص أي admin-only. المنح بيتحقق منه عند
 *  الكتابة (دعوة/تعديل فريق) فالصلاحية المحجوبة ما تتخزنش أصلًا،
 *  وحارس teamGrantsAll يفضل خط الدفاع التاني وقت القراءة. */
/** Team L (staff provenance) — platform-wide staff read: ONLY an
 *  explicit custom-role grant of the view code, unscoped. An active
 *  Employee record alone grants nothing (the customer base carries
 *  orders.view/bookings.view for OWN rows; treating role-less staff
 *  as platform readers exposed every order + customer PII). */
export function staffMayReadAll(
  eff: {
    scopeVendorId: string | null;
    customRoleId: string | null;
    customRolePermissions?: string[];
  },
  viewPerm: string,
): boolean {
  if (eff.scopeVendorId || !eff.customRoleId) return false;
  return (eff.customRolePermissions ?? []).includes(viewPerm);
}

/** Team L — scoped staff access to one vendor: the permission must
 *  come from the custom role itself (not the customer/vendor base
 *  union) and the scope must match; unscoped custom-role holders of
 *  the code may act platform-wide (explicit grant). */
export function staffMayAccessVendor(
  eff: {
    scopeVendorId: string | null;
    customRoleId: string | null;
    customRolePermissions?: string[];
  },
  vendorId: string | null,
  perm: string,
): boolean {
  if (!vendorId || !eff.customRoleId) return false;
  if (!(eff.customRolePermissions ?? []).includes(perm)) return false;
  return !eff.scopeVendorId || eff.scopeVendorId === vendorId;
}

/** Every code some base role (customer/vendor/courier) holds by
 *  design — the only codes a base role ROW may carry as extras. */
const BASE_PERMISSION_CODES: ReadonlySet<string> = new Set(
  Object.values(BASE_ROLE_PERMISSIONS).flat(),
);

/** Codes that must never sit on a base role row (least privilege):
 *  wildcard, admin.*, every admin-only code — and, fail-closed,
 *  ANY code no base role holds by design. The old list-only check
 *  leaked hosting.pay / stale_orders.manage / viewing.delete /
 *  ads.delete to every customer when written on the customer row
 *  (adversarial audit 2026-12-21); a forgotten future code must
 *  default to admin-only, not to mass distribution. Explicit
 *  custom-role grants are unaffected (they never pass through
 *  this check), and team own-activity codes stay team-grantable
 *  via TEAM_OWN_ACTIVITY_PERMISSIONS. */
export function isAdminOnlyPermission(code: string): boolean {
  return (
    code === '*' ||
    code.startsWith('admin.') ||
    ADMIN_ONLY_PERMISSIONS.has(code) ||
    !BASE_PERMISSION_CODES.has(code)
  );
}

/** Phase1A.3 (ads confinement) — platform-management codes a scoped
 *  merchant employee (custom role + scopeVendorId) must NEVER
 *  exercise, even when his custom role carries the code and even on
 *  his own scoped vendor: categories/budget/employees/roles/config/
 *  courier approval/tickets/tasks/company-expenses are platform
 *  staff work, not the scoped vendor's activity (admin.reports is
 *  the one exception — finance scopes it to the vendor). ads.manage
 *  / ads.delete belong here: banners, the ads report, ad packages
 *  and ad review/edit/delete are platform surfaces with no vendor
 *  target for assertScopeConfines to confine to, so without this
 *  entry a scoped holder passed the guard on all of them (and a
 *  review/edit of his own vendor's ad besides). Single source of
 *  truth shared by PermissionsGuard and assertOwnerOrGranted so the
 *  service-layer re-check cannot re-open what the guard closed. */
export const PLATFORM_ONLY_PERMISSIONS: ReadonlySet<string> = new Set([
  'categories.manage',
  'budget.view',
  'budget.manage',
  'employees.manage',
  'departments.manage',
  'expenses.view',
  'expenses.manage',
  'badges.manage',
  'couriers.approve',
  'couriers.manage',
  'couriers.delete',
  'tickets.manage',
  'tickets.assign',
  'tickets.delete',
  'tasks.manage',
  'company_tasks.delete',
  'user_reports.delete',
  'user_reports.view',
  'user_reports.manage',
  'employee_commissions.manage',
  'employee_commissions.view_all',
  'hosting.view',
  'hosting.pay',
  'ops.view',
  'things.view',
  'stale_orders.cancel',
  // Adversarial audit 2026-12-21: stale_orders.manage runs
  // platform-wide sweeps with no vendor target to confine to;
  // its sibling cancel was classified, manage was not, so a
  // scope-confined employee could trigger every sweep. Scoped
  // holders are denied; an UNSCOPED explicit grant (or the
  // owner/admin) still works — assertOwnerOrGranted applies the
  // same platform-only filter in the service layer.
  'stale_orders.manage',
  'vendors.approve',
  'vendors.create',
  'ads.manage',
  'ads.delete',
]);
export function isPlatformOnlyPermission(code: string): boolean {
  return (
    (code.startsWith('admin.') && code !== 'admin.reports') ||
    PLATFORM_ONLY_PERMISSIONS.has(code)
  );
}

/** أكواد يجوز للموظف المقيّد بنطاق نشاط استعمالها على نشاطه وحده،
 *  لكن مساراتها بلا هدف نشاط قابل للحلّ هي أسطح منصة كاملة
 *  (قوائم المشتركين/الدفتر/المستحقات، خطط/شرائح الاشتراك، حذف
 *  سجلات بلا نشاط…). الحارس كان يمرّرها لأن assertScopeConfines
 *  لا يجد vendorId فيعود بالسماح — فموظف مقيّد يحمل
 *  subscriptions.manage كان يقرأ دفتر المنصة كله. القاعدة: كود
 *  من هذه بلا هدف نشاط = 403 للمقيّد؛ والهدف داخل نطاقه يمرّ. */
export const SCOPED_NO_TARGET_PLATFORM_PERMISSIONS: ReadonlySet<string> =
  new Set([
    'subscriptions.manage',
    'subscriptions.delete',
    'vendors.manage',
    'refunds.execute',
    'refunds.delete',
    'orders.delete',
    'bookings.delete',
    'receipts.delete',
    'reviews.delete',
    'settlements.delete',
    'deliveries.delete',
    'service_requests.delete',
    'viewing.delete',
  ]);

/** Own-activity codes a vendor may explicitly grant his OWN employees
 *  (Ahmed 2026-12-15: «كل تاجر يقدر يدي أي صلاحيات لأي موظف عنده»,
 *  scoped to his activity only). These are admin-only platform-wide,
 *  so they enter the team set ONLY via this list, and the guard
 *  (teamGrantsAll) honours them ONLY when the route's :id row (or a
 *  coupon-create body / :vendorId param) resolves to the team row's
 *  vendor — platform-wide / vendor-less rows (platform coupon,
 *  courier review, banner/report/package surfaces, broadcast service
 *  request, refund dispute) never pass on a team grant, and a
 *  caller-supplied ?vendorId= never establishes the target for them.
 *  Platform codes stay withheld from teams entirely: admin.*,
 *  subscriptions.manage, vendors.manage/approve,
 *  couriers.approve/manage, budget/expenses codes and every other
 *  admin-only code not listed here. All of these are sensitive
 *  (SENSITIVE_TEAM_PERMISSIONS): explicit grant only, never a
 *  template/preset/default. Multi-activity isolation is the team
 *  row itself: a grant at activity A says nothing about activity B,
 *  even for the same owner/employee. */
export const TEAM_OWN_ACTIVITY_PERMISSIONS: ReadonlySet<string> = new Set([
  'coupons.manage',
  'orders.delete',
  'bookings.delete',
  'deliveries.delete',
  'service_requests.delete',
  // reviews-extra P1-4: reviews.delete is deliberately NOT here —
  // the reviewed activity's own team must never delete its public
  // reviews (conflict of interest, same rule as trust badges).
  // Platform owner / unscoped platform delegate only.
  'ads.manage',
  'ads.delete',
  'refunds.execute',
  'viewing.delete',
]);

export const TEAM_GRANTABLE_PERMISSIONS: ReadonlySet<string> = new Set([
  ...[
    ...(BASE_ROLE_PERMISSIONS.vendor ?? []),
    ...(BASE_ROLE_PERMISSIONS.courier ?? []),
  ].filter(
    (p) =>
      p !== '*' && !p.startsWith('admin.') && !ADMIN_ONLY_PERMISSIONS.has(p),
  ),
  ...TEAM_OWN_ACTIVITY_PERMISSIONS,
]);

/** خيارات موظف النشاط بمدة (أحمد 2026-12-15): صاحب النشاط يقدر
 *  يفعّل/يعطّل كل خيار لموظفينه الخاصين بنشاطه — تفعيلًا دائمًا
 *  (permissions/status) أو بمدة (permissionWindows: سماح/منع
 *  مؤقت لصلاحية واحدة أو للعضوية كلها code=null). الحكم وقت
 *  القراءة هنا بس — كل مواقع القرار تمر من المساعدات دي، والمنع
 *  يكسب دايمًا:
 *    effectiveActive = (status='active' أو سماح عضوية شغّال)
 *                      وبدون منع عضوية شغّال
 *    الصلاحية فعّالة = effectiveActive و (أساسية أو سماح شغّال)
 *                      وبدون منع شغّال لنفس الكود
 *  النافذة شغّالة في [startsAt, endsAt). النوافذ المشوّهة المخزنة
 *  ما تمنحش أبدًا (fail closed): السماح الناقص يُتجاهل، والمنع
 *  بتواريخ وكود صالحين يسري حتى لو ناقصه حقول هوية. [] القديمة
 *  = نفس السلوك بالظبط. */

export interface TeamRowLike {
  status?: unknown;
  permissions?: unknown;
  permissionWindows?: unknown;
  /** Grant expiry (مدة المنح): past it the row grants nothing,
   *  whatever status/windows say — honoured by
   *  effectiveTeamPermissions/teamRowGrants/teamMembershipActive. */
  expiresAt?: Date | string | null;
  /** Emergency delegation record (<=72h): while ACTIVE it is the
   *  grant itself for vendor_team.manage + the scheduling codes
   *  (nothing is planted in `permissions`); once expired/revoked
   *  those codes stop, even on legacy rows where an old grant
   *  planted them in `permissions`. */
  emergencyDelegation?: unknown;
  resourceScopes?: Record<string, string[]> | null;
}

interface ParsedTeamPermissionWindow {
  code: string | null;
  effect: 'allow' | 'deny';
  startsMs: number;
  endsMs: number;
  raw: Record<string, unknown>;
  wellFormed: boolean;
}

function parseTeamPermissionWindows(
  row: TeamRowLike | null | undefined,
): ParsedTeamPermissionWindow[] {
  const list = row?.permissionWindows;
  if (!Array.isArray(list)) return [];
  const out: ParsedTeamPermissionWindow[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const w = item as Record<string, unknown>;
    if (w.effect !== 'allow' && w.effect !== 'deny') continue;
    if (w.code !== null && typeof w.code !== 'string') continue;
    const code = w.code;
    // سماح بكود مش قابل للمنح (admin-only/مخترع) ما يمنحش أبدًا.
    if (
      w.effect === 'allow' &&
      code !== null &&
      !TEAM_GRANTABLE_PERMISSIONS.has(code)
    )
      continue;
    const endsMs = typeof w.endsAt === 'string' ? Date.parse(w.endsAt) : NaN;
    if (!Number.isFinite(endsMs)) continue;
    // DENY with no startsAt applies from beginning of time (fail-safe,
    // dd3ba84-line 35761ae); ALLOW requires explicit finite startsAt.
    const startsMs =
      typeof w.startsAt === 'string'
        ? Date.parse(w.startsAt)
        : w.effect === 'deny' &&
            (w.startsAt === null || w.startsAt === undefined)
          ? Number.NEGATIVE_INFINITY
          : NaN;
    if (startsMs >= endsMs) continue;
    if (w.effect === 'allow' && !Number.isFinite(startsMs)) continue;
    const wellFormed =
      typeof w.id === 'string' &&
      w.id.length > 0 &&
      typeof w.createdBy === 'string' &&
      w.createdBy.length > 0 &&
      typeof w.createdAt === 'string' &&
      Number.isFinite(Date.parse(w.createdAt));
    // السماح الناقص الهوية يُتجاهل (لا منح من بيانات مشوّهة)؛
    // المنع يسري بتواريخه وكوده — تجاهله كان هيمنح الأساسي.
    if (w.effect === 'allow' && !wellFormed) continue;
    out.push({ code, effect: w.effect, startsMs, endsMs, raw: w, wellFormed });
  }
  return out;
}

function windowActiveAt(w: ParsedTeamPermissionWindow, nowMs: number): boolean {
  return w.startsMs <= nowMs && nowMs < w.endsMs;
}

function nowMsOf(now?: Date | number): number {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

/** هل عضوية الموظف فعّالة دلوقتي (حالة أساسية/سماح مؤقت، بلا منع)؟ */
export function teamRowEffectiveActive(
  row: TeamRowLike | null | undefined,
  now?: Date | number,
): boolean {
  if (!row) return false;
  const nowMs = nowMsOf(now);
  const windows = parseTeamPermissionWindows(row);
  if (
    windows.some(
      (w) => w.code === null && w.effect === 'deny' && windowActiveAt(w, nowMs),
    )
  ) {
    return false;
  }
  if (row.status === 'active') return true;
  return windows.some(
    (w) => w.code === null && w.effect === 'allow' && windowActiveAt(w, nowMs),
  );
}

/** Unified membership truth: grant not expired AND windows-effective
 *  (status active OR whole-member allow window, no whole-member deny).
 *  Replaces status-only teamGrantActive at decision points so an
 *  allow window can wake an inactive member while an expired grant
 *  or a deny window still blocks. */
export function teamMembershipActive(
  row: (TeamRowLike & { expiresAt?: Date | string | null }) | null | undefined,
  now?: Date | number,
): boolean {
  if (!row || isGrantExpired(row.expiresAt, nowMsOf(now))) return false;
  return teamRowEffectiveActive(row, now);
}

/** هل في منع شغّال دلوقتي على كود (أو على العضوية كلها بـnull)؟ */
export function teamRowDenies(
  row: TeamRowLike | null | undefined,
  code: string | null,
  now?: Date | number,
): boolean {
  if (!row) return false;
  const nowMs = nowMsOf(now);
  return parseTeamPermissionWindows(row).some(
    (w) => w.code === code && w.effect === 'deny' && windowActiveAt(w, nowMs),
  );
}

/** الصلاحيات الفعّالة لصف فريق دلوقتي — قابلة للمنح بس (كود
 *  admin-only محشو في الصف ما يظهرش ولا يسري)، والمنع يشيل. */
export function effectiveTeamPermissions(
  row: TeamRowLike | null | undefined,
  now?: Date | number,
): string[] {
  // Expired grant = no permissions at all (an allow window cannot
  // revive it; renewal is the activity owner's explicit act).
  if (!row || isGrantExpired(row.expiresAt, nowMsOf(now))) return [];
  if (!teamRowEffectiveActive(row, now)) return [];
  const nowMs = nowMsOf(now);
  const windows = parseTeamPermissionWindows(row);
  const out = new Set<string>();
  if (Array.isArray(row.permissions)) {
    for (const p of row.permissions) {
      if (typeof p === 'string' && TEAM_GRANTABLE_PERMISSIONS.has(p))
        out.add(p);
    }
  }
  // Team-extra P1-1/P1-4: the delegation record IS the grant.
  // Active (<=72h, not revoked) => vendor_team.manage + the three
  // scheduling codes are effective for its named resources (scope
  // via effectiveResourceScopes), with nothing planted in the row.
  // Expired/revoked/not-started => those codes are NOT effective
  // from the stored list either (legacy grants planted them there
  // and they used to survive expiry forever); an explicit timed
  // allow window below is a separate owner grant and still counts,
  // and the owner re-granting the codes explicitly clears the dead
  // record (updateTeamMember), so standing grants stay possible.
  const delegationState = emergencyDelegationState(
    row.emergencyDelegation,
    nowMs,
  );
  if (delegationState === 'active') {
    out.add('vendor_team.manage');
    for (const c of DELEGATED_SCHEDULING_PERMISSIONS) out.add(c);
  } else if (delegationState !== 'none') {
    out.delete('vendor_team.manage');
    for (const c of DELEGATED_SCHEDULING_PERMISSIONS) out.delete(c);
  }
  for (const w of windows) {
    if (w.code !== null && w.effect === 'allow' && windowActiveAt(w, nowMs))
      out.add(w.code);
  }
  for (const w of windows) {
    if (w.code !== null && w.effect === 'deny' && windowActiveAt(w, nowMs))
      out.delete(w.code);
  }
  // Authz decision 4 (2026-12-22): vendor_team.manage INCLUDES
  // reading his vendor's team — the implied view is part of the
  // effective set unless a deny window on view itself kills it.
  if (
    out.has('vendor_team.manage') &&
    !windows.some(
      (w) =>
        w.code === 'vendor_team.view' &&
        w.effect === 'deny' &&
        windowActiveAt(w, nowMs),
    )
  )
    out.add('vendor_team.view');
  return [...out].sort();
}

/** Permission implications (authz decisions 2+4, 2026-12-22):
 *  holding the left code satisfies a route requiring the right one.
 *  manage includes team read; view_all includes the self report
 *  read. Nothing else implies anything — in particular manage does
 *  NOT imply grant (granting stays behind its explicit ceiling
 *  code) and view does not imply manage. */
export const PERMISSION_IMPLIES: Readonly<Record<string, string[]>> = {
  'vendor_team.manage': ['vendor_team.view'],
  'employee_commissions.view_all': ['employee_commissions.view'],
};
export function permissionsSatisfy(
  held: readonly string[],
  required: readonly string[],
): boolean {
  const set = new Set(held);
  for (const h of held)
    for (const implied of PERMISSION_IMPLIES[h] ?? []) set.add(implied);
  return required.every((p) => set.has(p));
}

/** Delegated-grant ceiling (authz decision 4): a team manager may
 *  grant/revoke ONLY with the explicit vendor_team.grant code, only
 *  codes inside his own effective set, and never the vendor_team.*
 *  authority codes themselves (no propagation of team authority).
 *  `changed` = symmetric difference of before/after (or the invited
 *  codes for a fresh invite). Returns an Arabic refusal or null. */
export const TEAM_AUTHORITY_CODES: ReadonlySet<string> = new Set([
  'vendor_team.manage',
  'vendor_team.view',
  'vendor_team.grant',
]);
export function delegatedTeamGrantError(
  actorEffective: readonly string[],
  changed: readonly string[],
): string | null {
  if (!changed.length) return null;
  if (!actorEffective.includes('vendor_team.grant'))
    return 'منح أو سحب صلاحيات الفريق محتاج كود السقف الصريح من صاحب النشاط — الإدارة لوحدها ما تمنحش';
  for (const code of changed) {
    if (TEAM_AUTHORITY_CODES.has(code))
      return 'أكواد سلطة الفريق نفسها ما تتفوّضش — منحها لصاحب النشاط بس';
    if (!actorEffective.includes(code))
      return `الصلاحية «${code}» بره سقف منحك — ما تمنحش فوق صلاحياتك الفعّالة`;
  }
  return null;
}

/** هل صف الفريق يمنح الكود دلوقتي؟ يشمل بديل payments.view ←
 *  subscriptions.view التاريخي (تبويب المدفوعات يقرأ دفتر
 *  الاشتراك) — ومنع أيٍّ منهما يقفل طريقه: منع payments.view
 *  يقفل البديل، ومنع subscriptions.view يقفل الكود نفسه حتى لو
 *  payments.view شغّالة. */
export function teamRowGrants(
  row: TeamRowLike | null | undefined,
  code: string,
  now?: Date | number,
): boolean {
  if (!row || !TEAM_GRANTABLE_PERMISSIONS.has(code)) return false;
  if (isGrantExpired(row.expiresAt, nowMsOf(now))) return false;
  const eff = effectiveTeamPermissions(row, now);
  if (eff.includes(code)) return true;
  if (
    code === 'subscriptions.view' &&
    eff.includes('payments.view') &&
    !teamRowDenies(row, 'subscriptions.view', now)
  )
    return true;
  return false;
}

/** Effective resource scopes: stored scopes, plus — while an
 *  emergency delegation is ACTIVE — its named resources for the
 *  scheduling codes (union with any standing owner scope; a
 *  standing '*' stays '*'). Once the delegation ends the named
 *  resources fall away with it; nothing was planted in the row. */
export function effectiveResourceScopes(
  row: TeamRowLike | null | undefined,
  now?: Date | number,
): Record<string, string[]> {
  const stored =
    row?.resourceScopes && typeof row.resourceScopes === 'object'
      ? row.resourceScopes
      : {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(stored)) {
    if (Array.isArray(v)) out[k] = [...v];
  }
  if (!row) return out;
  const d = normalizeEmergencyDelegation(row.emergencyDelegation);
  if (!d || emergencyDelegationState(d, nowMsOf(now)) !== 'active') return out;
  const storedPerms = Array.isArray(row.permissions) ? row.permissions : [];
  for (const code of DELEGATED_SCHEDULING_PERMISSIONS) {
    const cur = out[code];
    if (cur?.includes('*')) continue;
    if (cur === undefined && storedPerms.includes(code)) {
      out[code] = ['*']; // standing grant, no scope entry = all
      continue;
    }
    out[code] = [...new Set([...(cur ?? []), ...d.resourceIds])];
  }
  return out;
}

/** النوافذ السليمة غير المنتهية (شغّالة + مستقبلية) للعرض على
 *  صاحب النشاط/الموظف — المشوّهة والمنتهية ما تتعرضش. */
export function visibleTeamWindows(
  row: TeamRowLike | null | undefined,
  now?: Date | number,
): TeamPermissionWindow[] {
  const nowMs = nowMsOf(now);
  return parseTeamPermissionWindows(row)
    .filter((w) => w.wellFormed && w.endsMs > nowMs)
    .sort((a, b) => a.startsMs - b.startsMs)
    .map((w) => ({
      id: String(w.raw.id),
      code: w.code,
      effect: w.effect,
      startsAt: new Date(w.startsMs).toISOString(),
      endsAt: new Date(w.endsMs).toISOString(),
      createdBy: String(w.raw.createdBy),
      createdAt: new Date(Date.parse(String(w.raw.createdAt))).toISOString(),
    }));
}

/** نوافذ دعوة معلّقة كما تُعرض على صاحب النشاط والمدعو قبل القبول:
 *  النافذة اللي بدايتها مش مستقبلية عن لحظة إنشاء الدعوة هي «مدة
 *  من القبول» (واجهة الدعوة تعد بكده: «من أول ما يقبل الدعوة»)،
 *  فتفضل ظاهرة حتى لو نهايتها المخزنة عدّت وهي مستنية القبول —
 *  إخفاؤها كان بيخلي المدعو يقبل على عماه والمدة تضيع بصمت.
 *  النافذة المستقبلية البداية مطلقة التوقيت: منتهية = ما تتعرضش. */
export function invitationPermissionWindowsView(
  row: (TeamRowLike & { createdAt?: unknown }) | null | undefined,
  now?: Date | number,
): TeamPermissionWindow[] {
  const nowMs = nowMsOf(now);
  const createdMs =
    row?.createdAt instanceof Date
      ? row.createdAt.getTime()
      : typeof row?.createdAt === 'string'
        ? Date.parse(row.createdAt)
        : NaN;
  return parseTeamPermissionWindows(row)
    .filter(
      (w) =>
        w.wellFormed &&
        (w.endsMs > nowMs ||
          (Number.isFinite(createdMs) && w.startsMs <= createdMs + 60_000)),
    )
    .sort((a, b) => a.startsMs - b.startsMs)
    .map((w) => ({
      id: String(w.raw.id),
      code: w.code,
      effect: w.effect,
      startsAt: new Date(w.startsMs).toISOString(),
      endsAt: new Date(w.endsMs).toISOString(),
      createdBy: String(w.raw.createdBy),
      createdAt: new Date(Date.parse(String(w.raw.createdAt))).toISOString(),
    }));
}

/** تحويل نوافذ الدعوة لصف الفريق لحظة القبول: «مدة من القبول»
 *  (بداية مش مستقبلية عن إنشاء الدعوة) تبدأ دلوقتي وتنتهي بعد
 *  نفس طولها — ساعة دعوة اتقبلت بعد يومين تفضل ساعة شغل، لا
 *  تختفي ولا تنكمش. النافذة المستقبلية البداية تفضل بتوقيتها
 *  المطلق، والمنتهية منها تُسقط. المشوّهة ما تتنقلش ولا تمنح. */
export function materializeInvitationPermissionWindows(
  row: (TeamRowLike & { createdAt?: unknown }) | null | undefined,
  now?: Date | number,
): TeamPermissionWindow[] {
  const nowMs = nowMsOf(now);
  const createdMs =
    row?.createdAt instanceof Date
      ? row.createdAt.getTime()
      : typeof row?.createdAt === 'string'
        ? Date.parse(row.createdAt)
        : NaN;
  const out: TeamPermissionWindow[] = [];
  for (const w of parseTeamPermissionWindows(row)) {
    if (!w.wellFormed) continue;
    const durationWindow =
      Number.isFinite(createdMs) && w.startsMs <= createdMs + 60_000;
    let startsMs = w.startsMs;
    let endsMs = w.endsMs;
    if (durationWindow) {
      startsMs = nowMs;
      endsMs = nowMs + (w.endsMs - w.startsMs);
    } else if (endsMs <= nowMs) {
      continue;
    }
    out.push({
      id: String(w.raw.id),
      code: w.code,
      effect: w.effect,
      startsAt: new Date(startsMs).toISOString(),
      endsAt: new Date(endsMs).toISOString(),
      createdBy: String(w.raw.createdBy),
      createdAt: new Date(Date.parse(String(w.raw.createdAt))).toISOString(),
    });
  }
  return out.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}

export const TEAM_WINDOW_MAX_DURATION_MS = 366 * 24 * 60 * 60 * 1000;
export const TEAM_WINDOW_MAX_NON_EXPIRED = 50;

const TEAM_WINDOW_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/i;

function parseTeamPermissionWindowDate(
  value: unknown,
  fieldAr: string,
): number {
  const m =
    typeof value === 'string' ? TEAM_WINDOW_ISO_RE.exec(value.trim()) : null;
  if (!m) {
    throw new Error(
      `${fieldAr} لازم يكون تاريخًا ووقتًا كاملين بتوقيت واضح (ISO)`,
    );
  }
  const [, , mo, d, h, mi, sec] = m;
  if (
    Number(mo) < 1 ||
    Number(mo) > 12 ||
    Number(d) < 1 ||
    Number(d) > 31 ||
    Number(h) > 23 ||
    Number(mi) > 59 ||
    Number(sec ?? 0) > 59
  ) {
    throw new Error(`${fieldAr} مش تاريخ صحيح`);
  }
  const ms = Date.parse((value as string).trim());
  if (!Number.isFinite(ms)) throw new Error(`${fieldAr} مش تاريخ صحيح`);
  return ms;
}

/** تحقق نافذة واحدة من إدخال صاحب النشاط وبناء صفها الخادمي
 *  (المعرّف والمنشئ والوقت من الخادم — حقول الهوية من العميل
 *  مرفوضة، وأي حقل غريب مرفوض). يرمي Error عربي. */
export function buildTeamPermissionWindow(
  input: unknown,
  opts: { createdBy: string; id: string; now?: Date | number },
): TeamPermissionWindow {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(
      'النافذة المؤقتة لازم تكون بيانات فيها الصلاحية ونوعها ونهايتها',
    );
  }
  const dto = input as Record<string, unknown>;
  for (const key of Object.keys(dto)) {
    if (!['code', 'effect', 'startsAt', 'endsAt'].includes(key)) {
      throw new Error(
        `الحقل «${key}» مش مسموح في النافذة المؤقتة — المعرّف والمنشئ بيتحطوا من الخادم`,
      );
    }
  }
  const code = dto.code === undefined ? null : dto.code;
  if (
    code !== null &&
    (typeof code !== 'string' || !TEAM_GRANTABLE_PERMISSIONS.has(code))
  ) {
    throw new Error(
      'الصلاحية لازم تكون من صلاحيات جانب التاجر القابلة للمنح للموظفين، أو فاضية للعضوية كلها',
    );
  }
  if (dto.effect !== 'allow' && dto.effect !== 'deny') {
    throw new Error('نوع النافذة لازم يكون سماحًا مؤقتًا أو منعًا مؤقتًا');
  }
  const nowMs = nowMsOf(opts.now);
  const startsMs =
    dto.startsAt === undefined || dto.startsAt === null
      ? nowMs
      : parseTeamPermissionWindowDate(dto.startsAt, 'بداية النافذة');
  if (dto.endsAt === undefined || dto.endsAt === null) {
    throw new Error('نهاية النافذة إجبارية — الخيار المؤقت لازم له مدة تنتهي');
  }
  const endsMs = parseTeamPermissionWindowDate(dto.endsAt, 'نهاية النافذة');
  if (startsMs >= endsMs) {
    throw new Error('بداية النافذة لازم تكون قبل نهايتها');
  }
  if (endsMs - startsMs > TEAM_WINDOW_MAX_DURATION_MS) {
    throw new Error(
      'مدة النافذة المؤقتة أقصاها سنة (٣٦٦ يوم) — جدّدها بعد كده لو لزم',
    );
  }
  return {
    id: opts.id,
    code: code,
    effect: dto.effect,
    startsAt: new Date(startsMs).toISOString(),
    endsAt: new Date(endsMs).toISOString(),
    createdBy: opts.createdBy,
    createdAt: new Date(nowMs).toISOString(),
  };
}

function assertNoWindowOverlap(
  existing: ParsedTeamPermissionWindow[],
  candidate: TeamPermissionWindow,
): void {
  const startsMs = Date.parse(candidate.startsAt);
  const endsMs = Date.parse(candidate.endsAt);
  const clash = existing.some(
    (w) =>
      w.code === candidate.code && w.startsMs < endsMs && startsMs < w.endsMs,
  );
  if (clash) {
    throw new Error(
      candidate.code === null
        ? 'في نافذة مؤقتة للعضوية كلها بتتقاطع مع المدة دي — عدّل المدة أو احذف النافذة القديمة الأول'
        : 'في نافذة مؤقتة لنفس الصلاحية بتتقاطع مع المدة دي — عدّل المدة أو احذف النافذة القديمة الأول',
    );
  }
}

/** دمج نافذة جديدة في المخزن: المنتهية السليمة تُنظَّف عند
 *  الكتابة، والتقاطع لنفس الكود (شامل العضوية كلها) مرفوض،
 *  والسقف ٥٠ نافذة غير منتهية للعضو. المشوّه المخزن يفضل زي ما
 *  هو (لا حذف صامت) بس ما يمنحش. يرمي Error عربي. */
export function mergeTeamPermissionWindow(
  row: TeamRowLike | null | undefined,
  candidate: TeamPermissionWindow,
  now?: Date | number,
): TeamPermissionWindow[] {
  const nowMs = nowMsOf(now);
  const stored = Array.isArray(row?.permissionWindows)
    ? row.permissionWindows
    : [];
  const parsed = parseTeamPermissionWindows(row);
  const keptParsed = parsed.filter((w) => w.endsMs > nowMs);
  assertNoWindowOverlap(keptParsed, candidate);
  if (keptParsed.length + 1 > TEAM_WINDOW_MAX_NON_EXPIRED) {
    throw new Error(
      `أقصى عدد نوافذ مؤقتة غير منتهية للموظف ${TEAM_WINDOW_MAX_NON_EXPIRED} — احذف نافذة قديمة الأول`,
    );
  }
  const expiredRaw = new Set(
    parsed.filter((w) => w.endsMs <= nowMs).map((w) => w.raw),
  );
  const kept = stored.filter(
    (item) =>
      !(
        item &&
        typeof item === 'object' &&
        expiredRaw.has(item as Record<string, unknown>)
      ),
  );
  return [...(kept as TeamPermissionWindow[]), candidate];
}

/** تحقق قائمة نوافذ دعوة كاملة (نفس قواعد النافذة الواحدة +
 *  لا تقاطع لنفس الكود + السقف) وبناؤها بحقول خادمية. المنتهية
 *  أصلًا تُنظَّف. يرمي Error عربي. */
export function buildTeamPermissionWindows(
  input: unknown,
  opts: { createdBy: string; newId: () => string; now?: Date | number },
): TeamPermissionWindow[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new Error('النوافذ المؤقتة لازم تكون قائمة');
  }
  const nowMs = nowMsOf(opts.now);
  const built: TeamPermissionWindow[] = [];
  for (const item of input) {
    let w: TeamPermissionWindow;
    try {
      w = buildTeamPermissionWindow(item, {
        createdBy: opts.createdBy,
        id: opts.newId(),
        now: nowMs,
      });
    } catch (e) {
      // An already-expired window with no explicit startsAt is dropped,
      // not a 400 (final-gate fix 2026-12-15): the builder defaults
      // startsAt to now, which is after a past endsAt. It grants
      // nothing; explicit startsAt >= endsAt stays a hard error.
      const dto = (item ?? {}) as Record<string, unknown>;
      const endsMs =
        typeof dto.endsAt === 'string' ? Date.parse(dto.endsAt) : NaN;
      if (
        (dto.startsAt === undefined || dto.startsAt === null) &&
        Number.isFinite(endsMs) &&
        endsMs <= nowMs
      )
        continue;
      throw e;
    }
    if (Date.parse(w.endsAt) <= nowMs) continue; // منتهية: تنظيف
    assertNoWindowOverlap(
      parseTeamPermissionWindows({ permissionWindows: built }),
      w,
    );
    built.push(w);
  }
  if (built.length > TEAM_WINDOW_MAX_NON_EXPIRED) {
    throw new Error(
      `أقصى عدد نوافذ مؤقتة غير منتهية للموظف ${TEAM_WINDOW_MAX_NON_EXPIRED}`,
    );
  }
  return built;
}

/** كتالوج خيارات الموظفين حسب نشاط التاجر نفسه (أحمد: «خيارات
 *  خاصة بنشاطه هو»): الأكواد القابلة للمنح ذات الصلة بقسم
 *  النشاط (ونوع السيارات) بأسماء عربية ومجموعات وعلامة حساسية
 *  مالية. القسم غير المعروف = مجموعة آمنة شاملة. الأكواد
 *  الشخصية (إنشاء نشاطه هو/طلباته هو) برّه الكتالوج لكنها تفضل
 *  قابلة للمنح زي ما هي — منح قديم بيها ما بيبطلش. */
export interface TeamPermissionOption {
  code: string;
  labelAr: string;
  groupAr: string;
  moneySensitive: boolean;
}

const TEAM_OPTION_LABELS: Record<string, [string, string, boolean]> = {
  'vendors.view': ['عرض بيانات النشاط', 'النشاط', false],
  'vendors.update_own': ['تعديل بيانات النشاط', 'النشاط', false],
  'categories.view': ['عرض الأقسام', 'النشاط', false],
  'notifications.view': ['عرض إشعارات النشاط', 'النشاط', false],
  'badges.view': ['عرض شارات النشاط', 'النشاط', false],
  'tickets.view': ['عرض تذاكر الدعم', 'الدعم', false],
  'vendor_team.manage': [
    'إدارة فريق النشاط: قراءة الفريق بحقول دنيا وتعديل الدور/الحالة وإزالة عضو — منح الصلاحيات نفسه محتاج كود السقف الصريح vendor_team.grant',
    'الفريق',
    true,
  ],
  'vendor_team.view': [
    'عرض فريق النشاط بس (قراءة فقط، حقول دنيا بلا هواتف ولا مدد)',
    'الفريق',
    true,
  ],
  'vendor_team.grant': [
    'سقف منح الصلاحيات: يمنح/يسحب صلاحيات الفريق داخل صلاحياته الفعّالة هو بس — ما يمنحش أكواد الفريق نفسها ولا لنفسه',
    'الفريق',
    true,
  ],
  'payments.view': [
    'عرض مدفوعات وتقارير النشاط المالية',
    'الفلوس والتقارير',
    true,
  ],
  'subscriptions.view': ['عرض اشتراك وعمولة النشاط', 'الفلوس والتقارير', true],
  'wallet.view': ['عرض محفظة الاستردادات', 'الفلوس والتقارير', true],
  'refunds.view': ['عرض طلبات الاسترداد', 'الاستردادات', true],
  'refunds.create': ['إنشاء طلب استرداد', 'الاستردادات', true],
  'refunds.cash_proof': ['إثبات دفع الاسترداد نقدًا وحجزه', 'الاستردادات', true],
  'orders.view': ['عرض طلبات النشاط', 'الطلبات', false],
  'orders.update_status': ['تحديث حالة الطلبات', 'الطلبات', false],
  'orders.confirm_payment': ['تأكيد/رفض إيصالات دفع الطلبات', 'الطلبات', true],
  'orders.cancel': ['إلغاء طلبات النشاط', 'الطلبات', true],
  'bookings.view': ['عرض حجوزات النشاط', 'الحجوزات', false],
  'bookings.confirm_payment': [
    'تأكيد/رفض إيصالات دفع الحجوزات',
    'الحجوزات',
    true,
  ],
  'bookings.cancel': ['إلغاء حجوزات النشاط', 'الحجوزات', true],
  'bookings.reschedule': ['إعادة جدولة الحجوزات', 'الحجوزات', false],
  'products.view': ['عرض منتجات/خدمات النشاط', 'المنتجات والخدمات', false],
  'products.create': ['إضافة منتجات/خدمات', 'المنتجات والخدمات', false],
  'products.update': [
    'تعديل المنتجات/الخدمات والأسعار',
    'المنتجات والخدمات',
    false,
  ],
  'products.delete': ['حذف منتجات/خدمات', 'المنتجات والخدمات', true],
  'resources.create': ['إضافة موارد قابلة للحجز', 'الحجوزات', true],
  'deliveries.view': ['عرض مهام التوصيل', 'التوصيل', false],
  'deliveries.assign': ['إسناد مندوب لطلبات النشاط', 'التوصيل', false],
  'deliveries.accept': ['قبول مهام توصيل (مندوب)', 'التوصيل', false],
  'deliveries.update_status': ['تحديث حالة التوصيل (مندوب)', 'التوصيل', false],
  'service_requests.view': ['عرض طلبات الخدمة', 'طلبات الخدمة', false],
  'service_requests.manage': [
    'إدارة طلبات الخدمة وعروضها',
    'طلبات الخدمة',
    false,
  ],
  'hall-pricing.view': ['عرض أسعار القاعات', 'القاعات والمعاينات', false],
  'hall-pricing.manage': ['ضبط أسعار القاعات', 'القاعات والمعاينات', true],
  'viewing.view': ['عرض طلبات المعاينة', 'القاعات والمعاينات', false],
  'viewing.manage': [
    'إدارة طلبات المعاينة ومواعيدها',
    'القاعات والمعاينات',
    false,
  ],
  'ads.view': ['عرض إعلانات النشاط', 'الإعلانات والوظائف', false],
  'ads.create': ['نشر إعلانات باسم النشاط', 'الإعلانات والوظائف', false],
  'jobs.create': ['نشر وظائف باسم النشاط', 'الإعلانات والوظائف', false],
  // Own-activity delegation (Ahmed 2026-12-15) — every one sensitive
  // (explicit grant only), scoped to this activity's rows only.
  'coupons.manage': [
    'إدارة كوبونات النشاط (إنشاء/تعديل/حذف كوبونات نشاطك بس)',
    'الكوبونات',
    true,
  ],
  'orders.delete': ['حذف طلبات النشاط نهائيًا', 'الطلبات', true],
  'bookings.delete': ['حذف حجوزات النشاط نهائيًا', 'الحجوزات', true],
  'deliveries.delete': [
    'حذف مهام توصيل طلبات النشاط وفك كود التسليم',
    'التوصيل',
    true,
  ],
  'service_requests.delete': [
    'حذف طلبات خدمة النشاط نهائيًا',
    'طلبات الخدمة',
    true,
  ],
  'reviews.delete': ['حذف تقييمات النشاط', 'التقييمات', true],
  'ads.manage': [
    'إدارة إعلانات النشاط (مراجعة/تعديل إعلانات نشاطك بس)',
    'الإعلانات والوظائف',
    true,
  ],
  'ads.delete': ['حذف إعلانات النشاط نهائيًا', 'الإعلانات والوظائف', true],
  'refunds.execute': [
    'تنفيذ استردادات طلبات/حجوزات النشاط واعتمادها',
    'الاستردادات',
    true,
  ],
  'viewing.delete': [
    'حذف طلبات معاينة النشاط نهائيًا',
    'القاعات والمعاينات',
    true,
  ],
};

/** Money-sensitive team codes: default OFF for every employee —
 *  they exist only by explicit activity-owner grant. The canonical
 *  set is SENSITIVE_TEAM_PERMISSIONS (role-permissions.ts, the union
 *  of the frontend flags and these catalogue labels); this alias and
 *  isTeamSensitivePermission derive from it directly so the backend
 *  flag can never drift from the canonical set again (a label-only
 *  derivation missed products.delete/resources.create/refunds.create).
 *  Sensitive-policy defaults are reserved to Ahmed; code must never
 *  auto-enable these (Team F audit). */
export const TEAM_SENSITIVE_PERMISSIONS: ReadonlySet<string> =
  SENSITIVE_TEAM_PERMISSIONS;
export function isTeamSensitivePermission(code: string): boolean {
  return SENSITIVE_TEAM_PERMISSIONS.has(code);
}

const TEAM_OPTION_COMMON = [
  'vendors.view',
  'vendors.update_own',
  'categories.view',
  'notifications.view',
  'badges.view',
  'tickets.view',
  'vendor_team.manage',
  'vendor_team.view',
  'vendor_team.grant',
  'payments.view',
  'subscriptions.view',
  'ads.view',
  'ads.create',
  'jobs.create',
  // Own-activity sensitive codes every activity can delegate.
  // (reviews.delete withheld — P1-4 conflict of interest.)
  'coupons.manage',
  'ads.manage',
  'ads.delete',
];
// refunds.create صلاحية عميل (هو اللي يطلب الاسترداد) مش جانب
// تاجر قابل للمنح — برّه كتالوج الموظفين عمدًا، لا وعد كاذب.
const TEAM_OPTION_ORDERS = [
  'orders.view',
  'orders.update_status',
  'orders.confirm_payment',
  'orders.cancel',
  'orders.delete',
  'refunds.view',
  'refunds.cash_proof',
  'refunds.execute',
  'wallet.view',
];
const TEAM_OPTION_BOOKINGS = [
  'bookings.view',
  'bookings.confirm_payment',
  'bookings.cancel',
  'bookings.delete',
  'bookings.reschedule',
  'resources.create',
  'refunds.view',
  'refunds.cash_proof',
  'refunds.execute',
  'wallet.view',
];
const TEAM_OPTION_PRODUCTS = [
  'products.view',
  'products.create',
  'products.update',
  'products.delete',
];
const TEAM_OPTION_DELIVERY = [
  'deliveries.view',
  'deliveries.assign',
  'deliveries.delete',
];
const TEAM_OPTION_HALL = [
  'hall-pricing.view',
  'hall-pricing.manage',
  'viewing.view',
  'viewing.manage',
  'viewing.delete',
];

const TEAM_OPTION_BY_SLUG: Record<string, string[]> = {
  restaurants: [
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_DELIVERY,
  ],
  pharmacies: [
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_DELIVERY,
  ],
  supermarkets: [
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_DELIVERY,
  ],
  fashion: [
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_DELIVERY,
  ],
  mobiles: [
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_DELIVERY,
  ],
  shops: [
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_DELIVERY,
  ],
  sports: [
    ...TEAM_OPTION_BOOKINGS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_HALL,
  ],
  doctors: [...TEAM_OPTION_BOOKINGS, ...TEAM_OPTION_PRODUCTS],
  education: [...TEAM_OPTION_BOOKINGS, ...TEAM_OPTION_PRODUCTS],
  events: [
    ...TEAM_OPTION_BOOKINGS,
    ...TEAM_OPTION_PRODUCTS,
    ...TEAM_OPTION_HALL,
  ],
  outings: [...TEAM_OPTION_BOOKINGS, ...TEAM_OPTION_PRODUCTS],
  'home-services': [
    'service_requests.view',
    'service_requests.manage',
    'service_requests.delete',
    ...TEAM_OPTION_ORDERS,
    ...TEAM_OPTION_PRODUCTS,
  ],
  transport: [
    ...TEAM_OPTION_DELIVERY,
    'deliveries.accept',
    'deliveries.update_status',
    'orders.view',
    'wallet.view',
  ],
  'real-estate': [...TEAM_OPTION_PRODUCTS, ...TEAM_OPTION_HALL],
  jobs: [...TEAM_OPTION_PRODUCTS],
  classifieds: [...TEAM_OPTION_PRODUCTS],
  government: [],
  news: [],
};

export function teamPermissionOptionsForActivity(
  categorySlug: string | null | undefined,
  carsKind?: string | null,
): TeamPermissionOption[] {
  let codes: string[];
  if (categorySlug === 'cars') {
    // تأجير السيارات قسم مدفوع بالحجز؛ المستعملة/الجديدة/الورشة
    // بلا دفع داخل التطبيق (منتجات وإعلانات ومعاينة بس).
    codes =
      carsKind === 'rental'
        ? [
            ...TEAM_OPTION_COMMON,
            ...TEAM_OPTION_BOOKINGS,
            ...TEAM_OPTION_PRODUCTS,
            ...TEAM_OPTION_HALL,
          ]
        : [...TEAM_OPTION_COMMON, ...TEAM_OPTION_PRODUCTS, ...TEAM_OPTION_HALL];
  } else if (categorySlug && categorySlug in TEAM_OPTION_BY_SLUG) {
    codes = [...TEAM_OPTION_COMMON, ...TEAM_OPTION_BY_SLUG[categorySlug]];
  } else {
    // قسم غير معروف: مجموعة آمنة شاملة من الكتالوج كله.
    codes = Object.keys(TEAM_OPTION_LABELS);
  }
  const seen = new Set<string>();
  const out: TeamPermissionOption[] = [];
  for (const code of codes) {
    if (seen.has(code) || !TEAM_GRANTABLE_PERMISSIONS.has(code)) continue;
    seen.add(code);
    const [labelAr, groupAr, labelledSensitive] = TEAM_OPTION_LABELS[code] ?? [
      code,
      'خيارات إضافية',
      false,
    ];
    // Sensitive-off-by-default (OPEN POLICY): the catalogue flag the
    // UI presets strip on is the canonical sensitive set, so a code
    // sensitive in the frontend (products.delete/resources.create)
    // can never arrive here labelled safe.
    const moneySensitive =
      labelledSensitive || SENSITIVE_TEAM_PERMISSIONS.has(code);
    out.push({ code, labelAr, groupAr, moneySensitive });
  }
  return out;
}
/** الاسم العربي لخيار موظف (للإشعارات): من نفس كتالوج الخيارات،
 *  والعضوية كلها (code=null) اسمها صريح. كود بلا اسم في الكتالوج
 *  يرجع الكود نفسه بدل اسم مخترع. */
export function teamPermissionLabelAr(code: string | null | undefined): string {
  if (!code) return 'عضوية فريق النشاط كلها';
  return TEAM_OPTION_LABELS[code]?.[0] ?? code;
}

/** Timed option toggles (Ahmed 2026-12-15, option-toggles.ts):
 *  option keys the platform owner may switch at global/user scope —
 *  every code a base role or the admin set knows. (Write paths also
 *  accept isGrantablePermission codes from role-permissions.ts, so
 *  custom-role-only codes are switchable too; '*' never is.)
 *  Vendor/employee scope stays TEAM_GRANTABLE only. */
export const KNOWN_OPTION_KEYS: ReadonlySet<string> = new Set(
  [
    ...Object.values(BASE_ROLE_PERMISSIONS).flat(),
    ...ADMIN_PERMISSIONS,
    // Route/service codes in neither list — still real, delegable
    // options the owner must be able to switch for a duration.
    'stale_orders.cancel',
    'stale_orders.manage',
    'viewing.delete',
  ].filter((p) => p !== '*'),
);

/** Load toggle rows for the given keys/scopes in ONE indexed query.
 *  ONLY a proven 42P01 (missing table — code deployed before its
 *  migration ran) reads as "no toggles"; any other DB error fails
 *  closed by propagating to callers that deny on it. The
 *  shapeless-repo branch below exists only for fake DataSources in
 *  unit specs — a registered entity always has find(), and an
 *  unregistered one throws out of getRepository (fail closed). */
export async function optionToggleRows(
  ds: DataSource | EntityManager,
  optionKeys: string[],
  clauses: Array<{ scope: OptionToggleScope; scopeId: string }>,
): Promise<OptionToggleRow[]> {
  if (!optionKeys.length || !clauses.length) return [];
  try {
    const repo = ds.getRepository(OptionToggle);
    if (!repo || typeof repo.find !== 'function') return [];
    return await repo.find({
      where: clauses.map((c) => ({
        optionKey: In(optionKeys),
        scope: c.scope,
        scopeId: c.scopeId,
      })),
    });
  } catch (e) {
    if (isProvenMissingTableError(e)) return [];
    throw e;
  }
}

/** Platform-scope veto (global > user): the first required
 *  permission an explicit global/user toggle currently disables
 *  for this user, or null. Enable at these scopes never grants —
 *  it only lifts a veto — so only `vetoed` matters here. */
export async function platformOptionVeto(
  ds: DataSource | EntityManager,
  userId: string,
  perms: string[],
  now: Date = new Date(),
): Promise<{ perm: string; source: OptionToggleScope } | null> {
  const rows = await optionToggleRows(ds, perms, [
    { scope: 'global', scopeId: '' },
    { scope: 'user', scopeId: userId },
  ]);
  for (const perm of perms) {
    const r = resolveOptionToggle(
      rows.filter((x) => x.optionKey === perm),
      true,
      now,
    );
    if (r.vetoed) return { perm, source: r.source as OptionToggleScope };
  }
  return null;
}

/** Coverage-API P1-1 (2026-12-21) — OR-list form of the kill-switch:
 *  service-level checks (assertOwnerOrGranted, hosting hasPerm,
 *  finance resolveScope) name ALTERNATIVE codes, any one of which
 *  opens the operation. The owner's global/user disable must close
 *  the operation for a second admin exactly as PermissionsGuard
 *  closes a RequirePermissions route — i.e. when EVERY named
 *  alternative is vetoed (a still-enabled alternative is an option
 *  the owner left open, same as a delegated holder of that code).
 *  Returns the first veto when all are vetoed, else null. */
export async function platformVetoBlocksAll(
  ds: DataSource | EntityManager,
  userId: string,
  perms: string[],
  now: Date = new Date(),
): Promise<{ perm: string; source: OptionToggleScope } | null> {
  const codes = [...new Set(perms.filter(Boolean))];
  if (!codes.length) return null;
  const rows = await optionToggleRows(ds, codes, [
    { scope: 'global', scopeId: '' },
    { scope: 'user', scopeId: userId },
  ]);
  let first: { perm: string; source: OptionToggleScope } | null = null;
  for (const perm of codes) {
    const r = resolveOptionToggle(
      rows.filter((x) => x.optionKey === perm),
      true,
      now,
    );
    if (!r.vetoed) return null;
    first ??= { perm, source: r.source as OptionToggleScope };
  }
  return first;
}

/** Throw the guard's kill-switch refusal when every named code is
 *  vetoed for this user. Only the Platform Owner identity is exempt
 *  (lockout protection); a second admin's '*' never is. Callers that
 *  already loaded the DB row pass its authority level to avoid a
 *  second read; otherwise the row is re-read (fail-closed: a missing
 *  row is not the owner, so the veto still applies). */
export async function assertNoPlatformVeto(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  perms: string[],
  authorityLevel?: PlatformAuthorityLevel,
): Promise<void> {
  if (!perms.length) return;
  const level =
    authorityLevel ??
    platformAuthorityLevel(
      user?.id
        ? await ds.getRepository(User).findOne({ where: { id: user.id } })
        : null,
    );
  if (level === 'platform-owner') return;
  const veto = await platformVetoBlocksAll(ds, user.id, perms);
  if (veto) {
    throw new ForbiddenException(
      `الخيار ده معطّل حاليًا (${veto.perm}) — ${veto.source === 'global' ? 'معطّل على مستوى المنصة كلها' : 'معطّل لحسابك'}`,
    );
  }
}

/** Team-context option state for ONE employee at ONE vendor:
 *  hierarchy global > vendor > employee (user veto included for
 *  service-direct callers). `teamRowGrants` is what the team row
 *  itself grants (the default). A vendor/employee explicit enable
 *  is a timed team grant; a global/user enable never grants. Any
 *  explicit disable at any scope vetoes. */
export async function teamOptionEnabled(
  ds: DataSource | EntityManager,
  vendorId: string,
  userId: string,
  perm: string,
  teamRowGrants: boolean,
  now: Date = new Date(),
): Promise<boolean> {
  if (!TEAM_GRANTABLE_PERMISSIONS.has(perm)) return false;
  const rows = await optionToggleRows(
    ds,
    [perm],
    [
      { scope: 'global', scopeId: '' },
      { scope: 'vendor', scopeId: toggleScopeId('vendor', { vendorId }) },
      {
        scope: 'employee',
        scopeId: toggleScopeId('employee', { vendorId, userId }),
      },
      { scope: 'user', scopeId: userId },
    ],
  );
  const r = resolveOptionToggle(rows, teamRowGrants, now);
  if (r.vetoed) return false;
  if (teamRowGrants) return true;
  // Team-extra P1-2: a vendor-scope (whole-team) enable never
  // grants a SENSITIVE code — it would silently reach every future
  // joiner (incl. an invite accepted with [] permissions) with no
  // per-member confirmation. Sensitive enables are per-employee
  // only; vendor scope still vetoes/disables and still enables
  // non-sensitive whole-team options.
  if (r.source === 'vendor' && isTeamSensitivePermission(perm)) return false;
  return r.enabled && (r.source === 'vendor' || r.source === 'employee');
}
/** ONE team-row decision incl. timed option toggles — the helper
 *  service/notification sites must use instead of bare
 *  teamRowGrants (which ignores global/vendor/employee/user toggle
 *  vetoes, so a disabled option still leaked money reads and work
 *  notifications). Deny window + expired/inactive membership +
 *  any toggle veto all win; a vendor/employee toggle enable is a
 *  timed grant exactly as in the guard. */
export async function teamRowGrantsWithToggles(
  ds: DataSource | EntityManager,
  row: (TeamRowLike & { vendorId: string; userId: string }) | null | undefined,
  perm: string,
): Promise<boolean> {
  if (!row || !teamMembershipActive(row)) return false;
  if (teamRowDenies(row, perm) || teamRowDenies(row, null)) return false;
  return teamOptionEnabled(
    ds,
    row.vendorId,
    row.userId,
    perm,
    teamRowGrants(row, perm),
  );
}

/** Effective team permissions incl. toggles, in ONE toggle query:
 *  row/window grants minus vetoes, plus vendor/employee toggle
 *  enables. This is the list the employee's own UI must read —
 *  effectiveTeamPermissions alone showed options a toggle had
 *  disabled (visible-but-dead) and hid toggle-enabled ones. */
export async function effectiveTeamPermissionsWithToggles(
  ds: DataSource | EntityManager,
  row: (TeamRowLike & { vendorId: string; userId: string }) | null | undefined,
): Promise<string[]> {
  if (!row || !teamMembershipActive(row)) return [];
  const base = new Set(effectiveTeamPermissions(row));
  let rows: OptionToggleRow[] = [];
  try {
    rows = await optionToggleRows(
      ds,
      [...TEAM_GRANTABLE_PERMISSIONS],
      [
        { scope: 'global', scopeId: '' },
        {
          scope: 'vendor',
          scopeId: toggleScopeId('vendor', { vendorId: row.vendorId }),
        },
        {
          scope: 'employee',
          scopeId: toggleScopeId('employee', {
            vendorId: row.vendorId,
            userId: row.userId,
          }),
        },
        { scope: 'user', scopeId: row.userId },
      ],
    );
  } catch {
    // Fail closed (2026-12-21): a proven 42P01 already returned []
    // rows inside optionToggleRows (base set stands). Any other
    // toggle-read failure must NOT return the un-vetoed base set —
    // a global/vendor/employee/user disable could be hiding
    // behind the error. Empty list until toggles are readable.
    return [];
  }
  const out = new Set<string>();
  for (const perm of TEAM_GRANTABLE_PERMISSIONS) {
    if (teamRowDenies(row, perm) || teamRowDenies(row, null)) continue;
    const r = resolveOptionToggle(
      rows.filter((x) => x.optionKey === perm),
      base.has(perm),
    );
    if (r.vetoed) continue;
    if (
      base.has(perm) ||
      (r.enabled &&
        (r.source === 'employee' ||
          (r.source === 'vendor' && !isTeamSensitivePermission(perm))))
    ) {
      out.add(perm);
    }
  }
  // Implied view (manage -> view) dies with manage: if manage was
  // vetoed/disabled and view is not explicitly stored/window-granted
  // or toggle-enabled, the implied read must not survive.
  if (out.has('vendor_team.view') && !out.has('vendor_team.manage')) {
    const stored = Array.isArray(row.permissions) ? row.permissions : [];
    const viewToggle = resolveOptionToggle(
      rows.filter((x) => x.optionKey === 'vendor_team.view'),
      stored.includes('vendor_team.view'),
    );
    const explicitView =
      stored.includes('vendor_team.view') ||
      parseTeamPermissionWindows(row).some(
        (w) =>
          w.code === 'vendor_team.view' &&
          w.effect === 'allow' &&
          windowActiveAt(w, Date.now()),
      ) ||
      (viewToggle.enabled && viewToggle.source === 'employee');
    if (!explicitView) out.delete('vendor_team.view');
  }
  return [...out].sort();
}

/** تفويض الصلاحيات الكامل (أحمد 2026-12-10): أي صلاحية عند المالك
 *  يمنحها لموظف منصة لازم تشتغل فعليًا في الـAPI. قيود
 *  owner-assertions من إصلاح F32 الأمني (assertOwner: دور admin في
 *  قاعدة البيانات بس) كانت بتلغي المنح عمليًا — الموظف الممنوح
 *  vendors.approve/subscriptions.manage/admin.users كان بياخد 403
 *  من الخدمة رغم إن الحارس عدّاه. القيد ده اتشال من كل مسار له
 *  صلاحية مسماة: المالك أو من يحمل الصلاحية الممنوحة صراحةً.
 *  الحماية الباقية: حماية التسلسل (موظف ما يمسحش مديره) وحماية
 *  المالك لنفسه (isProtectedUser) — دول ما اتلمسوش.
 *  بلا صلاحيات مسماة = مالك بس زي ما كان (مسارات بلا كود منح). */
/** قاعدة أحمد (2026-12-11 19:37): منح/تعديل/سحب الصلاحيات لصاحب
 *  النشاط بس — الموظف ما يمنحش ولا يعدّل صلاحيات حد خالص مهما كانت
 *  صلاحياته هو (حتى لو معاه admin.roles أو vendor_team.manage أو كل
 *  الصلاحيات). التاجر بس لموظفيه، الشركة بس لموظفيها/مناديبها،
 *  ومالك المنصة بس لموظفي المنصة. القاعدة دي أشد من «سقف منح =
 *  صلاحيات المانح» القديمة وبتلغيها عمليًا: الموظف لا يمنح أصلًا.
 *  التفويض الكامل لباقي الشغل (تنفيذ الأفعال الممنوحة) زي ما هو —
 *  القفل هنا على فعل المنح نفسه بس. */
export const PERM_GRANT_PLATFORM_OWNER_ONLY =
  'منح أو تعديل أو سحب الصلاحيات لمالك المنصة بس — الموظف ما يمنحش ولا يعدّل صلاحيات حد مهما كانت صلاحياته';
export const PERM_GRANT_ACTIVITY_OWNER_ONLY =
  'منح أو تعديل أو سحب صلاحيات الموظفين لصاحب النشاط بس — الموظف ما يمنحش ولا يعدّل صلاحيات حد مهما كانت صلاحياته';

/** AUTHORITY POLICY (Hassan batch 2 + Claude, 2026-12-21) — one
 *  explicit level per operation, replacing the inconsistent
 *  "any admin = owner" checks. Levels: platform-owner (admin +
 *  owner email) / admin (admin, other email, '*' wildcard) /
 *  delegated (explicit granted code, scoped as granted) / none.
 *   - Grant/edit/revoke platform permissions
 *     (assertPlatformOwnerOnly): platform-owner ONLY. Sensitive:
 *     a second admin must not mint or widen authority.
 *   - Destructive execution (assertDestructiveOwnerOnly),
 *     expansion centre, backup restore, card-gateway credentials:
 *     platform-owner ONLY (already so there; now one helper).
 *   - Self-dealing exemption (assertNotSelfDealing):
 *     platform-owner ONLY. An admin/delegate deciding his OWN
 *     money/status is denied like any delegate.
 *   - Named delegable operations (assertOwnerOrGranted[/ForVendor]
 *     with a non-empty granted list): platform-owner, admin
 *     (wildcard covers the named code), or delegated holder of
 *     that exact code — Ahmed's full-delegation rule (2026-12-10)
 *     stands: a code he explicitly granted (incl. financial
 *     codes like refunds.execute) must actually work for its
 *     holder; the self-dealing guard above is what stops the
 *     holder deciding his OWN case. With an EMPTY granted list
 *     the operation has no delegable code, so it is
 *     platform-owner ONLY — an admin wildcard does not pass.
 *   - Acting on a user account (assertCanActOnUser):
 *     platform-owner on anyone; admin only on non-admin users
 *     (never the owner, never another admin); delegated under
 *     the existing hierarchy ceiling.
 *   - Global/user kill-switch (PermissionsGuard veto): exempts
 *     platform-owner ONLY; an admin's '*' is still vetoed.
 *  Owner operation is unchanged: Ahmed's seed account is admin +
 *  owner email, so every surface above still opens for him. */

/** منح صلاحيات موظفي المنصة: مالك المنصة بهويته (admin + بريد
 *  المالك) بس — أدمن تاني أو موظف مهما كانت صلاحياته 403. */
export async function assertPlatformOwnerOnly(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  message: string = PERM_GRANT_PLATFORM_OWNER_ONLY,
): Promise<void> {
  const db = user?.id
    ? await ds.getRepository(User).findOne({ where: { id: user.id } })
    : null;
  // Owner identity, not any admin (2026-12-21 legacy closure): a
  // second admin account must not grant/revoke platform permissions.
  if (isPlatformOwnerRow(db)) return;
  throw new ForbiddenException(message);
}

// Platform Owner identity lives in the platform-owner leaf module
// (see there); re-exported here for existing importers.
export {
  DEFAULT_PLATFORM_OWNER_EMAIL,
  platformOwnerEmail,
} from './platform-owner';

export const DESTRUCTIVE_OWNER_ONLY =
  'الإجراء المدمر ده لمالك المنصة بس — الصلاحية الممنوحة تحضير ومعاينة بس، مش تنفيذ';

/** P0 (Hassan, 2026-12-21) — legacy destructive EXECUTION is the
 *  Platform Owner alone: DB role admin AND the owner email, re-read
 *  from the DB on every call. A granted permission (admin.reset /
 *  admin.storage / admin.users), the wildcard '*', another admin
 *  account, or a JWT claim never executes a destructive legacy
 *  route; grants stay valid for preparation/preview and for every
 *  non-destructive area. This does NOT enable any destructive
 *  action through the Action Registry — the three legacy routes
 *  stay inventoried enabled:false pending migration; it only closes
 *  the grantable-execution hole in the handlers that remain mounted.
 *  Fail-closed: a missing DB row refuses. */
export async function assertDestructiveOwnerOnly(
  ds: DataSource | EntityManager,
  user: AuthedUser,
): Promise<void> {
  const db = user?.id
    ? await ds.getRepository(User).findOne({ where: { id: user.id } })
    : null;
  if (isPlatformOwnerRow(db)) return;
  throw new ForbiddenException(DESTRUCTIVE_OWNER_ONLY);
}

export const HIGH_RISK_OWNER_ONLY =
  'الإجراء الحساس ده تنفيذُه لمالك المنصة بس — الصلاحية الممنوحة تحضير وقراءة بس، مش تنفيذ';

/** Legacy high-risk EXECUTION (2026-12-21, Claude+Hassan closure):
 *  the 34 inventoried legacy high routes execute for the Platform
 *  Owner identity alone (DB admin + owner email, re-read per call).
 *  A granted permission, the wildcard '*', or another admin account
 *  may only prepare/read through the non-high routes. Enforced
 *  centrally by LegacyHighOwnerInterceptor from the classification
 *  inventory, and directly where a service needs it. Fail-closed. */
export async function assertHighRiskOwnerOnly(
  ds: DataSource | EntityManager,
  user: AuthedUser,
): Promise<void> {
  const db = user?.id
    ? await ds.getRepository(User).findOne({ where: { id: user.id } })
    : null;
  if (isPlatformOwnerRow(db)) return;
  throw new ForbiddenException(HIGH_RISK_OWNER_ONLY);
}

/** Explicit preparation grant for high/destructive previews: the
 *  Platform Owner, or an UNSCOPED holder of the exact named code.
 *  The wildcard '*' alone, another admin account, a scoped vendor
 *  employee, or a base-role code never prepares — preparation is a
 *  deliberate named grant, mirroring the registry preparePermission
 *  rule (executor assertActor). Returns the actor kind. */
export async function assertExplicitPrepare(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  permission: string,
): Promise<'owner' | 'preparer'> {
  const db = user?.id
    ? await ds.getRepository(User).findOne({ where: { id: user.id } })
    : null;
  if (!db) throw new ForbiddenException('لازم تسجل دخولك الأول');
  if (isPlatformOwnerRow(db)) return 'owner';
  const eff = await effectivePermissions(ds, user, db);
  if (!eff.scopeVendorId && eff.permissions.includes(permission)) {
    await assertNoPlatformVeto(ds, user, [permission], eff.authorityLevel);
    return 'preparer';
  }
  throw new ForbiddenException(
    'تحضير الإجراء ده محتاج صلاحية صريحة بالاسم — التنفيذ لمالك المنصة بس',
  );
}

/** منح صلاحيات موظفي نشاط (تاجر أو شركة توصيل): صاحب النشاط نفسه
 *  بس — موظف النشاط/الشركة وموظف المنصة ومالك المنصة بره نطاقه،
 *  أي حد غير صاحب النشاط 403. */
export function assertActivityOwnerOnly(
  vendor: { ownerId: string },
  user: AuthedUser,
): void {
  if (vendor.ownerId === user.id) return;
  throw new ForbiddenException(PERM_GRANT_ACTIVITY_OWNER_ONLY);
}

/** Task C (2026-12-14) — conflict-of-interest / self-dealing guard:
 *  a delegated (non-owner) actor may never decide his OWN money or
 *  status through a platform-delegated permission: his commission
 *  rate / mark-paid / recruiter assignment, the escalation delegate
 *  (self-appointment), his own refund, a report on his own activity,
 *  his own vendor's revenue terms, his own courier status, or his
 *  own password via the admin reset path (which bypasses the
 *  current-password check). Only the Platform Owner identity
 *  (admin + owner email) is exempt — he is the principal, not a
 *  delegate; a second admin deciding his own case is denied like
 *  any delegate (2026-12-21). Delegation to OTHER people is
 *  untouched. */
export async function assertNotSelfDealing(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  targetUserId: string | null | undefined,
): Promise<void> {
  if (!targetUserId || targetUserId !== user.id) return;
  // Fail closed: without a DB handle the owner exemption cannot be
  // proven, so a delegated self-decision is refused, never crashed.
  const db = ds?.getRepository
    ? await ds.getRepository(User).findOne({ where: { id: user.id } })
    : null;
  if (isPlatformOwnerRow(db)) return;
  throw new ForbiddenException(
    'ماينفعش تقرّر في فلوسك أو حالتك أنت بصلاحية مفوَّضة — ده لمالك المنصة أو موظف تاني',
  );
}

/** Adv5 P2-9: at least one alternative code is not vetoed by the
 *  platform kill-switch (global/user). The list is any-of, so each
 *  code is checked on its own. */
async function anyCodeNotVetoed(
  ds: DataSource | EntityManager,
  userId: string,
  perms: string[],
): Promise<boolean> {
  for (const perm of perms) {
    if (!(await platformOptionVeto(ds, userId, [perm]))) return true;
  }
  return false;
}

export async function assertOwnerOrGranted(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  grantedPermissions: string[] = [],
): Promise<void> {
  const db = await ds.getRepository(User).findOne({ where: { id: user.id } });
  const level = platformAuthorityLevel(db);
  if (level === 'platform-owner') return;
  // Admin level: the wildcard covers a NAMED delegable operation
  // only. No named code = owner-only operation = denied here.
  // Coverage-API P1-1: the owner's global/user kill-switch vetoes
  // the named codes for a second admin here too — routes without
  // RequirePermissions metadata never reach the guard's veto, so
  // this service re-check is the only gate on those paths.
  if (level === 'admin' && grantedPermissions.length) {
    await assertNoPlatformVeto(ds, user, grantedPermissions, level);
    return;
  }
  if (grantedPermissions.length) {
    const eff = await effectivePermissions(ds, user);
    // '*' is never a delegated grant (custom roles strip it); only
    // the admin/owner levels above may ride it.
    if (
      eff.permissions.includes('*') &&
      eff.authorityLevel === 'admin' &&
      (await anyCodeNotVetoed(ds, user.id, grantedPermissions))
    )
      return;
    // Phase1A.3: a scoped merchant employee's platform-only codes
    // (ads.manage/ads.delete, admin.*, …) are not exercisable —
    // this service re-check must not re-open the guard's denial
    // (updateAd/deleteAd relied on it alone). Non-platform
    // alternatives in the same list stay usable, so mixed grants
    // like ['vendors.manage', 'vendors.approve'] keep working for a
    // scoped holder of the non-platform code.
    const exercisable = eff.scopeVendorId
      ? grantedPermissions.filter((p) => !isPlatformOnlyPermission(p))
      : grantedPermissions;
    if (exercisable.some((p) => eff.permissions.includes(p))) return;
  }
  throw new ForbiddenException('الإجراء ده لمالك المنصة بس');
}

/** Phase1A.2 (merchant scope) — assertOwnerOrGranted for ONE vendor's
 *  activity: a scoped merchant employee (custom role + scopeVendorId)
 *  may use a granted code ONLY on his scoped vendor; the same code on
 *  any other vendor (direct ID) is 403. Unscoped platform staff keep
 *  the platform-wide grant; the platform owner always passes. */
export async function assertOwnerOrGrantedForVendor(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  vendorId: string | null | undefined,
  grantedPermissions: string[] = [],
): Promise<void> {
  const db = await ds.getRepository(User).findOne({ where: { id: user.id } });
  const level = platformAuthorityLevel(db);
  if (level === 'platform-owner') return;
  if (level === 'admin' && grantedPermissions.length) {
    // Coverage-API P1-1: same kill-switch as assertOwnerOrGranted.
    await assertNoPlatformVeto(ds, user, grantedPermissions, level);
    return;
  }
  if (grantedPermissions.length) {
    const eff = await effectivePermissions(ds, user);
    if (
      eff.permissions.includes('*') &&
      eff.authorityLevel === 'admin' &&
      (await anyCodeNotVetoed(ds, user.id, grantedPermissions))
    )
      return;
    const granted = grantedPermissions.some((p) => eff.permissions.includes(p));
    if (granted && !eff.scopeVendorId) return;
    // Phase1A.3: platform-only codes never become scoped-vendor
    // powers, not even on the scoped vendor itself.
    if (
      vendorId &&
      eff.scopeVendorId === vendorId &&
      grantedPermissions.some(
        (p) =>
          !isPlatformOnlyPermission(p) &&
          (eff.customRolePermissions ?? []).includes(p),
      )
    )
      return;
    // Own-activity delegation: an explicit team grant on THIS vendor
    // (incl. TEAM_OWN_ACTIVITY_PERMISSIONS) satisfies the re-check
    // for this vendor only — multi-activity isolation is the row.
    // Platform codes are not team-grantable, so they never pass here.
    if (vendorId) {
      // DB error here denies (findScopeRow) — it must not read as
      // "no team row" and fall through to a weaker check.
      const team = await findScopeRow<VendorTeamMember>(ds, VendorTeamMember, {
        userId: user.id,
        vendorId,
      });
      if (team && teamMembershipActive(team)) {
        for (const perm of grantedPermissions) {
          if (!TEAM_GRANTABLE_PERMISSIONS.has(perm)) continue;
          if (teamRowDenies(team, perm) || teamRowDenies(team, null)) continue;
          if (
            await teamOptionEnabled(
              ds,
              vendorId,
              user.id,
              perm,
              teamRowGrants(team, perm),
            )
          )
            return;
        }
      }
    }
  }
  throw new ForbiddenException(
    'الإجراء ده لمالك المنصة بس — وموظف النشاط في نطاق نشاطه بس',
  );
}

/** Phase1A.2 — scoped-staff check usable by services that only hold a
 *  DataSource: true iff the caller's custom role grants `perm` AND
 *  his scope is exactly this vendor (staffMayAccessVendor on the
 *  DB-resolved effective set). */
export async function scopedStaffMayAccessVendor(
  ds: DataSource | EntityManager,
  user: AuthedUser,
  vendorId: string | null | undefined,
  perm: string,
): Promise<boolean> {
  if (!vendorId) return false;
  const eff = await effectivePermissions(ds, user);
  return !!eff.scopeVendorId && staffMayAccessVendor(eff, vendorId, perm);
}

/** حماية التسلسل (أحمد 2026-12-10): هل الهدف مدير للفاعل؟
 *  - موظف تاجر: صاحب النشاط اللي هو عضو فريقه مديره.
 *  - موظف منصة: مديره في سلسلة Employee.managerId (لحد آخرها)
 *    مديره، ومالك المنصة مدير الكل.
 *  المالك نفسه ما لوش مدير (وحمايته الذاتية في isProtectedUser). */
export async function isManagerOf(
  ds: DataSource | EntityManager,
  actorId: string,
  targetUserId: string,
): Promise<boolean> {
  if (!actorId || !targetUserId || actorId === targetUserId) return false;
  const actor = await ds
    .getRepository(User)
    .findOne({ where: { id: actorId } });
  if (!actor || isPlatformOwnerRow(actor)) return false;
  const target = await ds
    .getRepository(User)
    .findOne({ where: { id: targetUserId } });
  // Level order platform-owner > admin > delegated/none: the owner
  // is every non-owner's manager (incl. a second admin); an admin
  // is a non-admin's manager. Equal admins are not each other's
  // manager — assertCanActOnUser denies admin-on-admin separately.
  if (isPlatformOwnerRow(target)) return true;
  if (target?.role === 'admin') return actor.role !== 'admin';
  if (actor.role === 'admin') return false;
  // موظف تاجر -> صاحب النشاط مديره.
  const teamRows = (
    await ds.getRepository(VendorTeamMember).find({
      where: { userId: actorId },
    })
  ).filter((r) => teamMembershipActive(r));
  if (teamRows.length) {
    const vendors = await ds.getRepository(Vendor).find({
      where: teamRows.map((r) => ({ id: r.vendorId })),
    });
    if (vendors.some((v) => v.ownerId === targetUserId)) return true;
  }
  // موظف منصة -> سلسلة المديرين.
  let emp = await ds
    .getRepository(Employee)
    .findOne({ where: { userId: actorId } });
  const seen = new Set<string>();
  while (emp?.managerId && !seen.has(emp.managerId)) {
    seen.add(emp.managerId);
    const mgr = await ds
      .getRepository(Employee)
      .findOne({ where: { id: emp.managerId } });
    if (!mgr) break;
    // Team-extra P2-5: a suspended/terminated manager is not a
    // manager any more — his account gets no hierarchy shield.
    // The chain still continues past him to HIS manager.
    if (mgr.accountStatus === 'active' && mgr.userId === targetUserId)
      return true;
    emp = mgr;
  }
  return false;
}

/** سقف التسلسل على الأفعال المفوَّضة (تدقيق 2026-12-11): منح
 *  admin.users / employees.manage لموظف ما يديهوش سلطة على اللي
 *  فوقه. قبل الإصلاح ده كان الموظف الممنوح يقدر يعيد ضبط كلمة
 *  مرور مالك المنصة نفسه ويسجل دخول كمالك، ويعلّق مديره ويغيّر
 *  هاتفه/بريده، ويستولي على حساب موظف بصلاحيات أعلى منه.
 *  القاعدة لغير مالك المنصة بهويته (admin + بريد المالك،
 *  2026-12-21): الأدمن التاني يتصرف في غير الأدمن بس — لا في
 *  المالك ولا في أدمن زيه.
 *  - الهدف مالك منصة -> 403 دايمًا لغير المالك.
 *  - الهدف مدير الفاعل (isManagerOf: سلسلة managerId / صاحب
 *    النشاط / المالك) -> 403.
 *  - الهدف عنده صلاحية «مميزة» الفاعل ما عندوش -> 403. المميزة =
 *    أي كود في ADMIN_PERMISSIONS أو كود مش في أي دور أساسي
 *    (عميل/تاجر/مندوب) — يعني صلاحيات الموظفين الممنوحة بس،
 *    فإعادة ضبط عميل/تاجر/موظف عادي تفضل شغالة بالتفويض زي ما
 *    أحمد قرر، والاستيلاء على حساب أعلى يقف.
 *  صلاحيات الهدف المميزة تُحسب من الفعّالة + دور المخصص الخام
 *  (الموظف الموقوف صلاحياته الفعّالة فاضية مؤقتًا لكن دوره لسه
 *  مربوط بيه ويرجع عند التفعيل — ما ينفعش الاستيلاء عليه وهو
 *  موقوف). الفاعل على نفسه مسموح (مفيش تصعيد). */
const BASE_PERMISSION_SET: ReadonlySet<string> = BASE_PERMISSION_CODES;
function privilegedPermissions(permissions: string[]): string[] {
  // ADMIN_ONLY (مش ADMIN_PERMISSIONS كلها): refunds.view/create
  // موجودة في قائمة الأدمن وفي دور العميل الأساسي معًا — كل عميل
  // عنده، فمش امتياز. نفس تمييز teamGrantsAll فوق.
  return permissions.filter(
    (p) =>
      p === '*' || ADMIN_ONLY_PERMISSIONS.has(p) || !BASE_PERMISSION_SET.has(p),
  );
}
export async function assertCanActOnUser(
  ds: DataSource | EntityManager,
  actor: AuthedUser,
  targetUserId: string,
): Promise<void> {
  if (!actor?.id || !targetUserId || actor.id === targetUserId) return;
  // Self-action stays allowed here (no escalation); deciding his
  // OWN money/status is assertNotSelfDealing's job at the call site.
  const actorDb = await ds
    .getRepository(User)
    .findOne({ where: { id: actor.id } });
  const actorLevel = platformAuthorityLevel(actorDb);
  if (actorLevel === 'platform-owner') return;
  const targetDb = await ds
    .getRepository(User)
    .findOne({ where: { id: targetUserId } });
  if (!targetDb) return; // caller 404s on the missing row itself
  if (isPlatformOwnerRow(targetDb)) {
    throw new ForbiddenException(
      'ممنوع تتصرف في حساب مالك المنصة — حماية التسلسل',
    );
  }
  if (actorLevel === 'admin') {
    // Admin level acts on ordinary users only — never another
    // admin (equal authority; only the owner acts on admins).
    if (targetDb.role === 'admin') {
      throw new ForbiddenException(
        'ممنوع تتصرف في حساب أدمن تاني — ده لمالك المنصة بس',
      );
    }
    return;
  }
  if (targetDb.role === 'admin') {
    throw new ForbiddenException(
      'ممنوع تتصرف في حساب مالك المنصة — حماية التسلسل',
    );
  }
  if (await isManagerOf(ds, actor.id, targetUserId)) {
    throw new ForbiddenException('ممنوع تتصرف في حساب مديرك — حماية التسلسل');
  }
  const targetEffective = await effectivePermissions(ds, {
    ...actor,
    id: targetUserId,
  });
  const targetPrivileged = new Set(
    privilegedPermissions(targetEffective.permissions),
  );
  if (targetDb.customRoleId) {
    const role =
      (await ds
        .getRepository(RoleEntity)
        .findOne({ where: { id: targetDb.customRoleId } })) ??
      (await ds
        .getRepository(RoleEntity)
        .findOne({ where: { name: targetDb.customRoleId } }));
    for (const p of privilegedPermissions(role?.permissions ?? []))
      targetPrivileged.add(p);
  }
  // Adversarial audit2 (2026-12-21): team grants were invisible
  // here — a target holding own-activity team codes
  // (refunds.execute, orders.delete, …) read as unprivileged, so a
  // delegate lacking them could reset his password and inherit
  // them. Raw stored grantable codes count (a suspended row's
  // grants return on reactivation, same as the custom role above);
  // the actor's own team grants do NOT offset them — team authority
  // is scoped to its activity, never platform hierarchy credit.
  const targetTeamRows = await ds
    .getRepository(VendorTeamMember)
    .find({ where: { userId: targetUserId } });
  const nowMs = Date.now();
  for (const row of targetTeamRows) {
    const stored = Array.isArray(row.permissions) ? row.permissions : [];
    for (const p of privilegedPermissions(
      stored.filter(
        (c): c is string =>
          typeof c === 'string' && TEAM_GRANTABLE_PERMISSIONS.has(c),
      ),
    ))
      targetPrivileged.add(p);
    // Audit3 P2-2: stored codes were the only team grants counted.
    // A sensitive code held ONLY via a future/current allow window
    // (refunds.execute starting tomorrow), an emergency delegation,
    // or a vendor/employee toggle enable read as unprivileged, so a
    // delegate lacking it could act on (suspend/edit/end) the
    // holder — hierarchy-ceiling break. Count every non-expired
    // allow window (parse already drops malformed/non-grantable
    // allows), exactly as stored grants count before reactivation.
    for (const w of parseTeamPermissionWindows(row)) {
      if (w.effect !== 'allow' || w.code === null) continue;
      if (w.endsMs <= nowMs) continue;
      for (const p of privilegedPermissions([w.code])) targetPrivileged.add(p);
    }
    // Emergency delegation (active or not-yet-started, i.e. not
    // expired/revoked) lets the holder edit OTHER members'
    // scheduling grants — a privilege no platform code the actor
    // holds offsets, so it counts under a synthetic code only the
    // owner/admin paths above pass.
    const delegationState = emergencyDelegationState(
      (row as { emergencyDelegation?: unknown }).emergencyDelegation,
      nowMs,
    );
    if (delegationState === 'active' || delegationState === 'not_started')
      targetPrivileged.add('emergency_delegation');
  }
  // Vendor/employee toggle enables are timed team grants exactly
  // like row permissions (teamOptionEnabled). Count a code the
  // toggle currently enables, and one a timed disable reverts TO
  // enabled at expiry (future grant). Global/user enables never
  // grant, so those scopes are not queried. A toggle-read failure
  // propagates (fail closed), same as the guard's veto read.
  if (targetTeamRows.length) {
    const clauses = targetTeamRows.flatMap((row) => [
      {
        scope: 'vendor' as const,
        scopeId: toggleScopeId('vendor', { vendorId: row.vendorId }),
      },
      {
        scope: 'employee' as const,
        scopeId: toggleScopeId('employee', {
          vendorId: row.vendorId,
          userId: targetUserId,
        }),
      },
    ]);
    const toggleRows = await optionToggleRows(
      ds,
      [...TEAM_GRANTABLE_PERMISSIONS],
      clauses,
    );
    for (const t of toggleRows) {
      if (!TEAM_GRANTABLE_PERMISSIONS.has(t.optionKey)) continue;
      const expMs = t.expiresAt ? new Date(t.expiresAt).getTime() : NaN;
      const enablesNow =
        t.enabled === true && (!Number.isFinite(expMs) || nowMs < expMs);
      const revertsToEnable = t.revertTo === true;
      if (!enablesNow && !revertsToEnable) continue;
      for (const p of privilegedPermissions([t.optionKey]))
        targetPrivileged.add(p);
    }
  }
  if (!targetPrivileged.size) return;
  const actorEffective = await effectivePermissions(ds, actor);
  const actorPrivileged = new Set(
    privilegedPermissions(actorEffective.permissions),
  );
  const missing = [...targetPrivileged].filter((p) => !actorPrivileged.has(p));
  if (missing.length) {
    throw new ForbiddenException(
      'ممنوع تتصرف في حساب صلاحياته أعلى من صلاحياتك — حماية التسلسل',
    );
  }
}

export function validateTeamPermissions(permissions: unknown): string[] {
  if (permissions === undefined || permissions === null) return [];
  if (!Array.isArray(permissions)) throw new Error('الصلاحيات لازم تكون قائمة');
  const out: string[] = [];
  for (const p of permissions) {
    const code = String(p);
    if (!TEAM_GRANTABLE_PERMISSIONS.has(code)) {
      throw new Error(
        `الصلاحية «${code}» مش من صلاحيات جانب التاجر القابلة للمنح للموظفين`,
      );
    }
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    @InjectDataSource() private ds: DataSource,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (!required?.length) return true; // no permission metadata -> auth only
    const req = ctx.switchToHttp().getRequest<PermissionsRequest>();
    const user = req.user;
    if (!user) throw new ForbiddenException('لازم تسجّل دخولك الأول');
    const {
      permissions,
      scopeVendorId,
      customRolePermissions,
      authorityLevel,
    } = await effectivePermissions(this.ds, user);
    req.effectivePermissions = permissions;
    req.scopeVendorId = scopeVendorId;
    // Timed option toggles (Ahmed 2026-12-15): a global/user disable
    // vetoes the option for everyone it covers, team grants
    // included — checked BEFORE the permission/team paths so no
    // lower scope can re-open it. Only the Platform Owner identity
    // (admin + owner email) is exempt: a kill-switch must never
    // lock Ahmed out of his panel, but a second admin's '*' is
    // still vetoed (2026-12-21). A toggle-read DB failure
    // propagates out of platformOptionVeto = request denied.
    if (authorityLevel !== 'platform-owner') {
      const veto = await platformOptionVeto(this.ds, user.id, required);
      if (veto) {
        throw new ForbiddenException(
          `الخيار ده معطّل حاليًا (${veto.perm}) — ${veto.source === 'global' ? 'معطّل على مستوى المنصة كلها' : 'معطّل لحسابك'}`,
        );
      }
    }
    const ok =
      permissions.includes('*') || permissionsSatisfy(permissions, required);
    if (!ok) {
      // Round-2 audit B-1 — vendor team fallback: the route guard is
      // coarse (it only sees platform-wide effective permissions), while
      // a team grant is vendor-scoped. When the required permission is
      // missing platform-wide, resolve the route's vendor and allow iff
      // an ACTIVE team row for THAT vendor grants EVERY required
      // permission. The service layer still enforces the vendor match,
      // so this only opens a gate the service already guards.
      if (await this.teamGrantsAll(req, user.id, required)) return true;
      throw new ForbiddenException(
        `ماعندكش صلاحية تنفيذ هذا الإجراء (الصلاحية المطلوبة: ${required.join(', ')})`,
      );
    }
    // Phase1A.2 (merchant scope, direct-ID): a scoped merchant
    // employee's custom-role codes work ONLY inside his scoped
    // vendor's activity. The guard used to pass him on ANY vendor's
    // row when the role carried the code (services that only checked
    // the code — vendors.manage / subscriptions.manage / ads.manage
    // / refunds.execute … — then acted on the other vendor). Resolve
    // the vendor this route acts on (param / query / :id row) and
    // 403 a mismatch. Earned capacities stay intact: his OWN vendor,
    // a team row at that vendor, his own customer row
    // (order/booking/refund/viewing/service-request/job application),
    // and his own courier task are never confined by the scope.
    if (
      scopeVendorId &&
      required.some((p) => (customRolePermissions ?? []).includes(p))
    ) {
      // Platform-management codes never ride along with a merchant
      // scope (PLATFORM_ONLY_PERMISSIONS — incl. ads.manage since
      // Phase1A.3: banners / ads report / packages / review have no
      // vendor target to confine to, so the code itself is denied).
      if (required.some((p) => isPlatformOnlyPermission(p))) {
        // A scoped custom role never exercises platform codes — but
        // an explicit team grant from the activity owner on the
        // target row's vendor (ads.manage/ads.delete on his own
        // activity's ad) is the vendor's own delegation, scoped by
        // teamGrantsAll to that row. No team grant = platform 403.
        if (await this.teamGrantsAll(req, user.id, required)) return true;
        throw new ForbiddenException(
          'صلاحياتك مقصورة على نشاطك المسند إليك — الإجراء ده شغل إدارة منصة',
        );
      }
      await this.assertScopeConfines(req, user.id, scopeVendorId, required);
    }
    return true;
  }

  private async assertScopeConfines(
    req: PermissionsRequest,
    userId: string,
    scopeVendorId: string,
    required: string[] = [],
  ): Promise<void> {
    const strictNoTarget = required.some((p) =>
      SCOPED_NO_TARGET_PLATFORM_PERMISSIONS.has(p),
    );
    const params = req?.params ?? {};
    const query = req?.query ?? {};
    const deny = () => {
      throw new ForbiddenException(
        'صلاحياتك مقصورة على نشاطك المسند إليك — النشاط ده بره نطاقك',
      );
    };
    let vendorId: string | null = null;
    let selfRow = false;
    const vendorIdParam =
      typeof params.vendorId === 'string' && UUID_RE.test(params.vendorId)
        ? params.vendorId
        : null;
    const vendorIdQuery =
      typeof query.vendorId === 'string' && UUID_RE.test(query.vendorId)
        ? query.vendorId
        : null;
    const rawBodyVendorId = req?.body?.vendorId;
    const bodyVendorId =
      typeof rawBodyVendorId === 'string' && UUID_RE.test(rawBodyVendorId)
        ? rawBodyVendorId
        : null;
    // Phase4 perm/reports: target precedence is the :id ROW's
    // vendor > params.vendorId > query.vendorId > body.vendorId.
    // Caller-supplied values must NEVER override the row the route
    // actually acts on — a scoped employee approved ANOTHER
    // vendor's refund by appending ?vendorId=<his scope> to
    // POST /refunds/:id/approve (guard trusted the query, service
    // never re-checked scope). Query/body only name the target
    // when NO :id row exists at all (payments/vendor?vendorId=,
    // POST /settlements {vendorId}).
    // Fail-closed (Hassan batch 2 + Claude, 2026-12-21): a DB
    // error during row resolution is NOT "row not found"
    // (findScopeRow denies; only proven 42P01 reads as absent),
    // and a row that EXISTS but whose vendor cannot be resolved
    // denies outright — no caller-supplied fallback, no searching
    // other entity tables for a friendlier answer. The only
    // vendor-less rows that still pass are the designed ones
    // (open order / vendor-less booking / broadcast service
    // request / own courier task / own customer row, non-strict).
    const id =
      typeof params.id === 'string' && UUID_RE.test(params.id)
        ? params.id
        : null;
    if (id) {
      const find = async (
        e: EntityTarget<ScopeTargetRow>,
        select: FindOptionsSelect<ScopeTargetRow>,
      ): Promise<ScopeTargetRow | null> =>
        findScopeRow<ScopeTargetRow>(this.ds, e, { id }, select);
      const vendor = await find(Vendor, { id: true, ownerId: true });
      if (vendor) {
        vendorId = vendor.id ?? id;
        selfRow = vendor.ownerId === userId;
      }
      if (!vendorId) {
        const order = await find(Order, { vendorId: true, userId: true });
        if (order) {
          vendorId = order.vendorId ?? null;
          selfRow = order.userId === userId;
          if (!vendorId) {
            if (strictNoTarget) deny();
            return;
          }
        }
      }
      if (!vendorId) {
        const booking = await find(Booking, {
          vendorId: true,
          resourceId: true,
          userId: true,
        });
        if (booking) {
          selfRow = booking.userId === userId;
          vendorId = booking.vendorId ?? null;
          if (!vendorId && booking.resourceId) {
            const res = await findScopeRow<ScopeTargetRow>(
              this.ds,
              BookableResource,
              { id: booking.resourceId },
              { vendorId: true },
            );
            vendorId = res?.vendorId ?? null;
          }
          if (!vendorId) {
            if (strictNoTarget) deny();
            return;
          }
        }
      }
      if (!vendorId) {
        for (const e of [
          Product,
          BookableResource,
          Subscription,
          SubscriptionPaymentReceipt,
          PaymentReceipt,
          AdCampaign,
          Job,
          ViewingRequest,
          Settlement,
          CommissionStatement,
        ]) {
          const row = await find(e, {
            vendorId: true,
            ...(e === ViewingRequest || e === PaymentReceipt
              ? { userId: true }
              : {}),
          });
          if (row) {
            vendorId = row.vendorId ?? null;
            if (row.userId === userId) selfRow = true;
            if (!vendorId) {
              // Row exists, vendor unresolved: deny (own customer
              // row, non-strict, excepted) — never fall through
              // to refund/SR/… tables or a caller-supplied vendor.
              if (!strictNoTarget && selfRow) return;
              deny();
            }
            break;
          }
        }
      }
      if (!vendorId) {
        const refund = await find(RefundRequest, {
          vendorId: true,
          userId: true,
        });
        if (refund) {
          vendorId = refund.vendorId ?? null;
          selfRow = refund.userId === userId;
          if (!vendorId) {
            if (!strictNoTarget && selfRow) return;
            deny();
          }
        }
      }
      if (!vendorId) {
        const sr = await find(ServiceRequest, { vendorId: true, userId: true });
        if (sr) {
          // Broadcast request (no vendor yet): quoting it FOR the
          // scoped vendor is the service's call — never confined here.
          if (!sr.vendorId) {
            if (strictNoTarget) deny();
            return;
          }
          vendorId = sr.vendorId;
          selfRow = sr.userId === userId;
        }
      }
      if (!vendorId) {
        const app = await find(JobApplication, { jobId: true, userId: true });
        if (app) {
          selfRow = app.userId === userId;
          const job = app.jobId
            ? await findScopeRow<ScopeTargetRow>(
                this.ds,
                Job,
                { id: app.jobId },
                { vendorId: true },
              )
            : null;
          vendorId = job?.vendorId ?? null;
          if (!vendorId) {
            if (!strictNoTarget && selfRow) return;
            deny();
          }
        }
      }
      if (!vendorId) {
        const delivery = await find(Delivery, {
          orderId: true,
          courierId: true,
        });
        if (delivery) {
          if (delivery.courierId) {
            const cour = await findScopeRow<ScopeTargetRow>(
              this.ds,
              Courier,
              { id: delivery.courierId },
              { userId: true },
            );
            if (cour?.userId === userId) {
              if (strictNoTarget) deny();
              return;
            } // his own courier task
          }
          const anchor = delivery.orderId
            ? await findScopeRow<ScopeTargetRow>(
                this.ds,
                Order,
                { id: delivery.orderId },
                { vendorId: true },
              )
            : null;
          vendorId = anchor?.vendorId ?? null;
          // Delivery exists but its anchor vendor is unresolved
          // (vendor-less open order / missing anchor): deny, no
          // caller-supplied fallback.
          if (!vendorId) deny();
        }
      }
      if (!vendorId) {
        // Platform-wide rows a scoped employee must never manage:
        // a vendor-less coupon / review is not his activity.
        const coupon = await find(Coupon, { vendorId: true });
        if (coupon) {
          if (!coupon.vendorId) deny();
          vendorId = coupon.vendorId ?? null;
        }
      }
      if (!vendorId) {
        const review = await find(Review, { vendorId: true, userId: true });
        if (review) {
          if (review.userId === userId) {
            if (strictNoTarget) deny();
            return;
          }
          if (!review.vendorId) deny();
          vendorId = review.vendorId ?? null;
        }
      }
    }
    // Phase4 permsec2: a caller-supplied query/body vendorId must
    // never ESTABLISH the target for a strict (platform-surface)
    // code. Strict routes whose :id row does not resolve to a vendor
    // (subscription plans, admin/run-*, delegate, tiers, owner
    // wallet, disputes/:ticketId) are platform surfaces; appending
    // ?vendorId=<scope> or {vendorId: <scope>} used to pass the guard
    // and the service only re-checked the code, so a scoped employee
    // could edit/delete plans, set the commission delegate, or run
    // platform sweeps. The one exception is /settlements, whose
    // service scope-checks create and filters list to the scope.
    // A :vendorId route param naming a DIFFERENT vendor than the
    // resolved :id row is a spoof shape — deny, never prefer it.
    if (vendorId && vendorIdParam && vendorId !== vendorIdParam) deny();
    if (!vendorId) vendorId = vendorIdParam;
    const callerSuppliedTarget = !vendorId && !!(vendorIdQuery ?? bodyVendorId);
    if (!vendorId) vendorId = vendorIdQuery ?? bodyVendorId;
    if (vendorId === scopeVendorId) {
      if (strictNoTarget && callerSuppliedTarget) {
        const reqPath = String(req?.path ?? req?.url ?? req?.originalUrl ?? '')
          .split('?')[0]
          .replace(/\/+$/, '');
        const method = String(req?.method ?? 'GET').toUpperCase();
        const settlementsOwnScope =
          (reqPath === '/settlements' || reqPath.endsWith('/settlements')) &&
          (method === 'GET' || method === 'POST');
        if (!settlementsOwnScope) deny();
      }
      return;
    }
    if (!vendorId) {
      // GET /settlements is the one strict-code list whose service
      // filters to the scope itself (SettlementsService.list) — the
      // blanket no-target denial made that filter dead code and hid
      // the scoped vendor's own settlements from its employee.
      // Every other subscriptions.manage list (subscribers /
      // payments / dues) is platform-wide in its service and stays
      // denied here.
      const reqPath = String(req?.path ?? req?.url ?? req?.originalUrl ?? '')
        .split('?')[0]
        .replace(/\/+$/, '');
      if (
        strictNoTarget &&
        String(req?.method ?? 'GET').toUpperCase() === 'GET' &&
        (reqPath === '/settlements' || reqPath.endsWith('/settlements'))
      )
        return;
      // كود منصة بلا هدف نشاط قابل للحلّ = سطح منصة كامل.
      if (strictNoTarget) deny();
      return;
    }
    // قدرات مكتسبة لا يحبسها النطاق: نشاطه هو أو عضوية فريق نشطة
    // عند الهدف. صف العميل نفسه لا يكفي لكود صارم (حذف طلبك أنت
    // بـ orders.delete شغل مالك لا موظف مقيّد).
    const target = await findScopeRow<ScopeTargetRow>(
      this.ds,
      Vendor,
      { id: vendorId },
      { id: true, ownerId: true },
    );
    if (target?.ownerId === userId) return;
    const team = await findScopeRow<VendorTeamMember>(
      this.ds,
      VendorTeamMember,
      { userId, vendorId },
    );
    // Mere team membership at the target vendor is NOT a bypass: the
    // target activity's own team row must grant EVERY required code
    // (explicit grant, unexpired, no deny window, option toggles
    // honoured) — a grant at another activity of the same owner, or
    // membership without the code, confines exactly as before. The
    // activity-owner bypass above is unchanged.
    if (team && teamMembershipActive(team) && required.length) {
      let teamGrants = true;
      for (const perm of required) {
        if (
          !TEAM_GRANTABLE_PERMISSIONS.has(perm) ||
          teamRowDenies(team, perm) ||
          teamRowDenies(team, null) ||
          !(await teamOptionEnabled(
            this.ds,
            vendorId,
            userId,
            perm,
            teamRowGrants(team, perm),
          ))
        ) {
          teamGrants = false;
          break;
        }
      }
      if (teamGrants) return;
    }
    if (!strictNoTarget && selfRow) return;
    deny();
  }

  /** Round-2 audit B-1 — resolve the vendor a route acts on and check
   *  the caller's ACTIVE team row for it. Exact permission matches
   *  only ('*' inside a team row is NOT a wildcard); admin.* is never
   *  team-grantable; non-UUID :id values (e.g. 'mine', 'stale') resolve
   *  to nothing and keep the original 403.
   *  Security-review fix: admin-ONLY permissions are never
   *  team-grantable either — blocking only the 'admin.' prefix was
   *  not enough (most admin-only codes carry no such prefix).
   *  Own-activity delegation (Ahmed 2026-12-15) narrows that rule to
   *  an allowlist: a team row may carry ONLY TEAM_GRANTABLE codes,
   *  and the admin-only members of that set
   *  (TEAM_OWN_ACTIVITY_PERMISSIONS) pass ONLY scoped to the team
   *  row's own vendor via the resolved :id row below — never
   *  platform-wide, never on a vendor-less row, never via a
   *  caller-supplied ?vendorId=. Everything else admin-only
   *  (admin.*, subscriptions.manage, vendors.manage/approve,
   *  couriers.approve/manage, budget/expenses…) still fails here
   *  however it was stuffed into a team row. */
  private async teamGrantsAll(
    req: PermissionsRequest,
    userId: string,
    required: string[],
  ): Promise<boolean> {
    if (
      !required.length ||
      required.some((p) => !TEAM_GRANTABLE_PERMISSIONS.has(p))
    )
      return false;
    const ownActivity = required.some((p) =>
      TEAM_OWN_ACTIVITY_PERMISSIONS.has(p),
    );
    const params = req?.params ?? {};
    const id = typeof params.id === 'string' ? params.id : null;
    const vendorIdParam =
      typeof params.vendorId === 'string' ? params.vendorId : null;
    // فريق ٤ جولة ١ (2026-12-12): مسارات التوصيل تحمل النشاط في
    // الاستعلام (?vendorId= لقائمة المناديب المتاحين) لا في المسار —
    // من غيره صلاحية deliveries.assign الممنوحة لموظف الفريق كانت
    // ميتة: الحارس يرفض قبل ما الخدمة (اللي بتنطّق الصفوف بنشاط
    // الموظف) تشتغل أصلًا.
    const query = req?.query ?? {};
    const vendorIdQuery =
      typeof query.vendorId === 'string' && UUID_RE.test(query.vendorId)
        ? query.vendorId
        : null;
    // Phase4 permsec2: target precedence is the :id ROW's vendor >
    // :vendorId param > ?vendorId= query. The query used to win over
    // the row, so a team member of vendor A passed the guard on
    // vendor B's order/product/refund by appending ?vendorId=A —
    // the same spoof assertScopeConfines was fixed for, left open
    // here for every guard-only service behind a team grant.
    let vendorId: string | null = null;
    let broadcastRow = false;
    if (id && UUID_RE.test(id)) {
      // Fail-closed (Hassan batch 2 + Claude, 2026-12-21): every
      // resolution read goes through findScopeRow — a DB error is
      // NOT "row not found" (only proven 42P01 reads as absent)
      // and denies the team path outright; a row that EXISTS but
      // whose vendor cannot be resolved likewise denies, with no
      // vendorIdParam/?vendorId= fallback and no searching other
      // entity tables for a friendlier answer. The designed
      // exception is a broadcast service request (quoting it FOR
      // a team vendor is the service's call; own-activity codes
      // still deny on it).
      const find = async (
        e: EntityTarget<ScopeTargetRow>,
        select: FindOptionsSelect<ScopeTargetRow>,
        rowId: string = id,
      ): Promise<ScopeTargetRow | null> =>
        findScopeRow<ScopeTargetRow>(this.ds, e, { id: rowId }, select);
      try {
        const order = await find(Order, { vendorId: true });
        if (order) {
          if (!order.vendorId) return false; // vendor-less open order
          vendorId = order.vendorId;
        }
        if (!vendorId) {
          const booking = await find(Booking, {
            vendorId: true,
            resourceId: true,
          });
          if (booking) {
            vendorId = booking.vendorId ?? null;
            if (!vendorId && booking.resourceId) {
              const res = await find(
                BookableResource,
                { vendorId: true },
                booking.resourceId,
              );
              vendorId = res?.vendorId ?? null;
            }
            if (!vendorId) return false;
          }
        }
        if (!vendorId) {
          const resource = await find(BookableResource, { vendorId: true });
          if (resource) {
            if (!resource.vendorId) return false;
            vendorId = resource.vendorId;
          }
        }
        if (!vendorId) {
          // فكرة 1: PATCH/DELETE /products/:id — نشاط المنتج هو النطاق.
          const product = await find(Product, { vendorId: true });
          if (product) {
            if (!product.vendorId) return false;
            vendorId = product.vendorId;
          }
        }
        if (!vendorId) {
          // فكرة 1 (تحقق مالي 2026-12-10): مسارات تسوية الاسترداد
          // (/refunds/:id/cash-hold|payout-proof) — نشاط طلب الاسترداد
          // هو النطاق، وصلاحية refunds.cash_proof في صف الفريق تفتحها.
          const refund = await find(RefundRequest, { vendorId: true });
          if (refund) {
            if (!refund.vendorId) return false;
            vendorId = refund.vendorId;
          }
        }
        if (!vendorId) {
          // فريق ٤ جولة ١: POST /deliveries/:id/assign — :id مهمة
          // توصيل، ونشاطها نشاط طلبها الأساسي (المهمة المجمّعة تخص
          // كل تجارها والخدمة تعيد فحص عضوية أيٍّ منهم).
          const delivery = await find(Delivery, { orderId: true });
          if (delivery) {
            const anchor = delivery.orderId
              ? await find(Order, { vendorId: true }, delivery.orderId)
              : null;
            if (!anchor?.vendorId) return false;
            vendorId = anchor.vendorId;
          }
        }
        if (!vendorId) {
          // viewing.manage / jobs.create team grants: the viewing
          // request's / job's vendor is the scope (previously only a
          // spoofable ?vendorId= could open these for team members).
          for (const e of [ViewingRequest, Job]) {
            const row = await find(e, { vendorId: true });
            if (row) {
              if (!row.vendorId) return false;
              vendorId = row.vendorId;
              break;
            }
          }
        }
        if (!vendorId) {
          const sr = await find(ServiceRequest, { vendorId: true });
          if (sr) {
            if (sr.vendorId) vendorId = sr.vendorId;
            // Quoting a broadcast request FOR a team vendor is the
            // service's call — but deleting/acting destructively on a
            // vendor-less request is nobody's own activity: deny.
            else if (ownActivity) return false;
            else broadcastRow = true;
          }
        }
        if (!vendorId && !broadcastRow) {
          // Own-activity rows: coupon / review / ad campaign. A
          // platform-wide coupon (vendorId null), a courier review
          // (vendorId null) or a vendor-less ad is NOT any activity's
          // own row — a team grant never reaches it, and the caller
          // cannot re-scope it with ?vendorId= either.
          for (const e of [Coupon, Review, AdCampaign]) {
            const row = await find(e, { vendorId: true });
            if (row) {
              if (!row.vendorId) return false;
              vendorId = row.vendorId;
              break;
            }
          }
        }
        if (!vendorId && !broadcastRow) {
          const vendor = await find(Vendor, { id: true });
          if (vendor) vendorId = vendor.id ?? id;
        }
      } catch (e) {
        // Scope-resolution DB failure: deny the team path (the
        // guard then 403s) instead of falling back to a
        // caller-supplied vendorId.
        if (e instanceof ForbiddenException) return false;
        throw e;
      }
      // An :id that resolves to no vendor-owned row never falls
      // back to a caller-supplied vendorId (broadcast SR excepted).
      if (!vendorId && !broadcastRow) return false;
    }
    // A non-UUID :id ('mine', 'stale', a literal platform segment
    // captured as :id) likewise never falls back to a
    // caller-supplied vendorId — fallback exists only for routes
    // designed for it: no :id at all, where a :vendorId route
    // param names the target, or a GET list/read route naming it
    // in ?vendorId= (deliveries/available-couriers,
    // payments/vendor), or the broadcast-quote exception above.
    if (id && !UUID_RE.test(id)) return false;
    if (vendorIdParam && !UUID_RE.test(vendorIdParam)) return false;
    if (!vendorId && ownActivity) {
      // No resolved row: an own-activity code may target ONLY a
      // :vendorId route param, or the vendor a coupon-create body
      // names (POST /coupons {vendorId} — a platform coupon with no
      // vendorId stays owner/platform-staff only). A ?vendorId=
      // query never establishes the target: appending it to the ads
      // report / packages / banners / coupon-admin list must not
      // turn a platform surface into "his activity".
      if (vendorIdParam && UUID_RE.test(vendorIdParam))
        vendorId = vendorIdParam;
      else if (
        required.includes('coupons.manage') &&
        String(req?.method ?? '').toUpperCase() === 'POST' &&
        /(^|\/)coupons$/.test(
          String(req?.path ?? req?.url ?? '')
            .split('?')[0]
            .replace(/\/+$/, ''),
        ) &&
        typeof req?.body?.vendorId === 'string' &&
        UUID_RE.test(req.body.vendorId)
      ) {
        vendorId = req.body.vendorId;
      }
    }
    if (!vendorId && !ownActivity) {
      const method = String(req?.method ?? 'GET').toUpperCase();
      vendorId =
        vendorIdParam && UUID_RE.test(vendorIdParam)
          ? vendorIdParam
          : broadcastRow || method === 'GET'
            ? vendorIdQuery
            : null;
    }
    if (!vendorId) {
      // فريق ٤ جولة ١: GET /deliveries/vendor بلا أي معرّف نشاط —
      // الخدمة نفسها تنطّق الصفوف بأنشطة الموظف (readableVendorIds
      // تشمل صفوف الفريق بـ deliveries.assign)، فالحارس يكفيه وجود
      // صف فريق نشط يحمل الصلاحية. مقصور على deliveries.assign
      // وحدها حتى لا ينفتح أي مسار آخر بلا نطاق.
      if (required.length === 1 && required[0] === 'deliveries.assign') {
        const rows = await this.ds.getRepository(VendorTeamMember).find({
          where: { userId },
        });
        for (const r of rows) {
          if (
            teamMembershipActive(r) &&
            !teamRowDenies(r, 'deliveries.assign') &&
            !teamRowDenies(r, null) &&
            (await teamOptionEnabled(
              this.ds,
              r.vendorId,
              userId,
              'deliveries.assign',
              teamRowGrants(r, 'deliveries.assign'),
            ))
          )
            return true;
        }
        return false;
      }
      return false;
    }
    const row = await this.ds.getRepository(VendorTeamMember).findOne({
      where: { userId, vendorId },
    });
    if (!row) return false;
    // فكرة 1 (تحقق مالي 2026-12-10): موظف payments.view عند النشاط
    // يقرأ دفتر اشتراك/عمولة نشاطه (تبويب المدفوعات يعرض العمولة
    // منه) — subscriptions.view في صف الفريق أو payments.view
    // تكفي للحارس، والخدمة تعيد فحص العضوية والصلاحية بنفسها.
    if (!row || !teamMembershipActive(row)) return false;
    for (const p of required) {
      if (teamRowDenies(row, p) || teamRowDenies(row, null)) return false;
      const rowGrants =
        teamRowGrants(row, p) ||
        (p === 'subscriptions.view' && teamRowGrants(row, 'payments.view'));
      // An IMPLIED grant (manage -> view, not stored on the row)
      // must not ride the implied code's toggle state: disabling
      // manage kills the implied read even with no view toggle.
      const storedPerms = Array.isArray(row.permissions)
        ? row.permissions
        : [];
      const explicit =
        storedPerms.includes(p) ||
        (p === 'subscriptions.view' && storedPerms.includes('payments.view'));
      if (
        explicit &&
        (await teamOptionEnabled(this.ds, vendorId, userId, p, rowGrants))
      )
        continue;
      if (
        !explicit &&
        rowGrants &&
        !Object.values(PERMISSION_IMPLIES).some((i) => i.includes(p)) &&
        (await teamOptionEnabled(this.ds, vendorId, userId, p, rowGrants))
      )
        continue;
      // Implied code (manage -> view): the toggle state of the HELD
      // code decides, so disabling manage kills the implied read.
      const impliedBy = Object.entries(PERMISSION_IMPLIES)
        .filter(([, implied]) => implied.includes(p))
        .map(([held]) => held);
      let impliedOk = false;
      for (const held of impliedBy) {
        if (
          !teamRowDenies(row, held) &&
          (await teamOptionEnabled(
            this.ds,
            vendorId,
            userId,
            held,
            teamRowGrants(row, held),
          ))
        ) {
          impliedOk = true;
          break;
        }
      }
      if (!impliedOk) return false;
    }
    return true;
  }
}
