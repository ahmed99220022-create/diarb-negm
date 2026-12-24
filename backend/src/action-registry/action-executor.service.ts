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
import { returningRows } from '../returning-rows';
import { effectivePermissions } from '../rbac';
import { tryPlatformDestructiveLock } from '../single-flight';
import { redactLogString } from '../observability';
import { ensureActionIdempotencyTable } from '../backup/backup-restore';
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
  assistantMay,
} from './action-registry';

export interface ActionHandler {
  preview?: (
    user: AuthedUser,
    input: Record<string, unknown>,
    ctx?: { actorKind: string; preparePermission?: string },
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

/** One-time preview approval (adversarial audit 2026-12-21): a
 *  previewHash alone was reusable forever — a lost restore response
 *  plus a resend re-ran the restore and wiped everything after the
 *  first. Preview now records a durable approval bound to
 *  (actor, action, exact input fingerprint, previewHash) with a
 *  10-minute TTL in action_idempotency_records (already excluded
 *  from backups, preserved+cleared on restore, RLS on); execute
 *  atomically DELETEs it before the handler runs, so reuse, another
 *  actor, another target, or an expired preview all refuse 409 and
 *  the owner must re-preview. Re-previewing re-arms explicitly. */
export const PREVIEW_APPROVAL_TTL_MINUTES = 10;
export function previewApprovalActionId(actionId: string): string {
  return `preview-approval:${actionId}`;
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
  /** Refusals whose audit write failed twice (see logRefusal). The
   *  refusal always stands; this counter + the structured error log
   *  are the visible trace that the audit trail has a hole. */
  refusalAuditFailures = 0;
  /** Adv5 P1-2: refusals past the per-user audit budget — counted,
   *  not written, so probing cannot flood the audit table. */
  refusalAuditSuppressed = 0;
  private refusalHits = new Map<string, number[]>();
  /** Replay-audit writes that failed twice (see logReplay). The
   *  replay itself has no execution effect, but a hole in the trail
   *  is counted + logged, never silently swallowed. */
  replayAuditFailures = 0;
  /** Executed-audit writes that failed twice AFTER the handler's
   *  effect landed. The result still stands (the started row is the
   *  trail; refusing/releasing would invite a duplicate execution),
   *  but the hole is counted + logged, never silent. */
  executedAuditFailures = 0;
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
    // فاعل «مساعد» مستقبلي: حقل assistant في التعريف هو الحكم
    // (P2-9) — propose-only لا ينفّذ أبدًا وnever لا يقترب.
    const actorKindClaim = (user as { actorKind?: string } | null)?.actorKind;
    const roleClaim = (user as { role?: string } | null)?.role;
    // Adv5 P2-3: normalised claim matching — 'Assistant', 'ai-agent',
    // 'smart_assistant', 'bot' etc. are assistant actors too, not
    // only the exact literal.
    const isAssistantClaim = (v?: string) => {
      const n = String(v ?? '')
        .toLowerCase()
        .replace(/[^a-z]/g, '');
      return (
        n.includes('assistant') || n === 'ai' || n === 'agent' || n === 'bot'
      );
    };
    if (isAssistantClaim(actorKindClaim) || isAssistantClaim(roleClaim)) {
      if (!assistantMay(def, mode))
        throw new ForbiddenException(
          'المساعد مش مخوّل ينفّذ الفعل ده — الاقتراح بس، والتنفيذ لإنسان مخوّل',
        );
    }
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
        // Adversarial audit2 (2026-12-21): a SCOPED holder (vendor
        // employee with scopeVendorId) could prepare platform
        // high/destructive actions — assertExplicitPrepare already
        // refused scoped preparers on the legacy previews, the
        // executor did not. Preparation is an unscoped explicit
        // grant only, same rule both surfaces.
        preparer = !eff.scopeVendorId && eff.permissions.includes(prepareCode);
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

  /** Adv5 P1-2: cap an audit payload's serialised size. */
  private capAuditPayload(value: unknown, maxBytes: number): unknown {
    try {
      const json = JSON.stringify(value) ?? '';
      if (json.length <= maxBytes) return value;
      return {
        truncated: true,
        bytes: json.length,
        preview: json.slice(0, Math.min(512, maxBytes)),
      };
    } catch {
      return { truncated: true, bytes: -1 };
    }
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
        details: this.capAuditPayload(
          redactForAudit(details, def.audit.redact),
          8192,
        ) as Record<string, unknown>,
      }),
    );
  }

  /** Audited copy of the input: redact + redactInput keys. The handler
   *  result/preview keep redact-only so the owner UI is not blinded. */
  private auditInput(def: ActionDef, input: unknown): unknown {
    return redactForAudit(input, [
      ...def.audit.redact,
      ...(def.audit.redactInput ?? []),
    ]);
  }

  /** Refusals are audited with one retry; the refusal itself always
   *  stands even if both writes fail, and the original error is kept.
   *  A double failure is counted and logged (redacted) so a hole in
   *  the audit trail is visible, never silent. def=null audits an
   *  attempt against an UNREGISTERED action id — probing the registry
   *  surface is itself an auditable refusal. */
  private async logRefusal(
    user: AuthedUser,
    def: ActionDef | null,
    phase: string,
    input: unknown,
    err: unknown,
    actionId?: string,
    outcome: 'refused' | 'failed' = 'refused',
  ): Promise<void> {
    // Adv5 P1-2: at most 30 refusal-audit rows/minute/user; beyond
    // that the refusal stands but no row is written (counted).
    const nowMs = Date.now();
    const rKey = user?.id ?? 'anonymous';
    const recentRefusals = (this.refusalHits.get(rKey) ?? []).filter(
      (t) => nowMs - t < 60_000,
    );
    if (recentRefusals.length >= 30) {
      this.refusalAuditSuppressed++;
      if (this.refusalAuditSuppressed === 1)
        console.error('action_refusal_audit_suppressed userId=' + rKey);
      this.refusalHits.set(rKey, recentRefusals);
      return;
    }
    recentRefusals.push(nowMs);
    this.refusalHits.set(rKey, recentRefusals);
    if (this.refusalHits.size > 500) {
      for (const [k, v] of this.refusalHits)
        if (!v.some((t) => nowMs - t < 60_000)) this.refusalHits.delete(k);
    }
    const details = {
      phase,
      risk: def?.risk ?? null,
      ownerOnlyInvariant: def ? riskAtLeast(def.risk, 'high') : null,
      input: this.capAuditPayload(
        def ? this.auditInput(def, input) : redactForAudit(input, []),
        2048,
      ),
      reason:
        err instanceof Error
          ? scrubSecretText(err.message).slice(0, 300)
          : 'refused',
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const db = user?.id
          ? await this.users.findOne({ where: { id: user.id } })
          : null;
        if (def) {
          await this.log(
            { id: user?.id, name: db?.fullName },
            def,
            outcome,
            details,
          );
        } else {
          await this.audit.save(
            this.audit.create({
              actorId: user?.id,
              actorName: db?.fullName ?? null,
              action: 'action.unknown.refused',
              resourceType: 'action_registry',
              resourceId: (actionId ?? 'unknown').slice(0, 128),
              details: this.capAuditPayload(
                redactForAudit(details),
                4096,
              ) as Record<string, unknown>,
            }),
          );
        }
        return;
      } catch {
        /* retry once, then count + log below */
      }
    }
    this.refusalAuditFailures++;
    console.error(
      redactLogString(
        JSON.stringify({
          event: 'action_refusal_audit_failed',
          actionId: def?.id ?? actionId ?? null,
          phase,
          reason: details.reason,
        }),
      ),
    );
  }

  /** Replay audit with one retry; a double failure is counted and
   *  logged (redacted) like a refusal-audit hole. The cached result
   *  is still returned — replaying executes nothing — but the hole
   *  is visible, never silent. */
  private async logReplay(
    actor: { id: string; fullName?: string | null },
    def: ActionDef,
    actorKind: string,
    joinedInFlight: boolean,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.log(
          { id: actor.id, name: actor.fullName },
          def,
          'replayed',
          {
            risk: def.risk,
            actorKind,
            ...(joinedInFlight ? { joinedInFlight: true } : { durable: true }),
          },
        );
        return;
      } catch {
        /* retry once, then count + log below */
      }
    }
    this.replayAuditFailures++;
    console.error(
      redactLogString(
        JSON.stringify({
          event: 'action_replay_audit_failed',
          actionId: def.id,
          joinedInFlight,
        }),
      ),
    );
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

  /** Run one action_idempotency_records write, self-healing ONLY a
   *  proven missing table/column (42P01/42703 — fresh sync DBs lack
   *  the migration-only table): ensure (full schema verification,
   *  fail-closed on mismatch) then retry the write exactly once.
   *  The previous unconditional ensure on every claim/preview ran
   *  DDL + catalog verification per request and broke every unit
   *  fake that implements the table's INSERT/DELETE contract but
   *  not pg_catalog (B1-09/B1-10 regression). Any other error, or a
   *  failed ensure/retry, propagates — fail closed unchanged. */
  private async withIdempotencyTable<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (e) {
      const err = e as {
        code?: string;
        driverError?: { code?: string };
      } | null;
      const code = err?.code ?? err?.driverError?.code;
      if (code !== '42P01' && code !== '42703') throw e;
      await ensureActionIdempotencyTable(this.ds);
      return op();
    }
  }

  /** Durable idempotency claim (Hassan P0): the DB row is the
   *  cross-replica arbiter — INSERT ... ON CONFLICT DO NOTHING wins
   *  exactly once per (actor, action, key). The fingerprint binds the
   *  key to one exact input; a completed row replays its redacted
   *  result until expiry; a fresh in-progress row refuses 409 (the
   *  same-process join above handles the local retry); a stale
   *  in-progress row (crashed replica, lease passed) is taken over by
   *  CAS on updated_at. Any DB failure fails closed: the handler
   *  never runs unclaimed. Returns 'claimed' or the replay result. */
  private async claimIdempotency(
    actorId: string,
    def: ActionDef,
    key: string,
    fingerprint: string,
  ): Promise<{ claimed: true } | { claimed: false; result: unknown }> {
    const q = (sql: string, params: unknown[]) =>
      this.ds.query<Array<Record<string, unknown>>>(sql, params);
    const insert = () =>
      q(
        `INSERT INTO action_idempotency_records
           (actor_id, action_id, idempotency_key, fingerprint, status)
         VALUES ($1, $2, $3, $4, 'in_progress')
         ON CONFLICT (actor_id, action_id, idempotency_key) DO NOTHING
         RETURNING status`,
        [actorId, def.id, key, fingerprint],
      );
    try {
      if (returningRows(await this.withIdempotencyTable(insert)).length)
        return { claimed: true };
      const rows = await q(
        `SELECT fingerprint, status, result,
                (expires_at <= now()) AS expired,
                (updated_at <= now() - interval '2 minutes') AS stale
           FROM action_idempotency_records
          WHERE actor_id = $1 AND action_id = $2 AND idempotency_key = $3`,
        [actorId, def.id, key],
      );
      const row = rows[0];
      if (!row) {
        // Raced with an expiry delete between insert and select:
        // one more claim attempt, then fail closed.
        if (returningRows(await insert()).length) return { claimed: true };
        throw new ConflictException('مفتاح التكرار مشغول دلوقتي — حاول تاني');
      }
      if (row.expired === true) {
        // Expired record: CAS-delete exactly the expired row, re-claim.
        await q(
          `DELETE FROM action_idempotency_records
            WHERE actor_id = $1 AND action_id = $2 AND idempotency_key = $3
              AND expires_at <= now()`,
          [actorId, def.id, key],
        );
        if (returningRows(await insert()).length) return { claimed: true };
        throw new ConflictException('مفتاح التكرار مشغول دلوقتي — حاول تاني');
      }
      if (row.fingerprint !== fingerprint)
        throw new ConflictException(
          'مفتاح التكرار مستخدم قبل كده بمدخلات مختلفة',
        );
      if (row.status === 'completed')
        return { claimed: false, result: row.result ?? null };
      if (row.stale === true) {
        const taken = await q(
          `UPDATE action_idempotency_records
              SET updated_at = now(),
                  expires_at = now() + interval '10 minutes'
            WHERE actor_id = $1 AND action_id = $2 AND idempotency_key = $3
              AND fingerprint = $4 AND status = 'in_progress'
              AND updated_at <= now() - interval '2 minutes'
            RETURNING status`,
          [actorId, def.id, key, fingerprint],
        );
        if (returningRows(taken).length) return { claimed: true };
      }
      throw new ConflictException(
        'نفس الطلب لسه شغال بمفتاح التكرار ده — استنى وحاول تاني',
      );
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new HttpException(
        'فحص مفتاح التكرار فشل — اتوقف من غير تنفيذ',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private async settleIdempotency(
    actorId: string,
    def: ActionDef,
    key: string,
    fingerprint: string,
    result: unknown,
    release: boolean,
  ): Promise<void> {
    // release=true drops the claim (handler/refusal failed) so a
    // genuine retry can run; a result completes the record for replay.
    // Best-effort by design: the handler outcome already happened —
    // a settle failure leaves an in-progress row that expires, and
    // must never mask the real result or error.
    try {
      if (release) {
        await this.ds.query(
          `DELETE FROM action_idempotency_records
            WHERE actor_id = $1 AND action_id = $2 AND idempotency_key = $3
              AND fingerprint = $4 AND status = 'in_progress'`,
          [actorId, def.id, key, fingerprint],
        );
      } else {
        await this.ds.query(
          `UPDATE action_idempotency_records
              SET status = 'completed', result = $5::jsonb,
                  updated_at = now(),
                  expires_at = now() + interval '10 minutes'
            WHERE actor_id = $1 AND action_id = $2 AND idempotency_key = $3
              AND fingerprint = $4 AND status = 'in_progress'`,
          [actorId, def.id, key, fingerprint, JSON.stringify(result)],
        );
      }
    } catch {
      /* lease expiry is the backstop */
    }
  }

  /** Record (or explicitly re-arm on re-preview) the one-time
   *  approval for this exact preview. Fail closed: a preview whose
   *  approval cannot be recorded is not issued at all. */
  private async recordPreviewApproval(
    actorId: string,
    def: ActionDef,
    input: Record<string, unknown>,
    hash: string,
  ): Promise<void> {
    try {
      // Fresh sync DBs lack the migration-only table; self-heal on
      // proven 42P01/42703 only (same DDL restore uses).
      await this.withIdempotencyTable(() =>
        this.ds.query(
          `INSERT INTO action_idempotency_records
           (actor_id, action_id, idempotency_key, fingerprint, status,
            result, expires_at)
         VALUES ($1, $2, $3, $4, 'completed', NULL,
                 now() + ($5 || ' minutes')::interval)
         ON CONFLICT (actor_id, action_id, idempotency_key) DO UPDATE
           SET fingerprint = EXCLUDED.fingerprint,
               status = 'completed', result = NULL,
               updated_at = now(), expires_at = EXCLUDED.expires_at`,
          [
            actorId,
            previewApprovalActionId(def.id),
            hash,
            previewHash(def.id, input, null),
            String(PREVIEW_APPROVAL_TTL_MINUTES),
          ],
        ),
      );
    } catch {
      throw new HttpException(
        'تسجيل موافقة المعاينة فشل — عاين من جديد، مفيش تنفيذ من غير موافقة لمرة واحدة',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /** Atomically consume the one-time approval. No matching live row
   *  (never previewed by THIS actor, already consumed, expired, or
   *  bound to a different input) = 409, handler never runs. */
  private async consumePreviewApproval(
    actorId: string,
    actorKind: string,
    def: ActionDef,
    input: Record<string, unknown>,
    hash: string,
  ): Promise<void> {
    let rows: unknown[];
    try {
      // Actor-bound: only the previewing actor spends it — except
      // the delegate-prepare flow, where a preparer previews and
      // the platform owner (single identity, step-up + phrase)
      // executes from that preview. No other actor can spend it.
      // Adv7-sec P2-3: consume EXACTLY ONE approval row. The old
      // owner arm ($5) deleted every preparer's approval for the
      // same action+hash+fingerprint, so one owner execution
      // silently killed other preparers' live previews. Prefer
      // the executor's own row, else the oldest preparer's —
      // one atomic DELETE ... LIMIT 1 subquery on the PK.
      rows = await this.ds.query(
        `DELETE FROM action_idempotency_records
          WHERE (actor_id, action_id, idempotency_key) IN (
            SELECT actor_id, action_id, idempotency_key
              FROM action_idempotency_records
             WHERE action_id = $2
               AND idempotency_key = $3 AND fingerprint = $4
               AND expires_at > now()
               AND (actor_id = $1 OR $5::boolean)
             ORDER BY (actor_id = $1) DESC, created_at ASC, actor_id ASC
             LIMIT 1
          )
          RETURNING idempotency_key`,
        [
          actorId,
          previewApprovalActionId(def.id),
          hash,
          previewHash(def.id, input, null),
          actorKind === 'owner',
        ],
      );
    } catch {
      throw new HttpException(
        'فحص موافقة المعاينة فشل — اتوقف من غير تنفيذ',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    if (!returningRows(rows).length)
      throw new ConflictException(
        'المعاينة دي مستخدمة قبل كده أو منتهية أو مش بتاعتك — عاين من جديد الأول',
      );
  }

  private rateLimit(def: ActionDef, userId: string): void {
    // Adv5 P2-1: sweep stale keys so the map cannot grow unbounded.
    if (this.hits.size > 500) {
      const cutoff = Date.now() - 600_000;
      for (const [k, v] of this.hits)
        if (!v.some((t) => t > cutoff)) this.hits.delete(k);
    }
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
    const known = this.registry.get(actionId);
    if (!known) {
      const err = new NotFoundException('الفعل ده مش مسجل في سجل الأفعال');
      await this.logRefusal(
        user,
        null,
        'preview',
        envelope?.input,
        err,
        actionId,
      );
      throw err;
    }
    const def = known;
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
      const { data, state } = await handler.preview(user, input, {
        actorKind,
        preparePermission:
          actorKind === 'preparer' ? def.preparePermission : undefined,
      });
      const hash = previewHash(def.id, input, state);
      // One-time approval bound to actor+action+input+hash, 10-min
      // TTL; only the previewing actor can spend it, exactly once.
      await this.recordPreviewApproval(actor.id, def, input, hash);
      await this.log({ id: actor.id, name: actor.fullName }, def, 'preview', {
        risk: def.risk,
        actorKind,
        preparePermission: def.preparePermission ?? null,
        input: this.auditInput(def, input),
        previewHash: hash,
      });
      return {
        actionId: def.id,
        risk: def.risk,
        canExecute: actorKind !== 'preparer',
        confirmPhrases: def.confirmPhrases ?? [],
        preview: redactForAudit(data, def.audit.redact),
        previewHash: hash,
        previewApprovalTtlMinutes: PREVIEW_APPROVAL_TTL_MINUTES,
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
    const known = this.registry.get(actionId);
    if (!known) {
      const err = new NotFoundException('الفعل ده مش مسجل في سجل الأفعال');
      await this.logRefusal(
        user,
        null,
        'execute',
        envelope?.input,
        err,
        actionId,
      );
      throw err;
    }
    const def = known;
    const started = Date.now();
    let claimedKey: string | null = null;
    let durableClaim: { key: string; fingerprint: string } | null = null;
    let releaseMutating: (() => Promise<void>) | null = null;
    const settleClaim: {
      resolve: ((v: unknown) => void) | null;
      reject: ((e: unknown) => void) | null;
    } = { resolve: null, reject: null };
    // Once the handler returns, its effect HAS landed: nothing after
    // this point may be recorded as a refusal or release the
    // idempotency claim for a duplicate re-execution.
    let handlerDone = false;
    let handlerStarted = false;
    let handlerResult: unknown = null;
    try {
      // Owner/permission FIRST: a non-owner gets 403 even with a
      // malformed envelope or no previewHash, never a 400 that
      // leaks the validation order (import/apply sweep rule).
      const { db: actor, actorKind } = await this.assertActor(def, user);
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
      const input = validateActionInput(def, envelope?.input ?? {});
      const handler = this.handlerOr500(def);

      if (
        envelope?.idempotencyKey !== undefined &&
        (typeof envelope.idempotencyKey !== 'string' ||
          !envelope.idempotencyKey ||
          envelope.idempotencyKey.length > 128)
      )
        throw new BadRequestException('مفتاح التكرار شكله مش مظبوط');
      const rawIdemKey =
        typeof envelope?.idempotencyKey === 'string'
          ? envelope.idempotencyKey
          : null;
      const idemKey = rawIdemKey ? `${user.id}:${def.id}:${rawIdemKey}` : null;
      // Fingerprint binds action + input + the exact preview the
      // caller confirmed: same key with a different previewHash is a
      // different operation and must conflict, never replay.
      const idemFingerprint = previewHash(def.id, input, {
        previewHash:
          typeof envelope?.previewHash === 'string'
            ? envelope.previewHash
            : null,
      });
      if (idemKey && !def.idempotent)
        throw new BadRequestException(
          'الفعل ده مش قابل لإعادة آمنة بمفتاح تكرار',
        );
      // Count every authenticated attempt against the rate limit,
      // and re-prove step-up + typed phrase BEFORE any idempotency
      // join/replay: a cached result is never handed back to a
      // session that could not execute the action right now.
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
      if (idemKey && rawIdemKey) {
        // Same-process concurrent retry joins the first run.
        const inFlight = this.idempotentInFlight.get(idemKey);
        if (inFlight) {
          if (inFlight.fingerprint !== idemFingerprint)
            throw new ConflictException(
              'مفتاح التكرار مستخدم قبل كده بمدخلات مختلفة',
            );
          const joined = await inFlight.promise;
          await this.logReplay(actor, def, actorKind, true);
          return { actionId: def.id, risk: def.risk, result: joined };
        }
        // Local claim first (synchronous check-and-set above already
        // ran): a concurrent same-process retry joins this run even
        // while the durable claim below is still in flight.
        claimedKey = idemKey;
        const local = new Promise<unknown>((resolve, reject) => {
          settleClaim.resolve = resolve;
          settleClaim.reject = reject;
        });
        local.catch(() => undefined);
        this.idempotentInFlight.set(idemKey, {
          fingerprint: idemFingerprint,
          promise: local,
        });
        // Durable cross-replica claim / replay (DB arbiter).
        const claim = await this.claimIdempotency(
          user.id,
          def,
          rawIdemKey,
          idemFingerprint,
        );
        if (!claim.claimed) {
          this.idempotentInFlight.delete(idemKey);
          claimedKey = null;
          settleClaim.resolve?.(claim.result);
          await this.logReplay(actor, def, actorKind, false);
          return { actionId: def.id, risk: def.risk, result: claim.result };
        }
        durableClaim = { key: rawIdemKey, fingerprint: idemFingerprint };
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
        // Spend the one-time approval inside the mutating lock,
        // after the stale check: a second execute with the same
        // preview (lost response + resend) finds no approval and
        // refuses instead of re-running a destructive handler.
        await this.consumePreviewApproval(
          user.id,
          actorKind,
          def,
          input,
          given,
        );
      }

      // Medium/high/destructive: intent is audited BEFORE the handler runs and
      // a failed audit write stops execution (fail closed). The audit
      // table is never mutated by restore, so this trail is independent.
      if (riskAtLeast(def.risk, 'medium')) {
        await this.log({ id: actor.id, name: actor.fullName }, def, 'started', {
          risk: def.risk,
          actorKind,
          input: this.auditInput(def, input),
          previewHash:
            typeof envelope?.previewHash === 'string'
              ? envelope.previewHash
              : null,
          protection: def.protection ?? null,
          ip: meta.ip ?? null,
        });
      }

      handlerStarted = true;
      const rawResult = await handler.execute(user, input, meta);
      // Adv5 P2-2: the effect has landed the instant the handler
      // returns — mark done BEFORE redaction, so a redact failure
      // can never be recorded as a refusal / release the claim.
      handlerDone = true;
      handlerResult = { executed: true };
      let result: unknown;
      try {
        result = redactForAudit(rawResult, def.audit.redact);
      } catch {
        result = { executed: true };
      }
      handlerResult = result;

      // Executed audit with one retry. A double failure must NOT
      // turn a landed effect into a 'refused' row + released claim
      // (the old catch did exactly that, inviting re-execution):
      // count + log the hole, settle the claim as completed below,
      // and return the real result. The pre-handler 'started' row
      // (medium+) remains the durable trail of the attempt.
      let executedLogged = false;
      for (let attempt = 0; attempt < 2 && !executedLogged; attempt++) {
        try {
          await this.log(
            { id: actor.id, name: actor.fullName },
            def,
            'executed',
            {
              risk: def.risk,
              actorKind,
              input: this.auditInput(def, input),
              durationMs: Date.now() - started,
              ip: meta.ip ?? null,
            },
          );
          executedLogged = true;
        } catch {
          /* retry once, then count + log below */
        }
      }
      if (!executedLogged) {
        this.executedAuditFailures++;
        console.error(
          redactLogString(
            JSON.stringify({
              event: 'action_executed_audit_failed',
              actionId: def.id,
              actorKind,
            }),
          ),
        );
      }
      if (durableClaim)
        await this.settleIdempotency(
          user.id,
          def,
          durableClaim.key,
          durableClaim.fingerprint,
          result,
          false,
        );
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
      if (handlerDone) {
        // Defensive: an error after the handler landed (settle /
        // lock release) is not a refusal and must never release the
        // claim — complete it with the real result and return it.
        if (durableClaim)
          await this.settleIdempotency(
            user.id,
            def,
            durableClaim.key,
            durableClaim.fingerprint,
            handlerResult,
            false,
          );
        if (claimedKey) {
          this.idempotentInFlight.delete(claimedKey);
          settleClaim.resolve?.(handlerResult);
        }
        return { actionId: def.id, risk: def.risk, result: handlerResult };
      }
      if (claimedKey) {
        this.idempotentInFlight.delete(claimedKey);
        settleClaim.reject?.(err);
      }
      if (durableClaim)
        await this.settleIdempotency(
          user.id,
          def,
          durableClaim.key,
          durableClaim.fingerprint,
          null,
          true,
        );
      // A handler that ran and threw is a failure, not a refusal:
      // the audit trail must not claim nothing was attempted.
      await this.logRefusal(
        user,
        def,
        'execute',
        envelope?.input,
        err,
        undefined,
        handlerStarted ? 'failed' : 'refused',
      );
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
