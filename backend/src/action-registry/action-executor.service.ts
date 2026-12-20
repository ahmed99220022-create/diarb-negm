// Unified action executor (Phase 1): one path for preview/execute with
// server-side actor, step-up, typed-phrase, preview-fingerprint and
// rate-limit checks, plus append-only audit of every attempt — success,
// failure and refusal alike. Handlers are the existing services; this
// layer adds the contract around them, it does not reimplement them.
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import type { AuthedUser } from '../common';
import { AuditLog, User } from '../entities';
import { platformOwnerEmail } from '../expansion-center/expansion-center.module';
import { assertStepUpFor } from '../auth/session-revoke';
import { effectivePermissions } from '../rbac';
import { tryPlatformDestructiveLock } from '../single-flight';
import {
  ActionDef,
  ActionRegistry,
  actionRegistry,
  previewHash,
  publicActionDef,
  redactForAudit,
  riskAtLeast,
  scrubSecretText,
  validateActionInput,
} from './action-registry';

export interface ActionHandler {
  preview?: (
    user: AuthedUser,
    input: Record<string, unknown>,
  ) => Promise<{ data: unknown; state: unknown }>;
  /** Cheap live-state fingerprint source for stale-preview checks. */
  previewState?: (
    user: AuthedUser,
    input: Record<string, unknown>,
  ) => Promise<unknown>;
  execute: (
    user: AuthedUser,
    input: Record<string, unknown>,
    meta: { ip?: string; userAgent?: string },
  ) => Promise<unknown>;
}

export interface ExecuteEnvelope {
  input?: unknown;
  confirmText?: unknown;
  previewHash?: unknown;
  idempotencyKey?: unknown;
}

const RATE_LIMITS: Record<
  ActionDef['risk'],
  { max: number; windowMs: number }
> = {
  read: { max: 240, windowMs: 60_000 },
  low: { max: 60, windowMs: 60_000 },
  medium: { max: 30, windowMs: 60_000 },
  high: { max: 10, windowMs: 60_000 },
  destructive: { max: 6, windowMs: 600_000 },
};

/** Process-wide half of the mutating-action lock (module-level so two
 *  executor instances in one process still serialise). The
 *  cross-instance half is the platform advisory lock — the SAME lock
 *  reset / demo-seed / user-delete hold — so a registry mutation
 *  (above all backup.restore) can never race those, nor another
 *  registry mutation on another replica. */
let mutatingActionInFlight = false;

@Injectable()
export class ActionExecutorService {
  private handlers = new Map<string, ActionHandler>();
  private hits = new Map<string, number[]>();
  private idempotentResults = new Map<
    string,
    { at: number; result: unknown; fingerprint: string }
  >();
  /** In-flight idempotent executions: a concurrent retry with the same
   *  key joins the first run instead of executing the handler twice. */
  private idempotentInFlight = new Map<
    string,
    { fingerprint: string; promise: Promise<unknown> }
  >();

  constructor(
    @InjectDataSource() private ds: DataSource,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
  ) {}

  /** Registry is injectable in tests; production uses the singleton. */
  registry: ActionRegistry = actionRegistry;

  registerHandler(actionId: string, handler: ActionHandler): void {
    if (!this.registry.get(actionId))
      throw new Error(`handler for unregistered action "${actionId}"`);
    if (this.handlers.has(actionId))
      throw new Error(`duplicate handler for action "${actionId}"`);
    this.handlers.set(actionId, handler);
  }

  private defOr404(actionId: string): ActionDef {
    const def = this.registry.get(actionId);
    if (!def) throw new NotFoundException('الفعل ده مش مسجل في سجل الأفعال');
    return def;
  }

  private handlerOr500(def: ActionDef): ActionHandler {
    const h = this.handlers.get(def.id);
    if (!h)
      throw new HttpException(
        'الفعل مسجل بس منفذه مش مربوط — اتوقف من غير تنفيذ',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    return h;
  }

  /** Actor identity is re-read from the DB every time — token claims
   *  alone never open an action. Owner-only means the Platform Owner
   *  identity (role=admin AND owner email), exactly as the control
   *  servers page; a granted employee or another admin is refused. */
  async assertActor(
    def: ActionDef,
    user: AuthedUser,
    mode: 'execute' | 'preview' | 'catalog' = 'execute',
  ): Promise<{ db: User; actorKind: 'owner' | 'preparer' | 'executor' }> {
    const db = user?.id
      ? await this.users.findOne({ where: { id: user.id } })
      : null;
    if (!db) throw new ForbiddenException('لازم تسجل دخولك الأول');
    if (
      def.actor !== 'owner-only' &&
      def.actor !== 'permission' &&
      def.actor !== 'any-admin'
    )
      throw new ForbiddenException('نوع منفذ الفعل ده مش معروف — اتوقف');
    const isOwner =
      db.role === 'admin' &&
      (db.email ?? '').trim().toLowerCase() === platformOwnerEmail();
    // INVARIANT (Hassan verdict 2026-12-20), repeated at runtime so a
    // definition that bypassed validateActionDef (cast, hand-built
    // registry, future actor) still cannot widen execution: high and
    // destructive EXECUTE is owner-only. A permission — declared as
    // preparePermission, or smuggled in as a permission actor — only
    // ever authorises PREPARATION (preview/catalog), never execution.
    // The wildcard '*' is not an explicit prepare grant either: any
    // other admin account must not prepare by default.
    if (riskAtLeast(def.risk, 'high')) {
      if (isOwner) return { db, actorKind: 'owner' };
      const prepareCode =
        def.preparePermission ??
        (def.actor === 'permission' ? def.permission : undefined);
      let preparer = false;
      if (prepareCode?.trim()) {
        const eff = await effectivePermissions(this.ds, user, db);
        preparer = eff.permissions.includes(prepareCode);
      }
      if (mode !== 'execute' && preparer) return { db, actorKind: 'preparer' };
      throw new ForbiddenException(
        preparer
          ? 'صلاحيتك تحضير ومعاينة بس — تنفيذ الفعل ده لمالك المنصة بس'
          : 'الفعل ده لمالك المنصة بس',
      );
    }
    if (def.actor === 'owner-only') {
      if (!isOwner) throw new ForbiddenException('الفعل ده لمالك المنصة بس');
      return { db, actorKind: 'owner' };
    }
    if (def.actor === 'any-admin') {
      if (db.role !== 'admin')
        throw new ForbiddenException('الفعل ده للإدارة بس');
      return { db, actorKind: 'executor' };
    }
    // permission actor, below high only (invariant above took high+)
    if (!def.permission?.trim())
      throw new ForbiddenException('صلاحية الفعل ده مش متعرفة — اتوقف');
    const eff = await effectivePermissions(this.ds, user, db);
    if (
      !eff.permissions.includes('*') &&
      !eff.permissions.includes(def.permission)
    )
      throw new ForbiddenException('معندكش صلاحية الفعل ده');
    return { db, actorKind: 'executor' };
  }

  private async log(
    actor: { id?: string; name?: string | null },
    def: ActionDef,
    outcome: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.save(
      this.audit.create({
        actorId: actor.id,
        actorName: actor.name ?? null,
        action: `${def.audit.action}.${outcome}`,
        resourceType: 'action_registry',
        resourceId: def.id,
        details: redactForAudit(details, def.audit.redact) as Record<
          string,
          unknown
        >,
      }),
    );
  }

  /** Refusals are audited best-effort: the refusal itself always stands
   *  even if the audit write fails, and the original error is kept. */
  private async logRefusal(
    user: AuthedUser,
    def: ActionDef,
    phase: string,
    input: unknown,
    err: unknown,
  ): Promise<void> {
    try {
      const db = user?.id
        ? await this.users.findOne({ where: { id: user.id } })
        : null;
      await this.log({ id: user?.id, name: db?.fullName }, def, 'refused', {
        phase,
        risk: def.risk,
        ownerOnlyInvariant: riskAtLeast(def.risk, 'high'),
        input: redactForAudit(input, def.audit.redact),
        reason:
          err instanceof Error
            ? scrubSecretText(err.message).slice(0, 300)
            : 'refused',
      });
    } catch {
      /* refusal stands regardless */
    }
  }

  /** Serialise every non-read execution from the preview-hash check
   *  through the handler. Without this the hash check is TOCTOU: two
   *  concurrent executes carrying the same previewHash both pass it
   *  and both run (double restore / double activate), and a medium
   *  draft.save can slip between a high action's hash check and its
   *  handler, so the handler acts on state nobody previewed.
   *  Try-lock, never queue: the loser gets an immediate 409 and must
   *  re-preview — after the winner, its hash is stale anyway.
   *  Lock-infra failure throws (fail closed, handler untouched).
   *  Handlers must not re-enter execute() for a mutating action nor
   *  take the platform lock themselves — that now 409s by design. */
  private async acquireMutatingLock(): Promise<() => Promise<void>> {
    if (mutatingActionInFlight)
      throw new ConflictException(
        'في فعل تاني شغال دلوقتي — استنى يخلص وعاين من جديد',
      );
    // Check-and-set with no await between: atomic in one process.
    mutatingActionInFlight = true;
    let releasePlatform: (() => Promise<void>) | null | undefined;
    try {
      releasePlatform = await tryPlatformDestructiveLock(this.ds);
    } catch (err) {
      mutatingActionInFlight = false;
      throw err;
    }
    if (releasePlatform === null) {
      mutatingActionInFlight = false;
      throw new ConflictException(
        'في عملية حساسة شغالة دلوقتي — استنى تخلص وعاين من جديد',
      );
    }
    // releasePlatform === undefined: no lock infra (unit-test fakes
    // without createQueryRunner) — in-process half only. Production
    // DataSource always has a runner, so replicas serialise in PG
    // (session-pooling caveat documented in single-flight.ts).
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        await releasePlatform?.();
      } finally {
        mutatingActionInFlight = false;
      }
    };
  }

  private rateLimit(def: ActionDef, userId: string): void {
    const { max, windowMs } = RATE_LIMITS[def.risk];
    const key = `${userId}:${def.id}`;
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max)
      throw new HttpException(
        'محاولات كتير في وقت قصير — استنى شوية وحاول تاني',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    recent.push(now);
    this.hits.set(key, recent);
  }

  async catalog(user: AuthedUser) {
    const visible: ReturnType<typeof publicActionDef>[] = [];
    for (const def of this.registry.list()) {
      try {
        const { actorKind } = await this.assertActor(def, user, 'catalog');
        visible.push(publicActionDef(def, actorKind !== 'preparer'));
      } catch {
        /* not eligible — the action is not even listed */
      }
    }
    return { actions: visible };
  }

  async preview(
    user: AuthedUser,
    actionId: string,
    envelope: { input?: unknown },
  ) {
    const def = this.defOr404(actionId);
    let input: Record<string, unknown> = {};
    try {
      const { db: actor, actorKind } = await this.assertActor(
        def,
        user,
        'preview',
      );
      if (!def.preview) throw new BadRequestException('الفعل ده مالوش معاينة');
      input = validateActionInput(def, envelope?.input ?? {});
      const handler = this.handlerOr500(def);
      if (!handler.preview)
        throw new HttpException(
          'معاينة الفعل مش مربوطة — اتوقف من غير تنفيذ',
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
      this.rateLimit(def, user.id);
      const { data, state } = await handler.preview(user, input);
      const hash = previewHash(def.id, input, state);
      await this.log({ id: actor.id, name: actor.fullName }, def, 'preview', {
        risk: def.risk,
        actorKind,
        preparePermission: def.preparePermission ?? null,
        input: redactForAudit(input, def.audit.redact),
        previewHash: hash,
      });
      return {
        actionId: def.id,
        risk: def.risk,
        canExecute: actorKind !== 'preparer',
        confirmPhrases: def.confirmPhrases ?? [],
        preview: redactForAudit(data, def.audit.redact),
        previewHash: hash,
      };
    } catch (err) {
      await this.logRefusal(user, def, 'preview', envelope?.input, err);
      throw err instanceof HttpException
        ? err
        : err instanceof Error && err.message.startsWith('مدخلات الفعل')
          ? new BadRequestException(err.message)
          : new HttpException(
              'المعاينة فشلت — مفيش حاجة اتغيرت',
              HttpStatus.INTERNAL_SERVER_ERROR,
            );
    }
  }

  async execute(
    user: AuthedUser,
    actionId: string,
    envelope: ExecuteEnvelope,
    meta: { ip?: string; userAgent?: string } = {},
  ) {
    const def = this.defOr404(actionId);
    const started = Date.now();
    let claimedKey: string | null = null;
    let releaseMutating: (() => Promise<void>) | null = null;
    const settleClaim: {
      resolve: ((v: unknown) => void) | null;
      reject: ((e: unknown) => void) | null;
    } = { resolve: null, reject: null };
    try {
      // Strict envelope: a client-supplied risk/actor/stepUp field is
      // an attempt to renegotiate the server-side definition — refuse.
      for (const key of Object.keys(envelope ?? {})) {
        if (
          !['input', 'confirmText', 'previewHash', 'idempotencyKey'].includes(
            key,
          )
        )
          throw new BadRequestException(
            `خانة غير مسموحة في طلب التنفيذ «${key}»`,
          );
      }
      const { db: actor, actorKind } = await this.assertActor(def, user);
      const input = validateActionInput(def, envelope?.input ?? {});
      const handler = this.handlerOr500(def);

      if (
        envelope?.idempotencyKey !== undefined &&
        (typeof envelope.idempotencyKey !== 'string' ||
          !envelope.idempotencyKey ||
          envelope.idempotencyKey.length > 128)
      )
        throw new BadRequestException('مفتاح التكرار شكله مش مظبوط');
      const idemKey = envelope?.idempotencyKey
        ? `${user.id}:${def.id}:${envelope.idempotencyKey}`
        : null;
      const idemFingerprint = previewHash(def.id, input, null);
      if (idemKey && !def.idempotent)
        throw new BadRequestException(
          'الفعل ده مش قابل لإعادة آمنة بمفتاح تكرار',
        );
      if (idemKey) {
        const seen = this.idempotentResults.get(idemKey);
        if (seen && Date.now() - seen.at < 10 * 60_000) {
          if (seen.fingerprint !== idemFingerprint)
            throw new ConflictException(
              'مفتاح التكرار مستخدم قبل كده بمدخلات مختلفة',
            );
          return { actionId: def.id, risk: def.risk, result: seen.result };
        }
        const inFlight = this.idempotentInFlight.get(idemKey);
        if (inFlight) {
          if (inFlight.fingerprint !== idemFingerprint)
            throw new ConflictException(
              'مفتاح التكرار مستخدم قبل كده بمدخلات مختلفة',
            );
          return {
            actionId: def.id,
            risk: def.risk,
            result: await inFlight.promise,
          };
        }
      }
      // Claim the key synchronously (no await between check and set) so a
      // concurrent retry joins this run; released on any outcome below.
      if (idemKey) {
        claimedKey = idemKey;
        const claim = new Promise<unknown>((resolve, reject) => {
          settleClaim.resolve = resolve;
          settleClaim.reject = reject;
        });
        claim.catch(() => undefined);
        this.idempotentInFlight.set(idemKey, {
          fingerprint: idemFingerprint,
          promise: claim,
        });
      }

      // Count every authenticated attempt (including wrong-phrase and
      // stale-preview refusals below) against the rate limit.
      this.rateLimit(def, user.id);

      if (def.stepUp) await assertStepUpFor(this.ds, user.id, user.sid ?? null);

      if (def.confirm.includes('typed-phrase')) {
        const phrase =
          typeof envelope?.confirmText === 'string'
            ? envelope.confirmText.trim()
            : '';
        if (!def.confirmPhrases?.includes(phrase))
          throw new BadRequestException(
            `اكتب كلمة التأكيد «${def.confirmPhrases?.[0]}» بالظبط عشان نكمل`,
          );
      }
      // Critical section starts here: preview-hash check, started
      // audit, handler and executed audit are one serialised unit
      // for every mutating (non-read) action — see acquireMutatingLock.
      if (def.risk !== 'read')
        releaseMutating = await this.acquireMutatingLock();
      if (def.preview) {
        const given =
          typeof envelope?.previewHash === 'string' ? envelope.previewHash : '';
        if (!given)
          throw new BadRequestException('لازم تعاين الفعل الأول قبل التنفيذ');
        if (!handler.previewState)
          throw new HttpException(
            'فحص بصمة المعاينة مش مربوط — اتوقف من غير تنفيذ',
            HttpStatus.INTERNAL_SERVER_ERROR,
          );
        const state = await handler.previewState(user, input);
        if (previewHash(def.id, input, state) !== given)
          throw new ConflictException(
            'المعاينة قديمة والحالة اتغيرت — عاين من جديد الأول',
          );
      }

      // Medium/high/destructive: intent is audited BEFORE the handler runs and
      // a failed audit write stops execution (fail closed). The audit
      // table is never mutated by restore, so this trail is independent.
      if (riskAtLeast(def.risk, 'medium')) {
        await this.log({ id: actor.id, name: actor.fullName }, def, 'started', {
          risk: def.risk,
          actorKind,
          input: redactForAudit(input, def.audit.redact),
          previewHash:
            typeof envelope?.previewHash === 'string'
              ? envelope.previewHash
              : null,
          protection: def.protection ?? null,
          ip: meta.ip ?? null,
        });
      }

      const result = redactForAudit(
        await handler.execute(user, input, meta),
        def.audit.redact,
      );

      await this.log({ id: actor.id, name: actor.fullName }, def, 'executed', {
        risk: def.risk,
        actorKind,
        input: redactForAudit(input, def.audit.redact),
        durationMs: Date.now() - started,
        ip: meta.ip ?? null,
      });
      if (idemKey)
        this.idempotentResults.set(idemKey, {
          at: Date.now(),
          result,
          fingerprint: idemFingerprint,
        });
      if (claimedKey) {
        this.idempotentInFlight.delete(claimedKey);
        settleClaim.resolve?.(result);
      }
      await releaseMutating?.();
      releaseMutating = null;
      return { actionId: def.id, risk: def.risk, result };
    } catch (err) {
      await releaseMutating?.().catch(() => undefined);
      releaseMutating = null;
      if (claimedKey) {
        this.idempotentInFlight.delete(claimedKey);
        settleClaim.reject?.(err);
      }
      await this.logRefusal(user, def, 'execute', envelope?.input, err);
      throw err instanceof HttpException
        ? err
        : err instanceof Error && err.message.startsWith('مدخلات الفعل')
          ? new BadRequestException(err.message)
          : new HttpException(
              'تنفيذ الفعل فشل',
              HttpStatus.INTERNAL_SERVER_ERROR,
            );
    }
  }
}
