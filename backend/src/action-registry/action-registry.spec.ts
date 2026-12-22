// Action Registry Phase 1 — contract, executor negatives, secret
// leakage, route classification and frontend wiring pins.
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ACTION_DEFS,
  ActionDef,
  ActionRegistry,
  actionRegistry,
  previewHash,
  redactForAudit,
  validateActionDef,
  validateActionInput,
} from './action-registry';
import { ActionExecutorService } from './action-executor.service';
import { ADMIN_ROUTE_CLASSIFICATION } from './admin-route-classification';
import type { AuthedUser } from '../common';
import { ExpansionCenterService } from '../expansion-center/expansion-center.module';
import { ActionRegistryModule } from './action-registry.module';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const EMPLOYEE_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const BACKUP_ID = '44444444-4444-4444-8444-444444444444';
const SECRET = 'sk-live-super-secret-value-123';

function baseDef(patch: Partial<ActionDef>): ActionDef {
  return {
    id: 'test.action',
    titleAr: 'فعل اختبار',
    titleEn: 'Test action',
    domain: 'system',
    risk: 'medium',
    actor: 'owner-only',
    stepUp: true,
    confirm: 'click',
    preview: false,
    reversible: 'yes',
    idempotent: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    audit: { action: 'action.test.action', redact: [] },
    assistant: 'never',
    handler: 'test.handler',
    ...patch,
  };
}

describe('action registry: definition contract', () => {
  it('the eight migrated actions are registered with server-side risk', () => {
    expect(
      actionRegistry
        .list()
        .map((d) => `${d.id}:${d.risk}`)
        .sort(),
    ).toEqual([
      'backup.restore:destructive',
      'provider.account.save:medium',
      'provider.activate:high',
      'provider.draft.save:medium',
      'provider.freeze:medium',
      'provider.rollback:high',
      'provider.status:read',
      'provider.test:medium',
    ]);
    const restore = actionRegistry.get('backup.restore')!;
    expect(restore.actor).toBe('owner-only');
    expect(restore.stepUp).toBe(true);
    expect(restore.confirm).toBe('typed-phrase+preview');
    expect(restore.protection).toBe('safety-backup');
    expect(restore.independentAudit).toBe(true);
    expect(restore.assistant).toBe('never');
  });

  it('incomplete or weakened definitions cannot be registered', () => {
    expect(() => validateActionDef(baseDef({ titleEn: '' }))).toThrow(
      /titleEn/,
    );
    expect(() => validateActionDef(baseDef({ handler: '' }))).toThrow(
      /handler/,
    );
    // high without step-up / phrase / preview is definitionally impossible
    expect(() =>
      validateActionDef(baseDef({ risk: 'high', stepUp: false })),
    ).toThrow(/step-up/);
    expect(() =>
      validateActionDef(
        baseDef({ risk: 'high', confirm: 'click', preview: false }),
      ),
    ).toThrow(/typed-phrase\+preview/);
    // destructive must be owner-only + protection + independent audit
    expect(() =>
      validateActionDef(
        baseDef({
          risk: 'destructive',
          actor: 'permission',
          permission: 'admin.backup',
          confirm: 'typed-phrase+preview',
          preview: true,
          confirmPhrases: ['x'],
          protection: 'safety-backup',
          independentAudit: true,
        }),
      ),
    ).toThrow(/owner-only/);
    expect(() =>
      validateActionDef(
        baseDef({
          risk: 'destructive',
          confirm: 'typed-phrase+preview',
          preview: true,
          confirmPhrases: ['x'],
        }),
      ),
    ).toThrow(/protection/);
    // assistant can never execute high/destructive
    expect(() =>
      validateActionDef(
        baseDef({
          risk: 'high',
          confirm: 'typed-phrase+preview',
          preview: true,
          confirmPhrases: ['x'],
          assistant: 'execute-with-approval',
        }),
      ),
    ).toThrow(/assistant/);
    // high can never be carried by a permission/any-admin actor
    for (const actorPatch of [
      { actor: 'permission' as const, permission: 'admin.providers' },
      { actor: 'any-admin' as const },
    ])
      expect(() =>
        validateActionDef(
          baseDef({
            risk: 'high',
            confirm: 'typed-phrase+preview',
            preview: true,
            confirmPhrases: ['x'],
            assistant: 'propose-only',
            ...actorPatch,
          }),
        ),
      ).toThrow(/owner-only/);
    // assistant unattended execution is read/low only
    expect(() =>
      validateActionDef(baseDef({ risk: 'medium', assistant: 'execute' })),
    ).toThrow(/assistant execute is read\/low only/);
    expect(() =>
      validateActionDef(
        baseDef({
          risk: 'low',
          assistant: 'execute',
          actor: 'permission',
          permission: 'admin.providers',
        }),
      ),
    ).not.toThrow();
    // Semantic3 P2-3: direct negative pin for the owner-only rule
    // (action-registry.ts: assistant may not execute owner-only
    // actions) at read/low — the only risks where assistant
    // 'execute' is otherwise allowed, so this rule is the sole
    // reason for refusal. Deleting the rule makes these pass
    // registration and fails this test.
    expect(() =>
      validateActionDef(
        baseDef({ risk: 'low', assistant: 'execute', actor: 'owner-only' }),
      ),
    ).toThrow(/assistant may not execute owner-only actions/);
    expect(() =>
      validateActionDef(
        baseDef({
          risk: 'read',
          confirm: 'none',
          assistant: 'execute',
          actor: 'owner-only',
        }),
      ),
    ).toThrow(/assistant may not execute owner-only actions/);
    expect(
      () =>
        new ActionRegistry([
          baseDef({ risk: 'low', assistant: 'execute', actor: 'owner-only' }),
        ]),
    ).toThrow(/assistant may not execute owner-only actions/);
    // Positive control: propose-only on owner-only low stays legal —
    // the ban is on assistant execution, not assistant involvement.
    expect(() =>
      validateActionDef(
        baseDef({
          risk: 'low',
          assistant: 'propose-only',
          actor: 'owner-only',
        }),
      ),
    ).not.toThrow();
    // duplicate ids fail
    expect(() => new ActionRegistry([baseDef({}), baseDef({})])).toThrow(
      /duplicate/,
    );
  });

  it('future/unknown actor types and any-admin high cannot be registered', () => {
    const high = {
      risk: 'high' as const,
      confirm: 'typed-phrase+preview' as const,
      preview: true,
      confirmPhrases: ['x'],
    };
    // INVARIANT (Hassan 2026-12-20): high execution is owner-only.
    // any-admin AND permission actors are both unregistrable for
    // high — a permission may only prepare (preview).
    for (const actor of ['any-admin', 'permission'] as const)
      expect(() =>
        validateActionDef(
          baseDef({ ...high, actor, permission: 'admin.backup' }),
        ),
      ).toThrow(/owner-only; permission is preparation only/);
    expect(() =>
      validateActionDef(
        baseDef({ ...high, preparePermission: 'admin.config' }),
      ),
    ).not.toThrow();
    // wildcard / bare prepare codes silently widen who may prepare
    for (const preparePermission of ['*', 'admin', 'Admin.Config', ''])
      expect(() =>
        validateActionDef(baseDef({ ...high, preparePermission })),
      ).toThrow(/preparePermission/);
    // preparePermission below high is meaningless — refuse it
    expect(() =>
      validateActionDef(baseDef({ preparePermission: 'admin.config' })),
    ).toThrow(/preparePermission/);
    // a future actor type is unknown until the executor learns it —
    // at every risk, and it never defaults to the permission branch
    for (const actor of ['assistant', 'system', 'vendor', 'owner'])
      expect(() =>
        validateActionDef(
          baseDef({ ...high, actor: actor as ActionDef['actor'] }),
        ),
      ).toThrow(/unknown actor/);
    expect(() =>
      validateActionDef(baseDef({ actor: 'assistant' as ActionDef['actor'] })),
    ).toThrow(/unknown actor/);
  });

  it('input validation is strict: unknown fields and bad shapes refuse', () => {
    const def = actionRegistry.get('provider.activate')!;
    expect(validateActionInput(def, { serviceId: 'backend' })).toEqual({
      serviceId: 'backend',
    });
    expect(() =>
      validateActionInput(def, { serviceId: 'backend', risk: 'read' }),
    ).toThrow(/غير معروفة/);
    expect(() => validateActionInput(def, {})).toThrow(/مطلوبة/);
    expect(() =>
      validateActionInput(def, { serviceId: 'Backend; DROP' }),
    ).toThrow(/شكلها/);
  });

  it('redaction removes secret values at any depth', () => {
    const out = JSON.stringify(
      redactForAudit({ secret: SECRET, nested: { apiKey: SECRET, ok: 1 } }),
    );
    expect(out).not.toContain(SECRET);
    expect(out).toContain('[redacted]');
    const scrubbed = JSON.stringify(
      redactForAudit({
        note: `Bearer ${SECRET} postgres://u:${SECRET}@host/db`,
        otp: SECRET,
        key: SECRET,
      }),
    );
    expect(scrubbed).not.toContain(SECRET);
  });
});

// --- executor harness -------------------------------------------------
interface AuditRow {
  action: string;
  details: Record<string, unknown>;
}
function makeExecutor(
  opts: {
    freshStepUp?: boolean;
    auditFails?: boolean;
    slowStatus?: boolean;
    slowActivate?: boolean;
    platformLock?: boolean | 'error';
    granted?: string[];
    sharedIdem?: Map<string, Record<string, unknown>>;
    idemDbFails?: boolean;
  } = {},
) {
  const users: Record<string, Record<string, unknown>> = {
    [OWNER_ID]: {
      id: OWNER_ID,
      role: 'admin',
      email: 'ahmed99220022@gmail.com',
      fullName: 'Ahmed',
    },
    [EMPLOYEE_ID]: {
      id: EMPLOYEE_ID,
      role: 'employee',
      email: 'emp@example.com',
      fullName: 'Employee',
      ...(opts.granted ? { customRoleId: 'preparer-role' } : {}),
    },
    [OTHER_ADMIN_ID]: {
      id: OTHER_ADMIN_ID,
      role: 'admin',
      email: 'other-admin@example.com',
      fullName: 'Other Admin',
    },
  };
  const auditRows: AuditRow[] = [];
  const idemStore = new Map<string, Record<string, unknown>>();
  const lockQueries: string[] = [];
  const ds = {
    ...(opts.platformLock !== undefined
      ? {
          createQueryRunner: () => ({
            connect: () => Promise.resolve(),
            query: (sql: string) => {
              lockQueries.push(sql);
              if (opts.platformLock === 'error')
                return Promise.reject(new Error('lock infra down'));
              return Promise.resolve(
                sql.includes('pg_try_advisory_lock')
                  ? [{ locked: opts.platformLock }]
                  : [{ unlocked: true }],
              );
            },
            release: () => Promise.resolve(),
          }),
        }
      : {}),
    query: (sql: string, params: unknown[] = []) => {
      if (sql.includes('action_idempotency_records')) {
        if (opts.idemDbFails) return Promise.reject(new Error('idem db down'));
        const store = opts.sharedIdem ?? idemStore;
        const k = `${String(params[0])}:${String(params[1])}:${String(params[2])}`;
        // One-time preview approvals share the table (action_id
        // 'preview-approval:*'): INSERT upserts/re-arms, DELETE
        // consumes atomically and RETURNs the spent row; the owner
        // may spend a preparer's approval (delegate flow).
        if (String(params[1]).startsWith('preview-approval:')) {
          if (sql.startsWith('INSERT')) {
            store.set(k, {
              fingerprint: params[3],
              status: 'completed',
              result: null,
              expired: false,
              stale: false,
            });
            return Promise.resolve([{ status: 'completed' }]);
          }
          if (sql.startsWith('DELETE')) {
            const candidates =
              params[4] === true
                ? [...store.keys()].filter((key) =>
                    key.endsWith(`:${String(params[1])}:${String(params[2])}`),
                  )
                : [k];
            for (const key of candidates) {
              const row = store.get(key);
              if (
                row &&
                row.fingerprint === params[3] &&
                row.expired !== true
              ) {
                store.delete(key);
                return Promise.resolve([{ idempotency_key: params[2] }]);
              }
            }
            return Promise.resolve([]);
          }
          return Promise.resolve([]);
        }
        if (sql.startsWith('INSERT')) {
          if (store.has(k)) return Promise.resolve([]);
          store.set(k, {
            fingerprint: params[3],
            status: 'in_progress',
            result: null,
            expired: false,
            stale: false,
          });
          return Promise.resolve([{ status: 'in_progress' }]);
        }
        if (sql.startsWith('SELECT')) {
          const row = store.get(k);
          return Promise.resolve(row ? [row] : []);
        }
        if (sql.startsWith('DELETE')) {
          const row = store.get(k);
          if (
            row &&
            (sql.includes('expires_at <= now()')
              ? row.expired === true
              : row.fingerprint === params[3] && row.status === 'in_progress')
          )
            store.delete(k);
          return Promise.resolve([]);
        }
        if (sql.startsWith('UPDATE')) {
          const row = store.get(k);
          if (!row || row.fingerprint !== params[3]) return Promise.resolve([]);
          if (sql.includes("'completed'")) {
            row.status = 'completed';
            row.result = JSON.parse(String(params[4])) as unknown;
            return Promise.resolve([{ status: 'completed' }]);
          }
          if (row.stale === true && row.status === 'in_progress') {
            row.stale = false;
            return Promise.resolve([{ status: 'in_progress' }]);
          }
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }
      return Promise.resolve([
        {
          authTimeAt:
            opts.freshStepUp === false
              ? new Date(Date.now() - 60 * 60_000)
              : new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: null,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: 'admin',
        },
      ]);
    },
    getRepository: (entity: { name?: string }) => ({
      findOne: ({ where }: { where: Record<string, string> }) => {
        if (entity?.name === 'User')
          return Promise.resolve(users[where.id] ?? null);
        if (
          entity?.name === 'RoleEntity' &&
          (where.id || where.name) &&
          opts.granted
        )
          return Promise.resolve({
            id: where.id ?? where.name,
            name: 'preparer',
            permissions: opts.granted,
          });
        return Promise.resolve(null);
      },
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
    }),
  };
  const auditRepo = {
    create: (x: AuditRow) => x,
    save: (x: AuditRow) => {
      if (opts.auditFails) return Promise.reject(new Error('audit down'));
      auditRows.push(x);
      return Promise.resolve(x);
    },
  };
  const userRepo = {
    findOne: ({ where }: { where: { id: string } }) =>
      Promise.resolve(users[where.id] ?? null),
  };
  const executor = new ActionExecutorService(
    ds as never,
    auditRepo as never,
    userRepo as never,
  );
  const calls: string[] = [];
  let draftVersion = 1;
  executor.registerHandler('provider.status', {
    execute: async () => {
      calls.push('status');
      if (opts.slowStatus) await new Promise((r) => setTimeout(r, 30));
      return { services: [] };
    },
  });
  executor.registerHandler('provider.draft.save', {
    execute: (_u, input) => {
      calls.push('draft');
      // handler result must not echo the secret back
      return Promise.resolve({
        services: [],
        provider: input.provider ?? null,
        secretPresent: !!input.secret,
      });
    },
  });
  executor.registerHandler('provider.activate', {
    preview: () =>
      Promise.resolve({
        data: { serviceId: 'backend', canActivate: true },
        state: { version: draftVersion },
      }),
    previewState: () => Promise.resolve({ version: draftVersion }),
    execute: async () => {
      calls.push('activate');
      if (opts.slowActivate) {
        await new Promise((r) => setTimeout(r, 40));
        draftVersion++; // winner changes the previewed state
      }
      return { services: [] };
    },
  });
  executor.registerHandler('provider.rollback', {
    preview: () =>
      Promise.resolve({
        data: { serviceId: 'backend', canRollback: true },
        state: { version: draftVersion },
      }),
    previewState: () => Promise.resolve({ version: draftVersion }),
    execute: () => {
      calls.push('rollback');
      return Promise.resolve({ services: [] });
    },
  });
  executor.registerHandler('backup.restore', {
    preview: () =>
      Promise.resolve({
        data: { id: BACKUP_ID, compatible: true },
        state: { backupId: BACKUP_ID, sha256: 'a'.repeat(64) },
      }),
    previewState: () =>
      Promise.resolve({ backupId: BACKUP_ID, sha256: 'a'.repeat(64) }),
    execute: () => {
      calls.push('restore');
      return Promise.resolve({ tablesRestored: 3 });
    },
  });
  const as = (id: string): AuthedUser =>
    ({ id, sid: 'sess-1' }) as unknown as AuthedUser;
  return {
    executor,
    auditRows,
    calls,
    lockQueries,
    owner: as(OWNER_ID),
    employee: as(EMPLOYEE_ID),
    otherAdmin: as(OTHER_ADMIN_ID),
    idemStore: opts.sharedIdem ?? idemStore,
    bumpDraft: () => {
      draftVersion++;
    },
  };
}

describe('action executor: unified path + server-side negatives', () => {
  it('read action executes for the owner and is audited', async () => {
    const w = makeExecutor();
    const res = await w.executor.execute(w.owner, 'provider.status', {
      input: {},
    });
    expect(res.risk).toBe('read');
    expect(w.calls).toEqual(['status']);
    expect(w.auditRows.map((r) => r.action)).toContain(
      'action.provider.status.executed',
    );
  });

  it('employee and non-owner admin are refused + audited, handler untouched', async () => {
    const w = makeExecutor();
    await expect(
      w.executor.execute(w.employee, 'provider.status', { input: {} }),
    ).rejects.toThrow(/مالك المنصة/);
    await expect(
      w.executor.execute(w.otherAdmin, 'backup.restore', {
        input: { backupId: BACKUP_ID },
        confirmText: 'استعادة',
        previewHash: 'x',
      }),
    ).rejects.toThrow(/مالك المنصة/);
    expect(w.calls).toEqual([]);
    const refused = w.auditRows.filter((r) => r.action.endsWith('.refused'));
    expect(refused.length).toBe(2);
    // catalog hides owner-only actions from non-owners entirely
    expect((await w.executor.catalog(w.employee)).actions).toEqual([]);
    expect(
      (await w.executor.catalog(w.owner)).actions.map((a) => a.id).sort(),
    ).toEqual(ACTION_DEFS.map((d) => d.id).sort());
  });

  it('client cannot lower risk or renegotiate the definition', async () => {
    const w = makeExecutor();
    await expect(
      w.executor.execute(w.owner, 'backup.restore', {
        input: { backupId: BACKUP_ID },
        confirmText: 'استعادة',
        previewHash: 'x',
        // @ts-expect-error deliberate smuggled field
        risk: 'read',
      }),
    ).rejects.toThrow(/غير مسموحة/);
    expect(w.calls).toEqual([]);
  });

  it('wrong phrase, missing preview and stale preview hash all refuse', async () => {
    const w = makeExecutor();
    const pv = await w.executor.preview(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    await expect(
      w.executor.execute(w.owner, 'provider.activate', {
        input: { serviceId: 'backend' },
        confirmText: 'غلط',
        previewHash: pv.previewHash,
      }),
    ).rejects.toThrow(/كلمة التأكيد/);
    await expect(
      w.executor.execute(w.owner, 'provider.activate', {
        input: { serviceId: 'backend' },
        confirmText: 'تفعيل',
      }),
    ).rejects.toThrow(/تعاين/);
    w.bumpDraft(); // state changed after preview
    await expect(
      w.executor.execute(w.owner, 'provider.activate', {
        input: { serviceId: 'backend' },
        confirmText: 'تفعيل',
        previewHash: pv.previewHash,
      }),
    ).rejects.toThrow(/قديمة/);
    expect(w.calls).toEqual([]);
    expect(
      w.auditRows.filter((r) => r.action.endsWith('.refused')).length,
    ).toBe(3);
  });

  it('fresh preview + phrase executes high and destructive, audited started+executed', async () => {
    const w = makeExecutor();
    const pv = await w.executor.preview(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    await w.executor.execute(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
      confirmText: 'ACTIVATE',
      previewHash: pv.previewHash,
    });
    const rp = await w.executor.preview(w.owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    const done = await w.executor.execute(w.owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
      confirmText: 'RESTORE',
      previewHash: rp.previewHash,
    });
    expect(done.risk).toBe('destructive');
    expect(w.calls).toEqual(['activate', 'restore']);
    const actions = w.auditRows.map((r) => r.action);
    expect(actions).toContain('action.provider.activate.started');
    expect(actions).toContain('action.backup.restore.started');
    expect(actions).toContain('action.backup.restore.executed');
    const started = w.auditRows.find(
      (r) => r.action === 'action.backup.restore.started',
    )!;
    expect(started.details.protection).toBe('safety-backup');
  });

  it('stale step-up refuses medium/high/destructive before the handler', async () => {
    const w = makeExecutor({ freshStepUp: false });
    await expect(
      w.executor.execute(w.owner, 'provider.draft.save', {
        input: { serviceId: 'backend', provider: 'x' },
      }),
    ).rejects.toThrow(/STEP_UP_REQUIRED/);
    expect(w.calls).toEqual([]);
  });

  it('secrets never appear in results or audit details', async () => {
    const w = makeExecutor();
    const res = await w.executor.execute(w.owner, 'provider.draft.save', {
      input: { serviceId: 'backend', provider: 'x', secret: SECRET },
    });
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(JSON.stringify(w.auditRows)).not.toContain(SECRET);
    expect(JSON.stringify(w.auditRows)).toContain('[redacted]');
  });

  it('draft account/link values never land in audit rows, owner result intact', async () => {
    const w = makeExecutor();
    const values = {
      provider: 'ProviderXYZ',
      link: 'https://link-xyz.example.com',
      accountId: 'acct-xyz-123',
      accountEmail: 'acct-xyz@example.com',
      accountMobile: '01099998888',
    };
    const res = await w.executor.execute(w.owner, 'provider.draft.save', {
      input: { serviceId: 'backend', ...values, secret: SECRET },
    });
    const auditJson = JSON.stringify(w.auditRows);
    for (const v of [...Object.values(values), SECRET])
      expect(auditJson).not.toContain(v);
    // result redaction stays secret-only: the owner page still works
    expect(JSON.stringify(res)).toContain(values.provider);
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('medium is pre-audited started+executed and audit failure fails closed', async () => {
    const w = makeExecutor();
    await w.executor.execute(w.owner, 'provider.draft.save', {
      input: { serviceId: 'backend', provider: 'x', secret: SECRET },
    });
    const actions = w.auditRows.map((r) => r.action);
    expect(actions).toEqual([
      'action.provider.draft.save.started',
      'action.provider.draft.save.executed',
    ]);
    expect(JSON.stringify(w.auditRows)).not.toContain(SECRET);
    const failing = makeExecutor({ auditFails: true });
    await expect(
      failing.executor.execute(failing.owner, 'provider.draft.save', {
        input: { serviceId: 'backend', provider: 'x' },
      }),
    ).rejects.toThrow();
    expect(failing.calls).toEqual([]);
  });

  it('idempotency key rejects bad shape and reuse with different input', async () => {
    const w = makeExecutor();
    await expect(
      w.executor.execute(w.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'x'.repeat(129),
      }),
    ).rejects.toThrow(/مفتاح التكرار/);
    expect(w.calls).toEqual([]);
  });

  it('unregistered action id is a 404, never a fallback path', async () => {
    const w = makeExecutor();
    await expect(
      w.executor.execute(w.owner, 'provider.nonexistent', {
        input: { serviceId: 'ai' },
      }),
    ).rejects.toThrow(/مش مسجل/);
  });

  it('concurrent retry with same idempotency key executes handler once', async () => {
    const w = makeExecutor({ slowStatus: true });
    const env = { input: {}, idempotencyKey: 'retry-1' };
    const [a, b] = await Promise.all([
      w.executor.execute(w.owner, 'provider.status', env),
      w.executor.execute(w.owner, 'provider.status', env),
    ]);
    expect(w.calls).toEqual(['status']);
    expect(a.result).toEqual(b.result);
    // sequential retry also replays from cache, handler still once
    await w.executor.execute(w.owner, 'provider.status', env);
    expect(w.calls).toEqual(['status']);
    // both replays (in-flight join + cache) are audited, never silent
    expect(
      w.auditRows.filter((r) => r.action.endsWith('.replayed')),
    ).toHaveLength(2);
  });

  it('audit failure before a high action fails closed, handler untouched', async () => {
    const w = makeExecutor({ auditFails: true });
    const hash = previewHash(
      'provider.activate',
      { serviceId: 'backend' },
      { version: 1 },
    );
    await expect(
      w.executor.execute(w.owner, 'provider.activate', {
        input: { serviceId: 'backend' },
        confirmText: 'تفعيل',
        previewHash: hash,
      }),
    ).rejects.toThrow();
    expect(w.calls).not.toContain('activate');
  });

  it('runtime actor floors fail closed even if a def bypassed validation', async () => {
    // Hand-built registry (cast past validateActionDef): a future
    // actor type and any-admin high must authorise nobody.
    for (const actor of ['assistant', 'any-admin']) {
      const w = makeExecutor();
      const def = baseDef({
        id: 'test.future',
        risk: 'high',
        actor: actor as ActionDef['actor'],
        confirm: 'typed-phrase+preview',
        preview: true,
        confirmPhrases: ['x'],
      });
      w.executor.registry = {
        get: (id: string) => (id === def.id ? def : undefined),
        list: () => [def],
      } as never;
      let ran = false;
      w.executor.registerHandler('test.future', {
        previewState: () => Promise.resolve({}),
        execute: () => {
          ran = true;
          return Promise.resolve({});
        },
      });
      await expect(
        w.executor.execute(w.otherAdmin, 'test.future', {
          input: {},
          confirmText: 'x',
          previewHash: previewHash('test.future', {}, {}),
        }),
      ).rejects.toThrow(/مش معروف|مالك المنصة/);
      expect(ran).toBe(false);
    }
  });

  it('permission prepares high but never executes it (owner-only invariant)', async () => {
    const w = makeExecutor({ granted: ['admin.config', 'admin.backup'] });
    // preparer may preview high + destructive, marked canExecute=false
    const pv = await w.executor.preview(w.employee, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    expect(pv.canExecute).toBe(false);
    const rp = await w.executor.preview(w.employee, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    expect(rp.canExecute).toBe(false);
    const previewAudit = w.auditRows.filter((r) =>
      r.action.endsWith('.preview'),
    );
    expect(previewAudit).toHaveLength(2);
    expect(previewAudit.every((r) => r.details.actorKind === 'preparer')).toBe(
      true,
    );
    // catalog shows them prepare-only, nothing else
    const cat = await w.executor.catalog(w.employee);
    expect(cat.actions.map((a) => a.id).sort()).toEqual([
      'backup.restore',
      'provider.activate',
      'provider.rollback',
    ]);
    expect(cat.actions.every((a) => a.canExecute === false)).toBe(true);
    // execution refused even with fresh hash + correct phrase, audited
    await expect(
      w.executor.execute(w.employee, 'provider.activate', {
        input: { serviceId: 'backend' },
        confirmText: 'تفعيل',
        previewHash: pv.previewHash,
      }),
    ).rejects.toThrow(/تحضير ومعاينة بس/);
    await expect(
      w.executor.execute(w.employee, 'backup.restore', {
        input: { backupId: BACKUP_ID },
        confirmText: 'استعادة',
        previewHash: rp.previewHash,
      }),
    ).rejects.toThrow(/تحضير ومعاينة بس/);
    expect(w.calls).toEqual([]);
    const refused = w.auditRows.filter((r) => r.action.endsWith('.refused'));
    expect(refused).toHaveLength(2);
    expect(refused.every((r) => r.details.ownerOnlyInvariant === true)).toBe(
      true,
    );
    // the owner can still execute from the preparer's preview hash
    await w.executor.execute(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
      confirmText: 'تفعيل',
      previewHash: pv.previewHash,
    });
    expect(w.calls).toEqual(['activate']);
  });

  it('wildcard admin and ungranted employee cannot even prepare high', async () => {
    const w = makeExecutor();
    // other admin holds '*' — not an explicit prepare grant
    await expect(
      w.executor.preview(w.otherAdmin, 'provider.activate', {
        input: { serviceId: 'backend' },
      }),
    ).rejects.toThrow(/مالك المنصة/);
    await expect(
      w.executor.preview(w.employee, 'provider.activate', {
        input: { serviceId: 'backend' },
      }),
    ).rejects.toThrow(/مالك المنصة/);
    expect(w.calls).toEqual([]);
    expect(
      w.auditRows.filter((r) => r.action.endsWith('.refused')),
    ).toHaveLength(2);
  });

  it('smuggled high permission-actor def still executes owner-only', async () => {
    const w = makeExecutor({ granted: ['admin.config'] });
    const def = baseDef({
      id: 'test.smuggled',
      risk: 'high',
      actor: 'permission',
      permission: 'admin.config',
      confirm: 'typed-phrase+preview',
      preview: true,
      confirmPhrases: ['x'],
    });
    w.executor.registry = {
      get: (id: string) => (id === def.id ? def : undefined),
      list: () => [def],
    } as never;
    let ran = 0;
    w.executor.registerHandler('test.smuggled', {
      preview: () => Promise.resolve({ data: {}, state: {} }),
      previewState: () => Promise.resolve({}),
      execute: () => {
        ran++;
        return Promise.resolve({});
      },
    });
    const pv = await w.executor.preview(w.employee, 'test.smuggled', {
      input: {},
    });
    expect(pv.canExecute).toBe(false);
    await expect(
      w.executor.execute(w.employee, 'test.smuggled', {
        input: {},
        confirmText: 'x',
        previewHash: pv.previewHash,
      }),
    ).rejects.toThrow(/تحضير ومعاينة بس/);
    expect(ran).toBe(0);
    await w.executor.execute(w.owner, 'test.smuggled', {
      input: {},
      confirmText: 'x',
      previewHash: pv.previewHash,
    });
    expect(ran).toBe(1);
  });

  it('concurrent executes with the same previewHash run the handler once', async () => {
    const w = makeExecutor({ slowActivate: true });
    const pv = await w.executor.preview(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    const env = {
      input: { serviceId: 'backend' },
      confirmText: 'تفعيل',
      previewHash: pv.previewHash,
    };
    const settled = await Promise.allSettled([
      w.executor.execute(w.owner, 'provider.activate', env),
      w.executor.execute(w.owner, 'provider.activate', env),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const loser = settled.find((s) => s.status === 'rejected')!;
    expect(String(loser.reason)).toMatch(/شغال|قديمة/);
    expect(w.calls).toEqual(['activate']);
    // lock was released: a fresh preview executes normally after
    const pv2 = await w.executor.preview(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    await w.executor.execute(w.owner, 'provider.activate', {
      ...env,
      previewHash: pv2.previewHash,
    });
    expect(w.calls).toEqual(['activate', 'activate']);
  });

  it('a medium write cannot interleave a high action critical section', async () => {
    const w = makeExecutor({ slowActivate: true });
    const pv = await w.executor.preview(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    const running = w.executor.execute(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
      confirmText: 'تفعيل',
      previewHash: pv.previewHash,
    });
    // draft.save would change the very state the hash was checked
    // against; it must 409 instead of slipping in mid-execute.
    while (!w.calls.includes('activate'))
      await new Promise((r) => setTimeout(r, 1));
    await expect(
      w.executor.execute(w.owner, 'provider.draft.save', {
        input: { serviceId: 'backend', provider: 'x' },
      }),
    ).rejects.toThrow(/شغال/);
    await running;
    expect(w.calls).toEqual(['activate']);
  });

  it('platform lock held elsewhere (or lock infra down) fails closed', async () => {
    for (const platformLock of [false, 'error'] as const) {
      const w = makeExecutor({ platformLock });
      const hash = previewHash(
        'provider.activate',
        { serviceId: 'backend' },
        { version: 1 },
      );
      await expect(
        w.executor.execute(w.owner, 'provider.activate', {
          input: { serviceId: 'backend' },
          confirmText: 'تفعيل',
          previewHash: hash,
        }),
      ).rejects.toThrow();
      expect(w.calls).toEqual([]);
      expect(
        w.lockQueries.some((q) => q.includes('pg_try_advisory_lock')),
      ).toBe(true);
    }
    // lock won: execution proceeds and the session lock is released
    const w = makeExecutor({ platformLock: true });
    const pv = await w.executor.preview(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    await w.executor.execute(w.owner, 'provider.activate', {
      input: { serviceId: 'backend' },
      confirmText: 'تفعيل',
      previewHash: pv.previewHash,
    });
    expect(w.calls).toEqual(['activate']);
    expect(w.lockQueries.some((q) => q.includes('pg_advisory_unlock'))).toBe(
      true,
    );
  });
});

describe('admin route classification gate', () => {
  const tool = join(__dirname, '..', '..', 'tools', 'route-inventory.mjs');
  const inv = JSON.parse(
    execFileSync('node', [tool, '--format', 'json'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }),
  ) as {
    routes: Array<{
      method: string;
      path: string;
      permissions: string[];
    }>;
  };
  const adminRoutes = inv.routes.filter(
    (r) =>
      r.path.startsWith('/admin') ||
      r.permissions.some((p) => p.startsWith('admin.')) ||
      // Destructive legacy route outside /admin/*, inventoried
      // explicitly so it cannot escape classification by path,
      // plus its bound-preview preparation read.
      (r.method === 'DELETE' && r.path === '/vendors/:id') ||
      (r.method === 'GET' && r.path === '/vendors/:id/delete-preview'),
  );

  it('every admin route is classified; no stale or duplicate entries', () => {
    const key = (m: string, p: string) => `${m} ${p}`;
    const classified = ADMIN_ROUTE_CLASSIFICATION.map((c) =>
      key(c.method, c.path),
    );
    expect(new Set(classified).size).toBe(classified.length);
    // A new admin route fails here until it is registered as an action
    // or explicitly classified with justification in the same commit.
    expect(classified.sort()).toEqual(
      adminRoutes.map((r) => key(r.method, r.path)).sort(),
    );
  });

  it('legacy entries carry risk + written justification; registry routes are the unified three', () => {
    const inventoried = new Map(
      adminRoutes.map((r) => [
        `${r.method} ${r.path}`,
        r.permissions[0] ?? null,
      ]),
    );
    for (const c of ADMIN_ROUTE_CLASSIFICATION) {
      expect(c.justification.length).toBeGreaterThan(40);
      // permission is the exact inventoried decorator (null = the
      // service/guard check named in the justification, never invented)
      expect(c.permission).toBe(inventoried.get(`${c.method} ${c.path}`));
      if (c.kind === 'legacy') {
        expect(c.risk).toBeDefined();
        // inventory never enables a legacy route through the registry
        expect(c.status).toBe('legacy-pending-migration');
        expect(c.enabled).toBe(false);
        // no blanket protection claims: legacy justifications must not
        // assert step-up/phrase/audit protections wholesale
        expect(c.justification).not.toContain('protections unchanged');
        expect(c.justification).not.toContain('step-up/audit unchanged');
      } else {
        expect(c.status).toBe('registry-enabled');
        expect(c.enabled).toBe(true);
        expect(c.permission).toBeNull();
      }
    }
    // the three destructive legacy routes state their real gaps
    const byKey = new Map(
      ADMIN_ROUTE_CLASSIFICATION.map((c) => [`${c.method} ${c.path}`, c]),
    );
    expect(byKey.get('POST /admin/reset')?.justification).toContain(
      'fingerprint-bound reset-preview',
    );
    // P0 (2026-12-21): execution owner-only in the backend, storage
    // step-up + fail-closed pre-audit, typed phrase + bound preview.
    expect(byKey.get('DELETE /admin/storage/*path')?.justification).toContain(
      'fail-closed pre-audit before deletion',
    );
    expect(byKey.get('DELETE /admin/users/:id')?.justification).toContain(
      'true owner-only in the backend',
    );
    expect(byKey.get('DELETE /vendors/:id')?.justification).toContain(
      'true owner-only in the backend',
    );
    for (const key of [
      'POST /admin/reset',
      'DELETE /admin/storage/*path',
      'DELETE /admin/users/:id',
      'DELETE /vendors/:id',
    ]) {
      expect(byKey.get(key)?.risk).toBe('destructive');
      expect(byKey.get(key)?.enabled).toBe(false);
    }
    expect(
      ADMIN_ROUTE_CLASSIFICATION.filter((c) => c.kind === 'registry')
        .map((c) => `${c.method} ${c.path}`)
        .sort(),
    ).toEqual([
      'GET /admin/actions',
      'POST /admin/actions/:id/execute',
      'POST /admin/actions/:id/preview',
    ]);
    // migrated legacy routes are gone — no bypass around the registry
    const paths = ADMIN_ROUTE_CLASSIFICATION.map(
      (c) => `${c.method} ${c.path}`,
    );
    for (const gone of [
      'GET /admin/expansion-center/status',
      'POST /admin/expansion-center/draft',
      'POST /admin/expansion-center/activate',
      'POST /admin/expansion-center/rollback',
      'POST /admin/expansion-center/account',
      'POST /admin/expansion-center/test',
      'POST /admin/expansion-center/freeze',
      'GET /admin/backups/:id/restore-preview',
      'POST /admin/backups/:id/restore',
    ])
      expect(paths).not.toContain(gone);
  });
});

describe('frontend wiring pins', () => {
  const html = readFileSync(
    join(__dirname, '..', '..', '..', 'frontend', 'index.html'),
    'utf8',
  );
  it('the eight migrated actions call the unified registry path', () => {
    for (const id of [
      'provider.status',
      'provider.draft.save',
      'provider.activate',
      'provider.rollback',
      'provider.account.save',
      'provider.test',
      'provider.freeze',
      'backup.restore',
    ])
      expect(html).toContain(`'${id}'`);
    expect(html).toContain('/admin/actions/');
    for (const gone of [
      '/admin/expansion-center/status',
      '/admin/expansion-center/draft',
      '/admin/expansion-center/activate',
      '/admin/expansion-center/rollback',
      '/admin/expansion-center/account',
      '/admin/expansion-center/test',
      '/admin/expansion-center/freeze',
      'restore-preview',
    ])
      expect(html).not.toContain(gone);
  });
});

describe('migration: eight actions through the unified path (real provider service)', () => {
  it('status → draft(secret) → test → activate → rollback → restore', async () => {
    const configRows = new Map<string, { key: string; value: unknown }>();
    const auditRows: AuditRow[] = [];
    const ownerRow = {
      id: OWNER_ID,
      role: 'admin',
      email: 'ahmed99220022@gmail.com',
      fullName: 'Ahmed',
    };
    const ds = {
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'admin',
          },
        ]),
      getRepository: () => ({
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
      }),
      transaction: (fn: (mgr: unknown) => Promise<unknown>) =>
        fn({
          query: (sql: string, params: unknown[] = []) => {
            if (sql.includes('FROM app_config')) {
              const row = configRows.get(String(params[0]));
              return Promise.resolve(
                row ? [{ id: row.key, value: row.value }] : [],
              );
            }
            return Promise.resolve([]);
          },
          getRepository: () => ({
            update: (where: { id: string }, patch: { value: unknown }) => {
              const row = configRows.get(where.id);
              if (row) row.value = patch.value;
              return Promise.resolve({ affected: row ? 1 : 0 });
            },
            create: (v: { key: string; value: unknown }) => v,
            save: (v: { key: string; value: unknown }) => {
              configRows.set(v.key, v);
              return Promise.resolve(v);
            },
          }),
        }),
    };
    const auditRepo = {
      create: (x: AuditRow) => x,
      save: (x: AuditRow) => {
        auditRows.push(x);
        return Promise.resolve(x);
      },
    };
    const expansion = new ExpansionCenterService(
      {
        // mock repo (cast at end)
        findOne: ({ where }: { where: { key: string } }) =>
          Promise.resolve(configRows.get(where.key) ?? null),
        create: (v: { key: string; value: unknown }) => v,
        save: (v: { key: string; value: unknown }) => {
          configRows.set(v.key, v);
          return Promise.resolve(v);
        },
      } as never,
      auditRepo as never,
      { findOne: () => Promise.resolve(ownerRow) } as never,
      ds as never,
      () => Promise.resolve({ status: 200, body: '{"status":"ok"}' }),
    );
    const restoreCalls: string[] = [];
    const restore = {
      preview: () => Promise.resolve({ id: BACKUP_ID, compatible: true }),
      previewState: () =>
        Promise.resolve({
          backupId: BACKUP_ID,
          sha256: 'b'.repeat(64),
          status: 'ready',
          sizeBytes: 10,
        }),
      execute: () => {
        restoreCalls.push('restore');
        return Promise.resolve({ tablesRestored: 1 });
      },
    };
    const executor = new ActionExecutorService(
      ds as never,
      auditRepo as never,
      { findOne: () => Promise.resolve(ownerRow) } as never,
    );
    new ActionRegistryModule(
      executor,
      expansion,
      restore as never,
    ).onModuleInit();
    const owner = { id: OWNER_ID, sid: 's1' } as unknown as AuthedUser;

    const status = await executor.execute(owner, 'provider.status', {
      input: {},
    });
    expect(
      (status.result as { services: unknown[] }).services.length,
    ).toBeGreaterThan(20);

    const prevKey = process.env.CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY;
    process.env.CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(
      32,
      7,
    ).toString('base64');
    try {
      const draft = await executor.execute(owner, 'provider.draft.save', {
        input: {
          serviceId: 'backend',
          provider: 'Render',
          link: 'https://api.example.com',
          secret: SECRET,
        },
      });
      expect(JSON.stringify(draft)).not.toContain(SECRET);
      expect(JSON.stringify(auditRows)).not.toContain(SECRET);
    } finally {
      if (prevKey === undefined)
        delete process.env.CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY;
      else process.env.CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY = prevKey;
    }
    // Adv 2026-12-22 follow-up: account/test/freeze migrated into
    // the registry contract — no legacy expansion-center routes.
    const acct = await executor.execute(owner, 'provider.account.save', {
      input: {
        serviceId: 'maps',
        accountEmail: 'maps-acct@example.com',
        accountMobile: '+201111111111',
        clearAccount: false,
      },
    });
    expect(JSON.stringify(acct.result)).toContain('maps-acct@example.com');
    // Account identity never lands in audit rows (redactInput).
    expect(JSON.stringify(auditRows)).not.toContain('maps-acct@example.com');
    expect(JSON.stringify(auditRows)).not.toContain('201111111111');
    const cleared = await executor.execute(owner, 'provider.account.save', {
      input: {
        serviceId: 'maps',
        accountEmail: '',
        accountMobile: '',
        clearAccount: true,
      },
    });
    expect(
      (
        cleared.result as {
          services: Array<{ id: string; accountEmail: string | null }>;
        }
      ).services.find((x) => x.id === 'maps')!.accountEmail,
    ).toBeNull();
    const frozen = await executor.execute(owner, 'provider.freeze', {
      input: { serviceId: 'maps', frozen: true },
    });
    expect(
      (
        frozen.result as {
          services: Array<{ id: string; frozen?: boolean }>;
        }
      ).services.find((x) => x.id === 'maps')!.frozen,
    ).toBe(true);
    const unfrozen = await executor.execute(owner, 'provider.freeze', {
      input: { serviceId: 'maps', frozen: false },
    });
    expect(
      (
        unfrozen.result as {
          services: Array<{ id: string; frozen?: boolean }>;
        }
      ).services.find((x) => x.id === 'maps')!.frozen,
    ).toBe(false);
    // Registry test route still gates activation by fingerprint.
    const tested = await executor.execute(owner, 'provider.test', {
      input: { serviceId: 'backend' },
    });
    expect((tested.result as { testOk: boolean }).testOk).toBe(true);

    const pv = await executor.preview(owner, 'provider.activate', {
      input: { serviceId: 'backend' },
    });
    expect((pv.preview as { canActivate: boolean }).canActivate).toBe(true);
    const activated = await executor.execute(owner, 'provider.activate', {
      input: { serviceId: 'backend' },
      confirmText: 'تفعيل',
      previewHash: pv.previewHash,
    });
    const svcAfter = (
      activated.result as {
        services: Array<{ id: string; currentProvider: string }>;
      }
    ).services.find((s) => s.id === 'backend')!;
    expect(svcAfter.currentProvider).toBe('Render');

    const rb = await executor.preview(owner, 'provider.rollback', {
      input: { serviceId: 'backend' },
    });
    const rolled = await executor.execute(owner, 'provider.rollback', {
      input: { serviceId: 'backend' },
      confirmText: 'رجوع',
      previewHash: rb.previewHash,
    });
    expect(
      (
        rolled.result as {
          services: Array<{ id: string; currentProvider: string }>;
        }
      ).services.find((s) => s.id === 'backend')!.currentProvider,
    ).toBe('Railway');

    const rp = await executor.preview(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    await executor.execute(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
      confirmText: 'استعادة',
      previewHash: rp.previewHash,
    });
    expect(restoreCalls).toEqual(['restore']);
  });
});

describe('action executor: durable idempotency + refusal audit (Hassan P0)', () => {
  const key = (ownerId: string, k: string) => `${ownerId}:provider.status:${k}`;

  it('durable replay crosses executor instances, handler runs once, replay audited', async () => {
    const shared = new Map<string, Record<string, unknown>>();
    const a = makeExecutor({ sharedIdem: shared });
    const env = { input: {}, idempotencyKey: 'durable-1' };
    const first = await a.executor.execute(a.owner, 'provider.status', env);
    // A second process/replica: fresh executor, same DB records.
    const b = makeExecutor({ sharedIdem: shared });
    const replay = await b.executor.execute(b.owner, 'provider.status', env);
    expect(replay.result).toEqual(first.result);
    expect(b.calls).toEqual([]);
    expect(b.auditRows.map((r) => r.action)).toContain(
      'action.provider.status.replayed',
    );
  });

  it('durable fingerprint mismatch and fresh in-progress refuse, handler untouched', async () => {
    const shared = new Map<string, Record<string, unknown>>();
    shared.set(key(OWNER_ID, 'k-mismatch'), {
      fingerprint: 'f'.repeat(64),
      status: 'completed',
      result: { services: [] },
      expired: false,
      stale: false,
    });
    const w = makeExecutor({ sharedIdem: shared });
    await expect(
      w.executor.execute(w.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'k-mismatch',
      }),
    ).rejects.toThrow(/مدخلات مختلفة/);
    shared.set(key(OWNER_ID, 'k-busy'), {
      fingerprint: previewHash('provider.status', {}, { previewHash: null }),
      status: 'in_progress',
      result: null,
      expired: false,
      stale: false,
    });
    await expect(
      w.executor.execute(w.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'k-busy',
      }),
    ).rejects.toThrow(/لسه شغال/);
    expect(w.calls).toEqual([]);
  });

  it('stale in-progress lease is taken over by CAS; expired record re-claims', async () => {
    const shared = new Map<string, Record<string, unknown>>();
    const fp = previewHash('provider.status', {}, { previewHash: null });
    shared.set(key(OWNER_ID, 'k-stale'), {
      fingerprint: fp,
      status: 'in_progress',
      result: null,
      expired: false,
      stale: true,
    });
    shared.set(key(OWNER_ID, 'k-expired'), {
      fingerprint: fp,
      status: 'completed',
      result: { services: ['old'] },
      expired: true,
      stale: false,
    });
    const w = makeExecutor({ sharedIdem: shared });
    await w.executor.execute(w.owner, 'provider.status', {
      input: {},
      idempotencyKey: 'k-stale',
    });
    const fresh = await w.executor.execute(w.owner, 'provider.status', {
      input: {},
      idempotencyKey: 'k-expired',
    });
    expect(fresh.result).toEqual({ services: [] });
    expect(w.calls).toEqual(['status', 'status']);
  });

  it('same key with a different previewHash conflicts, never replays', async () => {
    const shared = new Map<string, Record<string, unknown>>();
    shared.set(key(OWNER_ID, 'k-preview'), {
      fingerprint: previewHash('provider.status', {}, { previewHash: 'a' }),
      status: 'completed',
      result: { services: ['old'] },
      expired: false,
      stale: false,
    });
    const w = makeExecutor({ sharedIdem: shared });
    await expect(
      w.executor.execute(w.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'k-preview',
        previewHash: 'b',
      }),
    ).rejects.toThrow(/مدخلات مختلفة/);
    expect(w.calls).toEqual([]);
  });

  it('replay-audit double failure is counted, replay still returns cached', async () => {
    const shared = new Map<string, Record<string, unknown>>();
    shared.set(key(OWNER_ID, 'k-replay-audit'), {
      fingerprint: previewHash('provider.status', {}, { previewHash: null }),
      status: 'completed',
      result: { services: [] },
      expired: false,
      stale: false,
    });
    const w = makeExecutor({ sharedIdem: shared, auditFails: true });
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const replay = await w.executor.execute(w.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'k-replay-audit',
      });
      expect(replay.result).toEqual({ services: [] });
    } finally {
      spy.mockRestore();
    }
    expect(w.executor.replayAuditFailures).toBe(1);
    expect(w.calls).toEqual([]);
  });

  it('typed phrase is re-proved before any replay is handed back', async () => {
    const w = makeExecutor();
    const def = baseDef({
      id: 'test.idempotent',
      risk: 'medium',
      stepUp: false,
      confirm: 'typed-phrase',
      confirmPhrases: ['تمام'],
      idempotent: true,
    });
    w.executor.registry = {
      get: (id: string) => (id === def.id ? def : undefined),
      list: () => [def],
    } as never;
    let ran = 0;
    w.executor.registerHandler('test.idempotent', {
      execute: () => Promise.resolve({ ran: ++ran }),
    });
    const env = { input: {}, idempotencyKey: 'k-phrase', confirmText: 'تمام' };
    await w.executor.execute(w.owner, 'test.idempotent', env);
    // Same key, wrong phrase: refused before replay, handler not re-run.
    await expect(
      w.executor.execute(w.owner, 'test.idempotent', {
        ...env,
        confirmText: 'غلط',
      }),
    ).rejects.toThrow(/كلمة التأكيد/);
    const replay = await w.executor.execute(w.owner, 'test.idempotent', env);
    expect(replay.result).toEqual({ ran: 1 });
    expect(ran).toBe(1);
  });

  it('idempotency DB failure fails closed, handler untouched', async () => {
    const w = makeExecutor({ idemDbFails: true });
    await expect(
      w.executor.execute(w.owner, 'provider.status', {
        input: {},
        idempotencyKey: 'k-down',
      }),
    ).rejects.toThrow(/فحص مفتاح التكرار فشل/);
    expect(w.calls).toEqual([]);
  });

  it('unregistered action probe is refused AND audited', async () => {
    const w = makeExecutor();
    await expect(
      w.executor.execute(w.owner, 'provider.nonexistent', {
        input: { serviceId: 'ai' },
      }),
    ).rejects.toThrow(/مش مسجل/);
    const refused = w.auditRows.filter(
      (r) => r.action === 'action.unknown.refused',
    );
    expect(refused).toHaveLength(1);
    expect(w.calls).toEqual([]);
  });

  it('refusal stands when refusal-audit write fails twice, hole is counted', async () => {
    const w = makeExecutor({ auditFails: true });
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      await expect(
        w.executor.execute(w.employee, 'provider.status', { input: {} }),
      ).rejects.toThrow(/مالك المنصة/);
    } finally {
      spy.mockRestore();
    }
    expect(w.executor.refusalAuditFailures).toBe(1);
    expect(w.calls).toEqual([]);
  });
});
