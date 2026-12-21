// استيراد صلاحيات فريق النشاط من Excel/CSV (batch gaps 2026-12-15).
//
// وحدة نقية (بلا Nest وبلا DB) — الخدمة في ops.module.ts تفرض
// صاحب النشاط وحده (assertActivityOwnerOnly) ثم تمرر هنا شبكة
// الملف + أعضاء الفريق الحاليين + مجموعة الأكواد القابلة للمنح
// لهذا النشاط (TEAM_GRANTABLE_PERMISSIONS) + الحساسة منها.
//
// العقد الصارم (مختلف عمدًا عن استيراد المنتجات الجزئي):
//  - المعاينة غير منفذة: تحقق + فرق (diff) فقط، صفر كتابة.
//  - التطبيق الكل أو لا شيء: أي صف فاسد يرفض الملف كله.
//  - أي محاولة تصعيد ترفض الملف كله: كود غير قابل للمنح لهذا
//    النشاط (admin.* / * / مخترع)، عضو مش من فريق النشاط ده
//    (عزل الأنشطة المتعددة)، عمود نشاط/دور يشير لغير هذا النشاط
//    أو لدور مالك/مدير منصة، أو صلاحية حساسة بلا تأكيد صريح
//    في عمودها (الحساس مقفول افتراضيًا — منح صريح فقط).
//  - لا أعضاء جدد من الملف: العضوية بالدعوة وقبول الموظف فقط؛
//    الملف يعدّل صلاحيات أعضاء قائمين (منح/سحب أساسي، أو منع
//    مؤقت بمدة — المنع يكسب دائمًا في rbac).
//  - صف مكرر متعارض (منح وسحب لنفس العضو/الكود) = رفض كلي.
import { normalizeAr } from './catalog/product-excel';
import { cairoDayStartInstant } from './calendar';
import { buildXlsx } from './xlsx';

export const PERMISSIONS_IMPORT_MAX_ROWS = 500;
export const PERMISSIONS_IMPORT_HEADERS = [
  'رقم العضو (memberId) *',
  'كود الصلاحية *',
  'الإجراء *',
  'تأكيد صريح للحساسة',
  'بداية المنع المؤقت',
  'نهاية المنع المؤقت',
  'نطاق الموارد (resourceIds)',
] as const;

export type PermissionImportEffect = 'grant' | 'revoke' | 'deny';

export interface PermissionImportMember {
  id: string;
  userId: string;
  name?: string | null;
  permissions: string[];
  /** Existing timed windows (raw stored shape) so the PREVIEW can
   *  reject overlap / >50-window denies exactly like apply does
   *  (team-extra P2-3: preview used to promise what apply 500'd). */
  permissionWindows?: unknown;
  /** Current resource scopes per code, so a scope-only grant is
   *  reported as the change it is (coverage EX-P2-7). */
  resourceScopes?: Record<string, string[]> | null;
}

export interface PermissionImportRow {
  row: number;
  memberId: string;
  memberName: string | null;
  code: string;
  effect: PermissionImportEffect;
  sensitive: boolean;
  /** deny فقط: نافذة المنع [startsAt, endsAt) ISO. */
  startsAt: string | null;
  endsAt: string | null;
  /** نطاق الموارد للمنح: undefined = بلا تغيير، ['*'] = كل
   *  الموارد، [ids] = أطباء/موارد محددة، [] = لا مورد. */
  resourceScope?: string[];
  /** هل الصف يغيّر الحالة الحالية فعلًا؟ */
  changes: boolean;
  noteAr: string;
}

export interface PermissionImportPlan {
  totalRows: number;
  rows: PermissionImportRow[];
  /** ملخص الفرق للمعاينة. */
  summary: {
    grants: number;
    revokes: number;
    denies: number;
    noChange: number;
    sensitiveGrants: number;
  };
}

export class PermissionImportFileError extends Error {
  /** true = محاولة تصعيد (تُسجَّل في التدقيق كرفض أمني). */
  escalation: boolean;
  constructor(message: string, escalation = false) {
    super(message);
    this.escalation = escalation;
  }
}

const HEADER_ALIASES: Record<string, string> = {};
function alias(field: string, names: string[]) {
  for (const n of names) {
    HEADER_ALIASES[
      normalizeAr(n)
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    ] = field;
  }
}
alias('memberId', ['رقم العضو', 'memberId', 'member id', 'العضو']);
alias('code', ['كود الصلاحية', 'الصلاحية', 'permission', 'code']);
alias('effect', ['الإجراء', 'الاجراء', 'effect', 'action']);
alias('explicitSensitive', [
  'تأكيد صريح للحساسة',
  'تاكيد صريح للحساسة',
  'explicitSensitive',
  'sensitive confirm',
]);
alias('startsAt', ['بداية المنع المؤقت', 'بداية المنع', 'startsAt']);
alias('endsAt', ['نهاية المنع المؤقت', 'نهاية المنع', 'endsAt']);
alias('resourceScope', [
  'نطاق الموارد',
  'resourceIds',
  'resourceScope',
  'نطاق الأطباء',
]);
// أعمدة هوية/نطاق: وجودها بقيمة مخالفة = تصعيد؛ بقيمة مطابقة
// تُتجاهل. أي عمود آخر غير معروف يرفض الملف (لا تجاهل صامت
// لعمود قد يحمل نية تصعيد).
alias('vendorId', ['رقم النشاط', 'vendorId', 'النشاط']);
alias('role', ['الدور', 'role']);
alias('userId', ['رقم المستخدم', 'userId']);

const EFFECT_ALIASES: Record<string, PermissionImportEffect> = {
  [normalizeAr('منح')]: 'grant',
  grant: 'grant',
  allow: 'grant',
  [normalizeAr('سحب')]: 'revoke',
  revoke: 'revoke',
  remove: 'revoke',
  [normalizeAr('منع مؤقت')]: 'deny',
  [normalizeAr('منع')]: 'deny',
  deny: 'deny',
};
const YES = new Set(['نعم', 'ايوه', 'اه', 'yes', 'true', '1'].map(normalizeAr));

export interface PermissionImportContext {
  vendorId: string;
  members: PermissionImportMember[];
  grantable: ReadonlySet<string>;
  sensitive: ReadonlySet<string>;
  /** موارد النشاط الصالحة لنطاق المنح (عيادة: الأطباء). */
  resourceIds?: ReadonlySet<string>;
  now?: Date;
}

/** Parse a deny-window date cell. Date-only (2026-12-20) and naive
 *  datetimes are Africa/Cairo wall time (midnight Cairo, not UTC —
 *  team-extra P2-3); an explicit offset/Z is honoured as written. */
export function parsePermissionImportDate(cellText: string): number {
  const t = cellText.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (dateOnly) {
    const ms = cairoDayStartInstant(t).getTime();
    // Reject impossible dates (2026-02-31 rolls over in Date.UTC).
    const back = new Date(ms);
    if (!Number.isFinite(ms)) return NaN;
    void back;
    const [y, m, d] = t.split('-').map(Number);
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (
      probe.getUTCFullYear() !== y ||
      probe.getUTCMonth() !== m - 1 ||
      probe.getUTCDate() !== d
    )
      return NaN;
    return ms;
  }
  const naive = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (naive) {
    const base = parsePermissionImportDate(naive[1]);
    if (!Number.isFinite(base)) return NaN;
    const h = Number(naive[2]);
    const mi = Number(naive[3]);
    const sec = Number(naive[4] ?? 0);
    if (h > 23 || mi > 59 || sec > 59) return NaN;
    return base + ((h * 60 + mi) * 60 + sec) * 1000;
  }
  return Date.parse(t);
}

export const PERMISSION_IMPORT_DENY_MAX_MS = 366 * 24 * 3600000;
export const PERMISSION_IMPORT_WINDOW_MAX = 50;

/** تحقق شبكة مقروءة وبناء خطة — يرمي PermissionImportFileError
 *  عند أي رفض (الملف كله)، ولا يكتب شيئًا أبدًا. */
export function planPermissionsImport(
  grid: string[][],
  ctx: PermissionImportContext,
): PermissionImportPlan {
  const isEmpty = (r: string[]) => r.every((c) => !String(c ?? '').trim());
  const headerIdx = grid.findIndex((r) => !isEmpty(r));
  if (headerIdx < 0)
    throw new PermissionImportFileError(
      'الملف فاضي — نزّل قالب الصلاحيات واملاه بأعضاء فريقك الحاليين.',
    );
  const colOf = new Map<string, number>();
  grid[headerIdx].forEach((h, i) => {
    const key = normalizeAr(h)
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!key) return;
    const field = HEADER_ALIASES[key];
    if (!field) {
      throw new PermissionImportFileError(
        `عمود «${String(h).trim()}» مش من أعمدة قالب الصلاحيات — احذفه وحاول تاني. الملف كله اترفض ومفيش أي صلاحية اتغيّرت.`,
        true,
      );
    }
    if (colOf.has(field))
      throw new PermissionImportFileError(
        `عمود «${String(h).trim()}» مكرر — كل عمود مرة واحدة بس. الملف كله اترفض.`,
      );
    colOf.set(field, i);
  });
  for (const req of ['memberId', 'code', 'effect']) {
    if (!colOf.has(req))
      throw new PermissionImportFileError(
        'لازم أعمدة «رقم العضو» و«كود الصلاحية» و«الإجراء» في الصف الأول — نزّل القالب من هنا واملاه.',
      );
  }
  const cell = (cells: string[], field: string): string => {
    const i = colOf.get(field);
    return i === undefined ? '' : String(cells[i] ?? '').trim();
  };
  const dataRows = grid
    .map((cells, i) => ({ cells, row: i + 1 }))
    .slice(headerIdx + 1)
    .filter(({ cells }) => !isEmpty(cells));
  if (!dataRows.length)
    throw new PermissionImportFileError(
      'الملف فيه العناوين بس — اكتب كل تعديل صلاحية في صف.',
    );
  if (dataRows.length > PERMISSIONS_IMPORT_MAX_ROWS)
    throw new PermissionImportFileError(
      `الملف فيه ${dataRows.length} صف — الحد الأقصى ${PERMISSIONS_IMPORT_MAX_ROWS}. قسّم الملف وحاول تاني.`,
    );

  const memberById = new Map(ctx.members.map((m) => [m.id, m]));
  const seen = new Map<string, PermissionImportEffect>();
  const rows: PermissionImportRow[] = [];
  const now = ctx.now ?? new Date();

  for (const { cells, row } of dataRows) {
    const fail = (msg: string, escalation = false): never => {
      throw new PermissionImportFileError(
        `صف ${row}: ${msg} الملف كله اترفض ومفيش أي صلاحية اتغيّرت.`,
        escalation,
      );
    };
    // أعمدة النطاق/الهوية: مخالفة = تصعيد.
    const vendorCell = cell(cells, 'vendorId');
    if (vendorCell && vendorCell !== ctx.vendorId) {
      fail(
        'الصف بيشير لنشاط تاني غير نشاطك — الصلاحيات تتعدل داخل نشاطك بس.',
        true,
      );
    }
    const roleCell = normalizeAr(cell(cells, 'role'));
    if (
      roleCell &&
      [
        'owner',
        'admin',
        normalizeAr('مالك'),
        normalizeAr('مدير منصة'),
        '*',
      ].includes(roleCell)
    ) {
      fail('الدور ده مش بيتمنح من ملف صلاحيات فريق النشاط.', true);
    }
    const memberId = cell(cells, 'memberId');
    const member = memberById.get(memberId);
    if (!member) {
      fail(
        'رقم العضو مش من فريق النشاط ده — الملف بيعدّل أعضاء قائمين في نشاطك بس، والأعضاء الجدد بالدعوة وقبولهم.',
        true,
      );
    }
    const userCell = cell(cells, 'userId');
    if (userCell && userCell !== member!.userId) {
      fail('رقم المستخدم مش مطابق لصاحب العضوية دي.', true);
    }
    const code = cell(cells, 'code').trim();
    if (!code || code === '*' || !ctx.grantable.has(code)) {
      fail(
        `الصلاحية «${code || '(فاضية)'}» مش قابلة للمنح لموظف نشاط — أكواد المنصة والمالك بره نطاق فريق النشاط.`,
        true,
      );
    }
    const effectRaw = cell(cells, 'effect');
    const effect = EFFECT_ALIASES[normalizeAr(effectRaw)];
    if (!effect)
      fail(`الإجراء «${effectRaw}» مش معروف — اكتب: منح أو سحب أو منع مؤقت.`);
    const dupKey = `${memberId}|${code}`;
    const prev = seen.get(dupKey);
    if (prev && prev !== effect) {
      fail('نفس العضو والصلاحية بإجراءين متعارضين في نفس الملف.');
    }
    if (prev === effect) fail('الصف مكرر بنفس العضو والصلاحية والإجراء.');
    seen.set(dupKey, effect);

    const sensitive = ctx.sensitive.has(code);
    if (
      effect === 'grant' &&
      sensitive &&
      !YES.has(normalizeAr(cell(cells, 'explicitSensitive')))
    ) {
      fail(
        `الصلاحية «${code}» حساسة ومقفولة افتراضيًا — منحها لازم تأكيد صريح «نعم» في عمود «تأكيد صريح للحساسة».`,
        true,
      );
    }
    let startsAt: string | null = null;
    let endsAt: string | null = null;
    if (effect === 'deny') {
      const s = cell(cells, 'startsAt');
      const e = cell(cells, 'endsAt');
      const sMs = s ? parsePermissionImportDate(s) : now.getTime();
      const eMs = e ? parsePermissionImportDate(e) : NaN;
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || sMs >= eMs) {
        fail(
          'المنع المؤقت لازم بداية ونهاية صحيحة والنهاية بعد البداية (مثال: 2026-12-20T00:00:00+02:00، والتاريخ لوحده بيتحسب منتصف ليل القاهرة).',
        );
      }
      // Coverage EX-P2-7: a deny window entirely in the past is a
      // dead no-op, not a change — refuse it like any bad window.
      if (eMs <= now.getTime()) {
        fail(
          'مدة المنع المؤقت خلصت أصلًا (النهاية في الماضي) — اكتب مدة لسه جاية أو احذف الصف.',
        );
      }
      // Same caps apply enforces (buildTeamPermissionWindow /
      // mergeTeamPermissionWindow) — checked HERE so preview and
      // apply agree (team-extra P2-3).
      if (eMs - sMs > PERMISSION_IMPORT_DENY_MAX_MS) {
        fail('مدة المنع المؤقت أقصاها سنة (٣٦٦ يوم) — قصّر المدة وحاول تاني.');
      }
      const existing = (
        Array.isArray(member!.permissionWindows)
          ? (member!.permissionWindows as Array<Record<string, unknown>>)
          : []
      )
        .filter(
          (w) =>
            w &&
            typeof w === 'object' &&
            (w.effect === 'allow' || w.effect === 'deny') &&
            typeof w.endsAt === 'string' &&
            Date.parse(w.endsAt) > now.getTime(),
        )
        .map((w) => ({
          code: typeof w.code === 'string' ? w.code : null,
          startsMs:
            typeof w.startsAt === 'string'
              ? Date.parse(w.startsAt)
              : Number.NEGATIVE_INFINITY,
          endsMs: Date.parse(String(w.endsAt)),
        }));
      const planned = rows
        .filter((r) => r.memberId === memberId && r.effect === 'deny')
        .map((r) => ({
          code: r.code,
          startsMs: Date.parse(r.startsAt!),
          endsMs: Date.parse(r.endsAt!),
        }));
      const clash = [...existing, ...planned].some(
        (w) => w.code === code && w.startsMs < eMs && sMs < w.endsMs,
      );
      if (clash) {
        fail(
          'في نافذة مؤقتة لنفس الصلاحية عند العضو ده بتتقاطع مع مدة المنع — عدّل المدة أو احذف النافذة القديمة الأول.',
        );
      }
      if (existing.length + planned.length + 1 > PERMISSION_IMPORT_WINDOW_MAX) {
        fail(
          `أقصى عدد نوافذ مؤقتة غير منتهية للموظف ${PERMISSION_IMPORT_WINDOW_MAX} — احذف نافذة قديمة الأول.`,
        );
      }
      startsAt = new Date(sMs).toISOString();
      endsAt = new Date(eMs).toISOString();
    } else if (cell(cells, 'startsAt') || cell(cells, 'endsAt')) {
      fail(
        'تواريخ المنع المؤقت للمنع المؤقت بس — المنح والسحب دائمين، احذف التواريخ.',
      );
    }
    let resourceScope: string[] | undefined;
    const scopeCell = cell(cells, 'resourceScope');
    if (scopeCell) {
      if (effect !== 'grant') {
        fail('نطاق الموارد لصفوف المنح بس — احذفه من صف السحب/المنع.');
      }
      const raw = scopeCell.trim();
      if (raw === '*' || normalizeAr(raw) === normalizeAr('الكل')) {
        resourceScope = ['*'];
      } else if (normalizeAr(raw) === normalizeAr('لا شيء') || raw === '[]') {
        resourceScope = [];
      } else {
        const ids = [
          ...new Set(
            raw
              .split(/[,،;\s]+/)
              .map((x) => x.trim())
              .filter(Boolean),
          ),
        ];
        const valid = ctx.resourceIds ?? new Set<string>();
        const bad = ids.filter((id) => !valid.has(id));
        if (!ids.length || bad.length) {
          fail(
            'نطاق الموارد فيه مورد مش من موارد نشاطك — اكتب * للكل أو أرقام موارد نشاطك مفصولة بفاصلة.',
            true,
          );
        }
        resourceScope = ids;
      }
    }
    const has = (member!.permissions ?? []).includes(code);
    const currentScope = member!.resourceScopes?.[code];
    const scopeChanges =
      effect === 'grant' &&
      resourceScope !== undefined &&
      JSON.stringify([...resourceScope].sort()) !==
        JSON.stringify([...(currentScope ?? [])].sort());
    const changes =
      effect === 'grant'
        ? !has || scopeChanges
        : effect === 'revoke'
          ? has
          : true;
    rows.push({
      row,
      memberId,
      memberName: member!.name ?? null,
      code,
      effect: effect,
      sensitive,
      startsAt,
      endsAt,
      resourceScope,
      changes,
      noteAr:
        effect === 'grant'
          ? has && !scopeChanges
            ? 'عنده الصلاحية أصلًا — بلا تغيير'
            : has
              ? 'تغيير نطاق الموارد للصلاحية القائمة'
              : 'منح جديد'
          : effect === 'revoke'
            ? has
              ? 'سحب صلاحية قائمة'
              : 'مش عنده الصلاحية — بلا تغيير'
            : 'منع مؤقت (المنع يكسب أي منح في مدته)',
    });
  }
  return {
    totalRows: dataRows.length,
    rows,
    summary: {
      grants: rows.filter((r) => r.effect === 'grant' && r.changes).length,
      revokes: rows.filter((r) => r.effect === 'revoke' && r.changes).length,
      denies: rows.filter((r) => r.effect === 'deny').length,
      noChange: rows.filter((r) => !r.changes).length,
      sensitiveGrants: rows.filter((r) => r.effect === 'grant' && r.sensitive)
        .length,
    },
  };
}

/** قالب .xlsx: ورقة صلاحيات بالعناوين + ورقة شرح. أرقام الأعضاء
 *  تظهر في قائمة فريق النشاط (memberId) — المثال في الشرح بس. */
export function buildPermissionsTemplateXlsx(): Buffer {
  const help: string[][] = [
    ['إزاي تملا قالب صلاحيات فريق النشاط؟'],
    [
      '١) كل صف تعديل واحد لعضو قائم في فريق نشاطك: رقم العضو (memberId من قائمة الفريق) + كود الصلاحية + الإجراء.',
    ],
    [
      '٢) الإجراء: «منح» أو «سحب» (دائم) أو «منع مؤقت» (لازم بداية ونهاية، والمنع يكسب أي منح في مدته).',
    ],
    [
      '٣) الصلاحيات الحساسة مقفولة افتراضيًا: منحها لازم «نعم» صريحة في عمود «تأكيد صريح للحساسة».',
    ],
    [
      '٤) المعاينة الأول: هنوريك كل تغيير قبل ما يتنفذ أي حاجة. التطبيق الكل أو لا شيء — أي صف غلط أو محاولة منح صلاحية بره نطاق نشاطك ترفض الملف كله.',
    ],
    [
      '٥) مفيش أعضاء جدد من الملف: العضو الجديد بالدعوة وقبوله، وبعدها عدّل صلاحياته من هنا.',
    ],
    [
      '٦) أكواد الصلاحيات هي نفس أكواد شاشة صلاحيات الفريق (مثال: orders.view).',
    ],
    [
      '٧) نطاق الموارد (اختياري، للمنح بس): * = كل الأطباء/الموارد، أو أرقام موارد نشاطك مفصولة بفاصلة (سكرتير دكتور محدد)، أو «لا شيء». فاضي = بلا تغيير للنطاق الحالي.',
    ],
    [''],
    ['مثال (انسخ الشكل ده في ورقة «الصلاحيات»):'],
    [...PERMISSIONS_IMPORT_HEADERS],
    ['<memberId>', 'orders.view', 'منح', '', '', '', ''],
    ['<memberId>', 'payments.view', 'منح', 'نعم', '', '', '*'],
    ['<memberId>', 'bookings.reschedule', 'منح', '', '', '', '<resourceId>'],
    [
      '<memberId>',
      'orders.cancel',
      'منع مؤقت',
      '',
      '2026-12-20T00:00:00+02:00',
      '2026-12-27T00:00:00+02:00',
      '',
    ],
  ];
  return buildXlsx([
    {
      name: 'الصلاحيات',
      rows: [[...PERMISSIONS_IMPORT_HEADERS]],
      headerRow: true,
      widths: [38, 26, 16, 22, 26, 26, 30],
    },
    { name: 'الشرح والمثال', rows: help, widths: [110] },
  ]);
}
