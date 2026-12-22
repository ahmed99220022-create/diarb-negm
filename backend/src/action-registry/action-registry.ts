// Universal Action Registry — Phase 1 core (owner control centre,
// Hassan-approved architecture 2026-12-19 §3.1).
//
// Every executable owner/admin action is defined ONCE here, server-side.
// Risk is declared in this file only: a client can never send, lower or
// override it (the execute envelope rejects unknown fields). Risk floors
// are enforced at definition time by validateActionDef — a high-risk
// action without step-up + typed phrase + preview, or a destructive
// action that is not owner-only with protection + independent audit,
// cannot be registered at all, so it cannot exist in the panel, in a
// future assistant, or anywhere else.
//
// Phase 1 migrated five representative actions onto the unified
// executor (read / medium / high / destructive=backup.restore /
// provider=provider.activate); the 2026-12-22 admin/ops follow-up
// migrated the remaining expansion-center legacy routes
// (account/test/freeze) the same way. Their legacy HTTP routes are
// removed; the frontend calls POST /admin/actions/:id/preview|execute.
// All other admin routes are explicitly classified in
// admin-route-classification.ts until their migration phase.
import { createHash } from 'crypto';

export type ActionRisk = 'read' | 'low' | 'medium' | 'high' | 'destructive';
export type ActionActor = 'owner-only' | 'permission' | 'any-admin';
export type ActionConfirm =
  'none' | 'click' | 'typed-phrase' | 'typed-phrase+preview';
export type AssistantAccess =
  'never' | 'propose-only' | 'execute-with-approval' | 'execute';

export interface ActionInputSchema {
  type: 'object';
  required?: string[];
  additionalProperties: false;
  properties: Record<
    string,
    {
      type: 'string' | 'number' | 'boolean';
      maxLength?: number;
      pattern?: string;
      enum?: string[];
    }
  >;
}

export interface ActionDef {
  id: string;
  titleAr: string;
  titleEn: string;
  domain: 'money' | 'providers' | 'data' | 'people' | 'content' | 'system';
  risk: ActionRisk;
  actor: ActionActor;
  permission?: string;
  /** High/destructive only: explicit permission whose holder may
   *  PREPARE (preview) the action. It never authorises execution —
   *  execution is owner-only invariant (Hassan verdict 2026-12-20). */
  preparePermission?: string;
  stepUp: boolean;
  confirm: ActionConfirm;
  /** Accepted typed phrases (Arabic + English) when confirm needs one. */
  confirmPhrases?: string[];
  preview: boolean;
  reversible: 'yes' | 'compensating' | 'no';
  idempotent: boolean;
  inputSchema: ActionInputSchema;
  audit: {
    action: string;
    /** Keys redacted everywhere (audit + echoed result/preview). */
    redact: string[];
    /** Extra keys redacted only in audited input copies — the owner
     *  still sees them in the handler result (e.g. provider/link on
     *  the control-servers page), but they never land in audit rows. */
    redactInput?: string[];
  };
  assistant: AssistantAccess;
  handler: string;
  /** Destructive only: protection taken before execution. */
  protection?: 'safety-backup';
  /** Destructive only: audit trail independent of the mutated data. */
  independentAudit?: boolean;
}

const RISK_ORDER: ActionRisk[] = [
  'read',
  'low',
  'medium',
  'high',
  'destructive',
];
export function riskAtLeast(risk: ActionRisk, floor: ActionRisk): boolean {
  return RISK_ORDER.indexOf(risk) >= RISK_ORDER.indexOf(floor);
}

/** Definition-time contract. Throws with every violation listed so a
 *  broken definition fails boot/tests, never silently ships weaker. */
export function validateActionDef(def: ActionDef): void {
  const problems: string[] = [];
  if (!def || typeof def !== 'object') throw new Error('action def missing');
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(def.id ?? ''))
    problems.push(`id "${def.id}" must be dotted lowercase`);
  if (!def.titleAr?.trim() || !def.titleEn?.trim())
    problems.push(`${def.id}: titleAr and titleEn are required`);
  if (!RISK_ORDER.includes(def.risk))
    problems.push(`${def.id}: unknown risk "${def.risk}"`);
  if (!def.handler?.trim()) problems.push(`${def.id}: handler is required`);
  if (!def.audit?.action?.trim())
    problems.push(`${def.id}: audit.action is required`);
  if (!def.inputSchema || def.inputSchema.type !== 'object')
    problems.push(`${def.id}: inputSchema must be an object schema`);
  if (def.inputSchema && def.inputSchema.additionalProperties !== false)
    problems.push(`${def.id}: inputSchema must forbid additional properties`);
  // Actor is an allowlist, checked at runtime too: a future actor type
  // (assistant/system/vendor/…) added to the union — or smuggled past
  // the compiler with a cast — must fail registration until the
  // executor explicitly learns how to authorise it. It must never
  // fall through to some default branch.
  const ACTORS: ActionActor[] = ['owner-only', 'permission', 'any-admin'];
  if (!ACTORS.includes(def.actor))
    problems.push(`${def.id}: unknown actor "${def.actor}"`);
  if (def.actor === 'permission') {
    // A specific, grantable code only: '*' or a bare segment would
    // silently widen who may run the action.
    if (
      !def.permission ||
      !/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/.test(def.permission)
    )
      problems.push(
        `${def.id}: permission actor needs a specific dotted permission code`,
      );
  }
  // Adv5 P2-3: assistant:'execute' on an owner-only action would
  // invite impersonating the owner — propose-only at most.
  if (def.actor === 'owner-only' && def.assistant === 'execute')
    problems.push(`${def.id}: assistant may not execute owner-only actions`);
  if (def.actor !== 'permission' && def.permission)
    problems.push(
      `${def.id}: permission code only allowed for permission actor`,
    );
  // INVARIANT (Hassan verdict 2026-12-20): high AND destructive
  // execution is owner-only, full stop. A permission may only
  // authorise PREPARATION (preview) via preparePermission — never
  // execution, never via any-admin, never via a granted code.
  if (riskAtLeast(def.risk, 'high') && def.actor !== 'owner-only')
    problems.push(
      `${def.id}: ${def.risk} actions are owner-only; permission is preparation only`,
    );
  if (def.preparePermission !== undefined) {
    if (!riskAtLeast(def.risk, 'high'))
      problems.push(
        `${def.id}: preparePermission is only for high/destructive actions`,
      );
    if (!/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/.test(def.preparePermission))
      problems.push(
        `${def.id}: preparePermission needs a specific dotted permission code`,
      );
    if (!def.preview)
      problems.push(`${def.id}: preparePermission requires preview`);
  }

  // Risk floors — precautions can be raised, never lowered.
  if (def.risk === 'read') {
    if (def.confirm !== 'none')
      problems.push(`${def.id}: read actions take no confirmation`);
    if (def.preview) problems.push(`${def.id}: read actions take no preview`);
  }
  if (riskAtLeast(def.risk, 'low') && def.confirm === 'none')
    problems.push(`${def.id}: ${def.risk} actions need at least click confirm`);
  if (riskAtLeast(def.risk, 'high')) {
    // No future permission/any-admin actor may carry a high action:
    // high and destructive are owner-only by definition, so a granted
    // permission can never be minted into a high-risk capability.
    if (def.actor !== 'owner-only')
      problems.push(`${def.id}: ${def.risk} actions are owner-only`);
    if (!def.stepUp)
      problems.push(`${def.id}: ${def.risk} actions require step-up`);
    if (def.confirm !== 'typed-phrase+preview')
      problems.push(
        `${def.id}: ${def.risk} actions require typed-phrase+preview confirm`,
      );
    if (!def.preview)
      problems.push(`${def.id}: ${def.risk} actions require preview`);
    if (!def.confirmPhrases?.length)
      problems.push(`${def.id}: ${def.risk} actions require confirm phrases`);
    if (
      def.assistant === 'execute' ||
      def.assistant === 'execute-with-approval'
    )
      problems.push(
        `${def.id}: assistant may never execute ${def.risk} actions`,
      );
  }
  // Assistant floors for every risk, not only high: unattended
  // execution is read/low only; medium needs owner approval per run.
  if (def.assistant === 'execute' && riskAtLeast(def.risk, 'medium'))
    problems.push(
      `${def.id}: assistant execute is read/low only, not ${def.risk}`,
    );
  if (
    def.assistant === 'execute-with-approval' &&
    riskAtLeast(def.risk, 'high')
  )
    problems.push(`${def.id}: assistant may never execute ${def.risk} actions`);
  if (def.confirm.includes('typed-phrase') && !def.confirmPhrases?.length)
    problems.push(`${def.id}: typed-phrase confirm needs confirmPhrases`);
  if (def.preview && def.confirm !== 'typed-phrase+preview')
    problems.push(`${def.id}: preview requires typed-phrase+preview confirm`);
  if (def.risk === 'destructive') {
    if (def.actor !== 'owner-only')
      problems.push(`${def.id}: destructive actions are owner-only`);
    if (!def.protection)
      problems.push(`${def.id}: destructive actions require protection`);
    if (!def.independentAudit)
      problems.push(`${def.id}: destructive actions require independent audit`);
    if (def.assistant !== 'never')
      problems.push(`${def.id}: assistant access to destructive is never`);
    if (def.idempotent)
      problems.push(`${def.id}: destructive actions are not idempotent`);
  }
  if (problems.length)
    throw new Error(`invalid action definition: ${problems.join('; ')}`);
}

export class ActionRegistry {
  private defs = new Map<string, ActionDef>();
  constructor(defs: ActionDef[]) {
    for (const def of defs) {
      validateActionDef(def);
      if (this.defs.has(def.id))
        throw new Error(`duplicate action id "${def.id}"`);
      this.defs.set(def.id, Object.freeze({ ...def }));
    }
  }
  get(id: string): ActionDef | undefined {
    return this.defs.get(id);
  }
  list(): ActionDef[] {
    return [...this.defs.values()];
  }
}

/** Strict server-side input validation against the declared schema.
 *  Returns a clean copy holding only declared fields. */
export function validateActionInput(
  def: ActionDef,
  input: unknown,
): Record<string, unknown> {
  const bad = (msg: string) => new Error(`مدخلات الفعل مش مظبوطة: ${msg}`);
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw bad('لازم تكون كائن');
  const src = input as Record<string, unknown>;
  const schema = def.inputSchema;
  for (const key of Object.keys(src)) {
    if (!(key in schema.properties)) throw bad(`خانة غير معروفة «${key}»`);
  }
  const out: Record<string, unknown> = {};
  for (const req of schema.required ?? []) {
    if (src[req] === undefined || src[req] === null || src[req] === '')
      throw bad(`خانة «${req}» مطلوبة`);
  }
  for (const [key, rule] of Object.entries(schema.properties)) {
    const v = src[key];
    if (v === undefined || v === null) continue;
    if (rule.type === 'string') {
      if (typeof v !== 'string') throw bad(`خانة «${key}» لازم تكون نص`);
      if (rule.maxLength && v.length > rule.maxLength)
        throw bad(`خانة «${key}» أطول من المسموح`);
      if (rule.pattern && !new RegExp(rule.pattern).test(v))
        throw bad(`خانة «${key}» شكلها مش مظبوط`);
      if (rule.enum && !rule.enum.includes(v))
        throw bad(`خانة «${key}» قيمة غير مسموحة`);
    } else if (rule.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v))
        throw bad(`خانة «${key}» لازم تكون رقم`);
    } else if (rule.type === 'boolean') {
      if (typeof v !== 'boolean') throw bad(`خانة «${key}» لازم تكون نعم/لا`);
    }
    out[key] = v;
  }
  return out;
}

const SECRET_KEY_RE =
  /secret|password|passwd|token|credential|api[-_]?key|private[-_]?key|authorization|otp|pin|cvv|cookie|session|iban|bearer|auth/i;
export function scrubSecretText(text: string): string {
  return text
    .replace(
      /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+(@)/gi,
      '$1[redacted]$2',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      '[redacted]',
    );
}

/** Deep redaction for audit details and any echoed input. Secret values
 *  are replaced, never truncated-and-kept. */
export function redactForAudit(
  value: unknown,
  extraKeys: string[] = [],
): unknown {
  const extra = new Set(extraKeys.map((k) => k.toLowerCase()));
  // Adv5 P2-2: depth/item/string caps + cycle guard — a crafted
  // nested/cyclic input must not blow the stack or the audit row.
  const seen = new WeakSet<object>();
  const walk = (v: unknown, key?: string, depth = 0): unknown => {
    if (
      key &&
      typeof v !== 'boolean' &&
      (key.toLowerCase() === 'key' ||
        SECRET_KEY_RE.test(key) ||
        extra.has(key.toLowerCase()))
    )
      // Adv 2026-12-22: a boolean under a secret-shaped key is a
      // presence flag (secretPresent/secretReadable), not a secret —
      // redacting it corrupted the owner status contract through
      // the executor while legacy routes returned the boolean.
      return '[redacted]';
    if (typeof v === 'string') {
      const clean = scrubSecretText(v);
      return clean.length > 8192 ? clean.slice(0, 8192) + '…' : clean;
    }
    if (Array.isArray(v)) {
      if (depth >= 10) return '[truncated]';
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      const out = v.slice(0, 100).map((x) => walk(x, undefined, depth + 1));
      if (v.length > 100) out.push(`[+${v.length - 100} more]`);
      seen.delete(v);
      return out;
    }
    if (v && typeof v === 'object') {
      if (depth >= 10) return '[truncated]';
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      const out: Record<string, unknown> = {};
      const entries = Object.entries(v as Record<string, unknown>);
      for (const [k, x] of entries.slice(0, 100))
        out[k] = walk(x, k, depth + 1);
      if (entries.length > 100) out['[truncatedKeys]'] = entries.length - 100;
      seen.delete(v);
      return out;
    }
    return v;
  };
  return walk(value);
}

function canonical(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null';
  if (depth >= 20) return '"[truncated]"';
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  let out: string;
  if (Array.isArray(value)) {
    out = `[${value
      .slice(0, 1000)
      .map((v) => canonical(v, depth + 1, seen))
      .join(',')}]`;
  } else {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    out = `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v, depth + 1, seen)}`)
      .join(',')}}`;
  }
  seen.delete(value);
  return out;
}

/** Preview fingerprint binding action + exact input + the handler's
 *  preview state. Execute recomputes it from live state; any drift
 *  (draft edited, version bumped, different backup) rejects as stale. */
export function previewHash(
  actionId: string,
  input: Record<string, unknown>,
  state: unknown,
): string {
  return createHash('sha256')
    .update(canonical({ actionId, input, state }))
    .digest('hex');
}

const SERVICE_ID = {
  type: 'string' as const,
  maxLength: 64,
  pattern: '^[a-z][a-z0-9_]*$',
};

/** The migrated actions (Phase 1 + 2026-12-22 account/test/freeze). Risk/actor/precautions mirror the
 *  pre-registry behaviour, strengthened where the risk floor demands it
 *  (provider.activate / provider.rollback now need phrase + preview). */
export const ACTION_DEFS: ActionDef[] = [
  {
    id: 'provider.status',
    titleAr: 'حالة سيرفرات التحكم',
    titleEn: 'Control servers status',
    domain: 'providers',
    risk: 'read',
    actor: 'owner-only',
    stepUp: false,
    confirm: 'none',
    preview: false,
    reversible: 'yes',
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    audit: { action: 'action.provider.status', redact: [] },
    assistant: 'propose-only',
    handler: 'expansion-center.getStatus',
  },
  {
    id: 'provider.draft.save',
    titleAr: 'حفظ بديل خدمة',
    titleEn: 'Save provider alternative draft',
    domain: 'providers',
    risk: 'medium',
    actor: 'owner-only',
    stepUp: true,
    confirm: 'click',
    preview: false,
    reversible: 'yes',
    idempotent: false,
    inputSchema: {
      type: 'object',
      required: ['serviceId'],
      additionalProperties: false,
      properties: {
        serviceId: SERVICE_ID,
        provider: { type: 'string', maxLength: 160 },
        link: { type: 'string', maxLength: 2048 },
        accountId: { type: 'string', maxLength: 512 },
        accountEmail: { type: 'string', maxLength: 254 },
        accountMobile: { type: 'string', maxLength: 32 },
        secret: { type: 'string', maxLength: 4096 },
      },
    },
    audit: {
      action: 'action.provider.draft.save',
      redact: ['secret'],
      // Account identity / link values stay out of audit rows even
      // though the owner sees them on the control-servers page.
      redactInput: [
        'provider',
        'link',
        'accountId',
        'accountEmail',
        'accountMobile',
      ],
    },
    // Drafts carry secrets; the future assistant never touches them.
    assistant: 'never',
    handler: 'expansion-center.saveDraft',
  },
  {
    // Adv 2026-12-22 follow-up: migrated from the legacy
    // POST /admin/expansion-center/account route (removed). Same
    // owner-only + step-up service assertion underneath, now with
    // the registry audit/idempotency/confirm contract on top.
    id: 'provider.account.save',
    titleAr: 'حفظ بيانات حساب خدمة',
    titleEn: 'Save provider account details',
    domain: 'providers',
    risk: 'medium',
    actor: 'owner-only',
    stepUp: true,
    confirm: 'click',
    preview: false,
    reversible: 'yes',
    idempotent: false,
    inputSchema: {
      type: 'object',
      required: ['serviceId'],
      additionalProperties: false,
      properties: {
        serviceId: SERVICE_ID,
        accountEmail: { type: 'string', maxLength: 254 },
        accountMobile: { type: 'string', maxLength: 32 },
        clearAccount: { type: 'boolean' },
      },
    },
    audit: {
      action: 'action.provider.account.save',
      redact: [],
      // Account identity stays out of audit rows (owner page only).
      redactInput: ['accountEmail', 'accountMobile'],
    },
    assistant: 'never',
    handler: 'expansion-center.saveAccount',
  },
  {
    id: 'provider.test',
    titleAr: 'اختبار بديل خدمة',
    titleEn: 'Test provider alternative',
    domain: 'providers',
    risk: 'medium',
    actor: 'owner-only',
    stepUp: true,
    confirm: 'click',
    preview: false,
    reversible: 'yes',
    idempotent: false,
    inputSchema: {
      type: 'object',
      required: ['serviceId'],
      additionalProperties: false,
      properties: { serviceId: SERVICE_ID },
    },
    audit: { action: 'action.provider.test', redact: [] },
    // Probes the saved draft link; the assistant never triggers it.
    assistant: 'never',
    handler: 'expansion-center.test',
  },
  {
    id: 'provider.freeze',
    titleAr: 'تجميد أو فك تجميد خدمة',
    titleEn: 'Freeze or unfreeze provider service',
    domain: 'providers',
    risk: 'medium',
    actor: 'owner-only',
    stepUp: true,
    confirm: 'click',
    preview: false,
    reversible: 'yes',
    idempotent: false,
    inputSchema: {
      type: 'object',
      // frozen is REQUIRED: an empty/partial input can never
      // silently freeze a service by default.
      required: ['serviceId', 'frozen'],
      additionalProperties: false,
      properties: {
        serviceId: SERVICE_ID,
        frozen: { type: 'boolean' },
      },
    },
    audit: { action: 'action.provider.freeze', redact: [] },
    assistant: 'propose-only',
    handler: 'expansion-center.freeze',
  },
  {
    id: 'provider.rollback',
    titleAr: 'رجوع خدمة للسابق',
    titleEn: 'Roll provider back to previous',
    domain: 'providers',
    risk: 'high',
    actor: 'owner-only',
    preparePermission: 'admin.config',
    stepUp: true,
    confirm: 'typed-phrase+preview',
    confirmPhrases: ['رجوع', 'ROLLBACK'],
    preview: true,
    reversible: 'compensating',
    idempotent: false,
    inputSchema: {
      type: 'object',
      required: ['serviceId'],
      additionalProperties: false,
      properties: { serviceId: SERVICE_ID },
    },
    audit: { action: 'action.provider.rollback', redact: [] },
    assistant: 'propose-only',
    handler: 'expansion-center.rollback',
  },
  {
    id: 'provider.activate',
    titleAr: 'تفعيل بديل خدمة',
    titleEn: 'Activate provider alternative',
    domain: 'providers',
    risk: 'high',
    actor: 'owner-only',
    preparePermission: 'admin.config',
    stepUp: true,
    confirm: 'typed-phrase+preview',
    confirmPhrases: ['تفعيل', 'ACTIVATE'],
    preview: true,
    reversible: 'compensating',
    idempotent: false,
    inputSchema: {
      type: 'object',
      required: ['serviceId'],
      additionalProperties: false,
      properties: { serviceId: SERVICE_ID },
    },
    audit: { action: 'action.provider.activate', redact: [] },
    assistant: 'propose-only',
    handler: 'expansion-center.activate',
  },
  {
    id: 'backup.restore',
    titleAr: 'استعادة نسخة احتياطية',
    titleEn: 'Restore a backup',
    domain: 'data',
    risk: 'destructive',
    actor: 'owner-only',
    preparePermission: 'admin.backup',
    stepUp: true,
    confirm: 'typed-phrase+preview',
    confirmPhrases: ['استعادة', 'RESTORE'],
    preview: true,
    reversible: 'compensating',
    idempotent: false,
    inputSchema: {
      type: 'object',
      required: ['backupId'],
      additionalProperties: false,
      properties: {
        backupId: {
          type: 'string',
          maxLength: 64,
          pattern:
            '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
        },
      },
    },
    audit: { action: 'action.backup.restore', redact: [] },
    assistant: 'never',
    handler: 'backup.ownerRestore.execute',
    protection: 'safety-backup',
    independentAudit: true,
  },
];

/** شرط ربط أي مساعد مستقبلي (فحص المساعد P2-9): حقل assistant
 *  ليس وصفًا — المنفّذ يفحصه هنا قبل أي فعل بفاعل «مساعد».
 *  never = لا شيء، propose-only/execute-with-approval = معاينة بس
 *  والتنفيذ لإنسان، execute = مسموح ضمن باقي البوابات كلها. */
export function assistantMay(
  def: ActionDef,
  mode: 'execute' | 'preview' | 'catalog',
): boolean {
  if (def.assistant === 'execute') return true;
  if (def.assistant === 'never') return false;
  return mode !== 'execute';
}

export const actionRegistry = new ActionRegistry(ACTION_DEFS);

/** Public catalog shape — no handler internals, no secrets. */
export function publicActionDef(def: ActionDef, canExecute = true) {
  return {
    id: def.id,
    titleAr: def.titleAr,
    titleEn: def.titleEn,
    domain: def.domain,
    risk: def.risk,
    actor: def.actor,
    canExecute,
    prepareOnly: !canExecute,
    stepUp: def.stepUp,
    confirm: def.confirm,
    confirmPhrases: def.confirmPhrases ?? [],
    preview: def.preview,
    reversible: def.reversible,
    idempotent: def.idempotent,
    assistant: def.assistant,
    inputSchema: def.inputSchema,
  };
}
