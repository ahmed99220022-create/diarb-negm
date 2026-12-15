/**
 * نوافذ صلاحيات موظف النشاط المؤقتة (أحمد 2026-12-15): صاحب النشاط
 * وحده يفعّل/يعطّل صلاحية موظفه — أو عضويته كلها — لمدة محددة،
 * فوق الوضع الدائم (status + permissions) من غير ما يمسحه.
 *
 * النافذة: { id, code, effect, startsAt, endsAt }
 * - code = كود صلاحية جانب تاجر، أو null = العضوية كلها.
 * - effect 'allow': تفعيل مؤقت (صلاحية مش دائمة، أو عضوية معطّلة).
 * - effect 'deny': تعطيل مؤقت (صلاحية دائمة، أو العضوية كلها).
 * - startsAt اختياري (غيابه = من دلوقتي)، endsAt إجباري ومستقبلي.
 *
 * الحسم عند القراءة (لا مهمة مجدولة ولا كرون): كل فحص صلاحية فريق
 * يمر من هنا، فانتهاء النافذة يرجّع الوضع الدائم تلقائيًا في أول
 * طلب بعدها. التعطيل يكسب التفعيل لو الاتنين شغالين على نفس الكود
 * (الأأمن ماليًا)، وتعطيل العضوية كلها يكسب أي تفعيل.
 * النافذة ما تمنحش أبدًا كودًا مش قابل للمنح أصلًا — التحقق عند
 * الكتابة بقائمة rbac القابلة للمنح، وعند القراءة الأكواد الغريبة
 * في صف قديم/معدّل يدويًا تُهمل (لا تتحول لصلاحية).
 */
export interface TeamPermissionWindow {
  id: string;
  code: string | null;
  effect: 'allow' | 'deny';
  startsAt: string | null;
  endsAt: string;
}

export interface TeamRowLike {
  status?: string | null;
  permissions?: string[] | null;
  permissionWindows?: TeamPermissionWindow[] | null;
}

const MAX_WINDOWS = 50;
const MAX_WINDOW_MS = 366 * 24 * 60 * 60 * 1000; // سنة كحد أقصى للنافذة الواحدة

function parseTime(v: unknown): number | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** هل النافذة شغالة لحظة `now`؟ [startsAt, endsAt) — النهاية نفسها بره. */
export function teamWindowActive(w: TeamPermissionWindow, now: Date = new Date()): boolean {
  const end = parseTime(w?.endsAt);
  if (end === null) return false;
  const t = now.getTime();
  if (t >= end) return false;
  const start = w.startsAt ? parseTime(w.startsAt) : null;
  if (w.startsAt && start === null) return false;
  return start === null || t >= start;
}

function activeWindows(row: TeamRowLike | null | undefined, now: Date): TeamPermissionWindow[] {
  const list = Array.isArray(row?.permissionWindows) ? row.permissionWindows : [];
  return list.filter((w) => w && (w.effect === 'allow' || w.effect === 'deny')
    && (w.code === null || typeof w.code === 'string') && teamWindowActive(w, now));
}

/** حالة العضوية الفعلية دلوقتي: تعطيل الكل يكسب، ثم تفعيل الكل
 *  يوقظ عضوية معطّلة، وإلا الحالة الدائمة كما هي. */
export function teamEffectiveStatus(
  row: TeamRowLike | null | undefined, now: Date = new Date(),
): 'active' | 'inactive' {
  if (!row) return 'inactive';
  const whole = activeWindows(row, now).filter((w) => !w.code);
  if (whole.some((w) => w.effect === 'deny')) return 'inactive';
  if (whole.some((w) => w.effect === 'allow')) return 'active';
  return row.status === 'active' ? 'active' : 'inactive';
}

/** الصلاحيات الفعلية دلوقتي. عضوية غير فعّالة فعليًا = لا شيء.
 *  `grantable` (قائمة rbac) لو اتبعتت تصفّي أي كود غريب من الصف
 *  والنوافذ معًا — صف معدّل يدويًا بـ admin.* ما يشتغلش. */
export function effectiveTeamPermissions(
  row: TeamRowLike | null | undefined,
  now: Date = new Date(),
  grantable?: ReadonlySet<string>,
): string[] {
  if (!row || teamEffectiveStatus(row, now) !== 'active') return [];
  const ok = (c: string) => !grantable || grantable.has(c);
  const out = new Set<string>(
    (Array.isArray(row.permissions) ? row.permissions : []).filter((c) => typeof c === 'string' && ok(c)),
  );
  const wins = activeWindows(row, now).filter((w) => w.code && ok(w.code));
  for (const w of wins) if (w.effect === 'allow') out.add(w.code as string);
  for (const w of wins) if (w.effect === 'deny') out.delete(w.code as string);
  return [...out];
}

export function teamRowHasPerm(
  row: TeamRowLike | null | undefined, perm: string, now: Date = new Date(),
  grantable?: ReadonlySet<string>,
): boolean {
  return effectiveTeamPermissions(row, now, grantable).includes(perm);
}

/** تحقق وكتابة النوافذ (صاحب النشاط بس — البوابة في الخدمة).
 *  يرمي Error برسالة عربية؛ الخدمة تلفّها 400. النوافذ المنتهية
 *  تُسقط عند الكتابة فلا تتراكم، والمعرّفات تُولّد لو غابت. */
export function validateTeamPermissionWindows(
  input: unknown,
  grantable: ReadonlySet<string>,
  now: Date = new Date(),
  makeId: () => string = () => Math.random().toString(36).slice(2) + Date.now().toString(36),
): TeamPermissionWindow[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('المدد المؤقتة لازم تكون قائمة');
  if (input.length > MAX_WINDOWS) throw new Error(`المدد المؤقتة كتير — الحد ${MAX_WINDOWS} مدة للعضو الواحد`);
  const out: TeamPermissionWindow[] = [];
  const seenIds = new Set<string>();
  for (const raw of input) {
    const w = (raw ?? {}) as Record<string, unknown>;
    const effect = w.effect;
    if (effect !== 'allow' && effect !== 'deny') {
      throw new Error('المدة المؤقتة لازم تكون تفعيل أو تعطيل');
    }
    const code = w.code === null || w.code === undefined || w.code === '' ? null : String(w.code);
    if (code !== null && !grantable.has(code)) {
      throw new Error(`الصلاحية «${code}» مش من صلاحيات جانب التاجر القابلة للمنح للموظفين`);
    }
    const endsAtMs = parseTime(w.endsAt);
    if (endsAtMs === null) throw new Error('المدة المؤقتة لازم لها وقت انتهاء صحيح');
    const startsAtMs = w.startsAt === null || w.startsAt === undefined || w.startsAt === ''
      ? null : parseTime(w.startsAt);
    if (w.startsAt && startsAtMs === null) throw new Error('وقت بدء المدة المؤقتة مش صحيح');
    if (startsAtMs !== null && endsAtMs <= startsAtMs) {
      throw new Error('انتهاء المدة المؤقتة لازم يكون بعد بدايتها');
    }
    if (endsAtMs - (startsAtMs ?? now.getTime()) > MAX_WINDOW_MS) {
      throw new Error('المدة المؤقتة أطول من سنة — اختصرها أو جدّدها بعدين');
    }
    if (endsAtMs <= now.getTime()) continue; // منتهية أصلًا: تُسقط بهدوء
    let id = typeof w.id === 'string' && w.id.trim() ? w.id.trim().slice(0, 64) : makeId();
    if (seenIds.has(id)) id = makeId();
    seenIds.add(id);
    out.push({
      id, code, effect,
      startsAt: startsAtMs === null ? null : new Date(startsAtMs).toISOString(),
      endsAt: new Date(endsAtMs).toISOString(),
    });
  }
  return out;
}
