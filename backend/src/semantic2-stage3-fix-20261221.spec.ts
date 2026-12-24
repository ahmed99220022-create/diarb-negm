// Semantic stage3 check-2 fixes (2026-12-21, snapshot 95bb5d84,
// P0=0 / P1=2 / P2=2): P1-1 vendor_recruiter_history +
// scheduler_fencing_tokens restore classification with an
// every-table classification gate, P1-2 safe column-signature
// tolerance for older backups, P2-1 wallet double-reversal DB
// link. (P2-2 DTO/frontend drift gate lives in
// semantic2-dto-frontend-20261221.spec.ts.) Pure functions +
// file contents + mocked tx only, no DB connection: real-PG
// restore/reversal behaviour is NOT RUN here.
import * as fs from 'fs';
import * as path from 'path';
import { CommerceService } from './commerce/commerce.module';
import {
  EXCLUDED_TABLES,
  EXCLUDED_TABLE_REASONS,
} from './backup/backup.service';
import {
  RESTORE_CLEAR_TABLES,
  RESTORE_OPTIONAL_TABLES,
  RESTORE_PRESERVE_TABLES,
  restoreCheckConstraintProblems,
  restoreCompatibilityProblems,
  restoreToleratedColumns,
  restoreUniqueConstraintProblems,
  type RestoreColumn,
  type RestoreDoc,
} from './backup/backup-restore';

const BACKEND = path.join(__dirname, '..');
const read = (p: string) => fs.readFileSync(p, 'utf8');
const src = (p: string) => read(path.join(__dirname, p));
const mig = (p: string) => read(path.join(BACKEND, 'migrations', p));

const idCol: RestoreColumn = { name: 'id', type: 'uuid', nullable: false };
function docWith(
  tables: Array<{ name: string; columns: RestoreColumn[] }>,
): RestoreDoc {
  return {
    manifest: { tables },
    tables: Object.fromEntries(tables.map((t) => [t.name, []])),
  } as unknown as RestoreDoc;
}

describe('semantic2 P1-1 optional tables + classification gate', () => {
  it('both coverage-service tables are optional, nothing else', () => {
    for (const t of ['vendor_recruiter_history', 'scheduler_fencing_tokens']) {
      expect(RESTORE_OPTIONAL_TABLES).toContain(t);
      expect(RESTORE_PRESERVE_TABLES).not.toContain(t);
      expect(EXCLUDED_TABLES).not.toContain(t);
      expect(RESTORE_CLEAR_TABLES).not.toContain(t);
    }
  });

  it('a backup predating both tables is compatible; other gaps reject', () => {
    const doc = docWith([{ name: 'users', columns: [idCol] }]);
    const current = new Map<string, RestoreColumn[]>([
      ['users', [idCol]],
      ['vendor_recruiter_history', [idCol]],
      [
        'scheduler_fencing_tokens',
        [{ name: 'name', type: 'character varying' }],
      ],
      ['booking_waitlist', [idCol]],
      ['job_application_attempts', [idCol]],
    ]);
    expect(restoreCompatibilityProblems(doc, current)).toEqual([]);
    const withOrders = new Map([...current, ['orders', [idCol]]]);
    expect(restoreCompatibilityProblems(doc, withOrders).join(' ')).toMatch(
      /orders in current schema but not in backup/,
    );
  });

  it('preview warns (ar+en) current rows of both tables are preserved', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain(
      'current vendor_recruiter_history rows are preserved',
    );
    expect(restore).toContain('vendor_recruiter_history) فمش موجود فيها');
    expect(restore).toContain('fencing stays monotonic');
    expect(restore).toContain('scheduler_fencing_tokens) فمش موجود فيها');
  });

  // The structural lesson of P1-1 (twice now): a new table that
  // nobody classified silently makes every older backup
  // unrestorable. Every entity table and every CREATE TABLE in
  // the migration chain must land in exactly one bucket:
  // EXCLUDED (not in backups), PRESERVE (never replaced),
  // OPTIONAL (absent from older backups, current rows kept), or
  // NORMAL below (backed up + replaced; pinned explicitly so a
  // new table FAILS this spec until a human classifies it).
  const NON_ENTITY_TABLES = [
    'action_idempotency_records',
    'ad_campaigns_estate_fee_archive',
    'app_config_archive',
    'audit_chain_anchor',
    'audit_chain_head',
    'audit_log_backup_20261220_premigration',
    'bookings_r35_backup_20261202',
    // Adv8-backup P2-4: 'departments' removed — it IS an entity
    // table (multi-line @Entity) and NORMAL below; listing it
    // here too hid the overlap inside the known Set.
    'estate_fee_archive_manifest',
    'notifications_dedupe_archive',
    'orders_r35_backup_20261202',
    'payment_receipts_r35_backup_20261202',
    'schema_migrations',
  ];
  const KNOWN_VIEWS: string[] = [];
  const NORMAL_TABLES = [
    'ad_campaigns',
    'ad_campaigns_estate_fee_archive',
    'ad_payments',
    'addresses',
    'ai_product_image_variants',
    'app_config',
    'app_config_archive',
    'banners',
    'bookable_resources',
    'bookings',
    'bookings_r35_backup_20261202',
    'budget_alerts',
    'budgets',
    'card_gateway_checkout_sessions',
    'card_gateway_disputes',
    'card_gateway_refunds',
    'card_gateway_webhook_events',
    'categories',
    'commission_statements',
    'company_tasks',
    'content_translations',
    'coupons',
    'couriers',
    'deliveries',
    'delivery_companies',
    'delivery_company_payments',
    'delivery_company_rate_history',
    'delivery_fee_matrix',
    'delivery_fees',
    'departments',
    'employee_activity',
    'employee_commission_payments',
    'employee_commission_rates',
    'employees',
    'estate_fee_archive_manifest',
    'expense_categories',
    'favorites',
    'hall_pricing',
    'job_applications',
    'jobs',
    'news_items',
    'notifications',
    'option_toggles',
    'order_items',
    'order_messages',
    'order_status_history',
    'orders',
    'orders_r35_backup_20261202',
    'partial_offers',
    'payment_confirmations',
    'payment_receipts',
    'payment_receipts_r35_backup_20261202',
    'payment_reference_claims',
    'plan_price_history',
    'platform_costs',
    'points_ledger_entries',
    'products',
    'push_subscriptions',
    'receivable_alerts',
    'recurring_expense_generations',
    'recurring_expense_rules',
    'recurring_order_drafts',
    'recurring_orders',
    'recurring_reminder_alerts',
    'refund_requests',
    'reviews',
    'roles',
    'seeker_profiles',
    'service_request_quotes',
    'service_requests',
    'settlement_lines',
    'settlements',
    'stock_watchers',
    'subscription_payment_receipts',
    'subscription_payments',
    'subscription_plans',
    'subscriptions',
    'support_tickets',
    'ticket_internal_notes',
    'ticket_replies',
    'user_reports',
    'users',
    'vendor_team_invitations',
    'vendor_team_members',
    'vendor_terms_history',
    'vendor_verifications',
    'vendor_violations',
    'vendors',
    'verification_documents',
    'viewing_hours',
    'viewing_requests',
    'wallet_ledger',
  ];

  it('every table is classified exactly once; no list typos/dupes', () => {
    // Adv7-backup P2-4: the old gate was blind to multi-line /
    // options-bearing @Entity(...), nested migration dirs,
    // UNLOGGED/TEMP/TABLE AS/PARTITION shapes, views, and DDL
    // embedded in TS/tools. All are scanned now; a new shape
    // fails here until a human classifies it.
    const entityTables = [
      ...src('entities.ts').matchAll(
        /@Entity\(\s*(?:'([a-z0-9_]+)'|\{[^}]*?name:\s*'([a-z0-9_]+)')/g,
      ),
    ].map((m) => m[1] ?? m[2]);
    expect(new Set(entityTables).size).toBe(entityTables.length);
    expect(entityTables).toContain('departments');
    // Adv8-backup P2-4: entity ∩ non-entity must be empty — an
    // overlap (departments, before) silently hid inside the
    // known Set and weakened every count derived from it.
    expect(NON_ENTITY_TABLES.filter((t) => entityTables.includes(t))).toEqual(
      [],
    );
    expect(new Set(NON_ENTITY_TABLES).size).toBe(NON_ENTITY_TABLES.length);
    const known = new Set([...entityTables, ...NON_ENTITY_TABLES]);

    const created = new Set<string>();
    const views = new Set<string>();
    const scanSql = (sql: string) => {
      for (const m of sql.matchAll(
        /CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+|GLOBAL\s+TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?(?=\s*\(|\s+AS\b|\s+PARTITION\b|\s*;)/gi,
      )) {
        created.add(m[1].toLowerCase());
      }
      for (const m of sql.matchAll(
        /CREATE\s+(?:OR REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?/gi,
      )) {
        // Dynamic `CREATE VIEW public.${name}` in the operator
        // tool is not a concrete view.
        if (m[1].toLowerCase() !== 'public') views.add(m[1].toLowerCase());
      }
      // Partitioned parents / partitions are tables too: the
      // CREATE TABLE scan above catches the parent; PARTITION
      // OF children must be known or classified as well.
      for (const m of sql.matchAll(
        /CREATE\s+TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?[^;]*?PARTITION\s+OF/gi,
      )) {
        created.add(m[1].toLowerCase());
      }
    };
    const walk = (dir: string, exts: string[]): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory())
          return e.name === 'node_modules' ? [] : walk(full, exts);
        return exts.some((x) => e.name.endsWith(x)) ? [full] : [];
      });
    // Recursive: migrations/manual + validation included.
    for (const f of walk(path.join(BACKEND, 'migrations'), ['.sql'])) {
      scanSql(read(f));
    }
    // DDL embedded in TS/JS (audit-hash-chain, restore tool,
    // ACTION_IDEMPOTENCY_DDL, partial-restore staging DDL...).
    for (const f of [
      ...walk(path.join(BACKEND, 'src'), ['.ts']),
      ...walk(path.join(BACKEND, 'tools'), ['.js']),
    ]) {
      if (f.endsWith('.spec.ts')) continue;
      scanSql(read(f));
    }
    // Scratch tables that never exist in the app DB: the
    // orphan-scan TEMP table and the owner-restore-evidence
    // throwaway-DB fixture. Pinned by name with reason; any
    // other unknown CREATE TABLE still fails.
    const SCRATCH_TABLES = ['dbh_orphan_scan', 'wallet_tx'];
    expect(
      [...created].filter((t) => !known.has(t) && !SCRATCH_TABLES.includes(t)),
    ).toEqual([]);
    // Views are not backed up as tables; pin the known set so a
    // new view is a deliberate classification decision.
    expect([...views].sort()).toEqual(KNOWN_VIEWS);

    const buckets: Record<string, readonly string[]> = {
      excluded: EXCLUDED_TABLES,
      preserve: RESTORE_PRESERVE_TABLES,
      optional: RESTORE_OPTIONAL_TABLES,
      normal: NORMAL_TABLES,
    };
    for (const [name, list] of Object.entries(buckets)) {
      expect(new Set(list).size).toBe(list.length); // no dupes
      for (const t of list) {
        if (!known.has(t)) throw new Error(`${name} lists unknown table ${t}`);
      }
    }
    // OPTIONAL/NORMAL never overlap preserve/excluded; CLEAR is a
    // subset of PRESERVE; every known table is accounted for:
    // preserve ∪ optional ∪ normal = all (excluded ⊂ preserve
    // except the archive, which is preserve+excluded too).
    for (const t of RESTORE_OPTIONAL_TABLES) {
      expect(RESTORE_PRESERVE_TABLES).not.toContain(t);
      expect(EXCLUDED_TABLES).not.toContain(t);
      expect(NORMAL_TABLES).not.toContain(t);
    }
    for (const t of NORMAL_TABLES) {
      expect(RESTORE_PRESERVE_TABLES).not.toContain(t);
      expect(EXCLUDED_TABLES).not.toContain(t);
    }
    for (const t of RESTORE_CLEAR_TABLES) {
      expect(RESTORE_PRESERVE_TABLES).toContain(t);
    }
    const accounted = new Set([
      ...RESTORE_PRESERVE_TABLES,
      ...RESTORE_OPTIONAL_TABLES,
      ...NORMAL_TABLES,
    ]);
    expect([...known].filter((t) => !accounted.has(t))).toEqual([]);
    expect([...accounted].filter((t) => !known.has(t))).toEqual([]);
    for (const t of EXCLUDED_TABLES) {
      expect(EXCLUDED_TABLE_REASONS[t]).toBeTruthy();
      expect(RESTORE_PRESERVE_TABLES).toContain(t);
    }

    // Adv7-backup P2-4 + adv8 P2-4: no FK from a preserved
    // (non-cleared) or optional table into a replaced table —
    // TRUNCATE without CASCADE would die mid-restore while
    // this gate stayed green. Static scan of migration DDL
    // AND of the dynamic DO-block FK tuples
    // (('tbl','col','target','ON DELETE','FK_name') VALUES in
    // ultimate-db-hardening.sql), which adv8 found were the
    // gate's remaining blind spot. The execute-time FK orphan
    // check covers data, not TRUNCATE blocking.
    const fkPairs = new Set<string>();
    for (const f of walk(path.join(BACKEND, 'migrations'), ['.sql'])) {
      const sql = read(f);
      for (const m of sql.matchAll(
        /\(\s*'([a-z0-9_]+)'\s*,\s*'[A-Za-z0-9_]+'\s*,\s*'([a-z0-9_]+)'\s*,\s*'(?:CASCADE|SET NULL|SET DEFAULT|RESTRICT|NO ACTION)'\s*,\s*'FK_[A-Za-z0-9_]+'\s*\)/g,
      )) {
        fkPairs.add(`${m[1].toLowerCase()}->${m[2].toLowerCase()}`);
      }
      for (const m of sql.matchAll(
        /ALTER TABLE (?:IF EXISTS )?(?:public\.)?"?([a-z0-9_]+)"?[^;]*?REFERENCES (?:public\.)?"?([a-z0-9_]+)"?/gi,
      )) {
        fkPairs.add(`${m[1].toLowerCase()}->${m[2].toLowerCase()}`);
      }
      for (const m of sql.matchAll(
        /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s*\(([\s\S]*?)\);/gi,
      )) {
        for (const r of m[2].matchAll(
          /REFERENCES (?:public\.)?"?([a-z0-9_]+)"?/gi,
        )) {
          fkPairs.add(`${m[1].toLowerCase()}->${r[1].toLowerCase()}`);
        }
      }
    }
    const replaced = new Set(NORMAL_TABLES);
    const dangerous = [...fkPairs].filter((pair) => {
      const [from, to] = pair.split('->');
      const fromKept =
        (RESTORE_PRESERVE_TABLES.includes(from) &&
          !RESTORE_CLEAR_TABLES.includes(from)) ||
        RESTORE_OPTIONAL_TABLES.includes(from);
      return fromKept && replaced.has(to);
    });
    expect(dangerous).toEqual([]);
  });
});

describe('semantic2 P1-2 safe column-signature tolerance', () => {
  const usersOld: RestoreColumn[] = [
    idCol,
    { name: 'email', type: 'character varying' },
  ];
  const doc = () => docWith([{ name: 'users', columns: usersOld }]);

  it('added nullable / default / generated / identity columns pass + are named', () => {
    const current = new Map<string, RestoreColumn[]>([
      [
        'users',
        [
          ...usersOld,
          {
            name: 'isDemo',
            type: 'boolean',
            nullable: false,
            default: 'false',
          },
          { name: 'lat', type: 'double precision', nullable: true },
          {
            name: 'slug',
            type: 'text',
            nullable: false,
            generated: 'lower(email)',
          },
          {
            name: 'seqNo',
            type: 'bigint',
            nullable: false,
            identity: 'by_default',
          },
        ],
      ],
    ]);
    expect(restoreCompatibilityProblems(doc(), current)).toEqual([]);
    expect(restoreToleratedColumns(doc(), current)).toEqual([
      {
        table: 'users',
        column: 'isDemo',
        fill: 'default',
        expression: 'false',
      },
      { table: 'users', column: 'lat', fill: 'null', expression: null },
      {
        table: 'users',
        column: 'slug',
        fill: 'generated',
        expression: 'lower(email)',
      },
      { table: 'users', column: 'seqNo', fill: 'identity', expression: null },
    ]);
  });

  it('NOT NULL column with no fill rejects, naming table.column', () => {
    const current = new Map<string, RestoreColumn[]>([
      [
        'users',
        [...usersOld, { name: 'tenantId', type: 'uuid', nullable: false }],
      ],
    ]);
    const problems = restoreCompatibilityProblems(doc(), current);
    expect(problems.join(' ')).toMatch(
      /users column tenantId .* NOT NULL with no default .* absent from backup/,
    );
    expect(restoreToleratedColumns(doc(), current)).toEqual([]);
  });

  it('unknown backup column and type change reject explicitly', () => {
    const withExtra = docWith([
      {
        name: 'users',
        columns: [...usersOld, { name: 'legacyFlag', type: 'boolean' }],
      },
    ]);
    const current = new Map<string, RestoreColumn[]>([['users', usersOld]]);
    expect(restoreCompatibilityProblems(withExtra, current).join(' ')).toMatch(
      /users column legacyFlag in backup but not in current schema/,
    );

    // Adv7-backup P2-3: varchar -> text is a safe widening now;
    // a non-widening retype still rejects naming both types.
    const widened = new Map<string, RestoreColumn[]>([
      ['users', [idCol, { name: 'email', type: 'text', nullable: true }]],
    ]);
    expect(restoreCompatibilityProblems(doc(), widened)).toEqual([]);
    const retyped = new Map<string, RestoreColumn[]>([
      ['users', [idCol, { name: 'email', type: 'boolean', nullable: true }]],
    ]);
    expect(restoreCompatibilityProblems(doc(), retyped).join(' ')).toMatch(
      /users column email type character varying in backup != boolean/,
    );
  });

  it('column order alone no longer rejects', () => {
    const current = new Map<string, RestoreColumn[]>([
      ['users', [...usersOld].reverse()],
    ]);
    expect(restoreCompatibilityProblems(doc(), current)).toEqual([]);
  });

  it('unique/CHECK over a filled column is named unvalidated, not a false violation', () => {
    const d = docWith([{ name: 'users', columns: usersOld }]);
    d.tables.users = [
      { id: 'a', email: 'a@x' },
      { id: 'b', email: 'b@x' },
    ];
    const unique = restoreUniqueConstraintProblems(d, [
      {
        table: 'users',
        index: 'UQ_users_idempotency',
        keyColumns: ['idempotencyKey'],
        expression: null,
        predicate: '"idempotencyKey" IS NOT NULL',
        nullsNotDistinct: true,
      },
      {
        table: 'users',
        index: 'UQ_users_email',
        keyColumns: ['email'],
        expression: null,
        predicate: null,
      },
    ]);
    expect(unique.problems).toEqual([]);
    expect(unique.unvalidated).toEqual(['users.UQ_users_idempotency']);

    const check = restoreCheckConstraintProblems(d, [
      {
        table: 'users',
        constraint: 'CK_users_isDemo',
        definition: 'CHECK (("isDemo" IS NOT NULL))',
      },
    ]);
    expect(check.problems).toEqual([]);
    expect(check.unvalidated).toEqual(['users.CK_users_isDemo']);
  });

  it('currentSchema reads nullable/default; watermark hashes safety columns', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('NOT a.attnotnull AS nullable');
    expect(restore).toContain('pg_get_expr(d.adbin, d.adrelid) AS "default"');
    expect(restore).toContain('columns: expected.columns');
    expect(restore).toContain('toleratedColumns');
  });
});

describe('semantic2 P2-1 wallet double-reversal DB link', () => {
  it('migration + entity carry the unique partial link, chain-wired', () => {
    const sql = mig('semantic2-wallet-reversal-link-20261221.sql');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "reversesEntryId" uuid');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_reverses_entry"',
    );
    expect(sql).toContain(
      `WHERE "kind" = 'spend_reversal' AND "reversesEntryId" IS NOT NULL`,
    );
    expect(sql).toContain(
      'ALTER TABLE public.wallet_ledger ENABLE ROW LEVEL SECURITY',
    );
    const entities = src('entities.ts');
    expect(entities).toContain(
      "@Index('UQ_wallet_ledger_reverses_entry', ['reversesEntryId']",
    );
    expect(mig('run-all.sh')).toContain(
      'semantic2-wallet-reversal-link-20261221.sql',
    );
    expect(mig('verify-chain.sh')).toContain(
      'semantic2-wallet-reversal-link-20261221.sql',
    );
    expect(mig('README.md')).toContain(
      'semantic2-wallet-reversal-link-20261221.sql',
    );
    // FK twin in the convergent hardening file (class B).
    expect(mig('ultimate-db-hardening.sql')).toContain(
      "'wallet_ledger', 'reversesEntryId', 'wallet_ledger', 'RESTRICT', 'FK_dbh_wallet_ledger_reversesEntryId'",
    );
  });

  type Row = Record<string, unknown>;
  function makeSvc(spends: Row[], reversals: Row[]) {
    const saved: Row[] = [];
    const tx = {
      query: (): Promise<unknown[]> => Promise.resolve([]),
      find: (_e: unknown, opts: { where: { kind: string } }): Promise<Row[]> =>
        Promise.resolve(
          opts.where.kind === 'wallet_spend' ? spends : reversals,
        ),
      findOne: (): Promise<null> => Promise.resolve(null),
      create: (_e: unknown, row: Row): Row => row,
      save: (row: Row): Promise<Row> => {
        saved.push(row);
        return Promise.resolve(row);
      },
    };
    const svc = Object.create(CommerceService.prototype) as CommerceService;
    Object.assign(svc, {
      walletBalancePiasters: (): Promise<bigint> => Promise.resolve(0n),
      merchantNameOf: (): Promise<string> => Promise.resolve('vendor'),
    });
    const reverseMethod = (
      svc as unknown as {
        reverseWalletSpendTx: (
          tx: unknown,
          input: Record<string, unknown>,
        ) => Promise<number>;
      }
    ).reverseWalletSpendTx;
    const reverse = (
      txArg: unknown,
      inp: Record<string, unknown>,
    ): Promise<number> =>
      reverseMethod.call(svc, txArg, inp) as Promise<number>;
    return { tx, saved, reverse };
  }
  const input = { userId: 'u1', vendorId: 'v1', orderId: 'o1' };
  const spend = (id: string, amount: number): Row => ({
    id,
    kind: 'wallet_spend',
    amount,
    refundRequestId: 'r1',
  });

  it('two spends on one parent+request each get a linked reversal', async () => {
    const { tx, saved, reverse } = makeSvc(
      [spend('s1', -30), spend('s2', -20)],
      [],
    );
    await expect(reverse(tx, input)).resolves.toBe(50);
    expect(saved.map((r) => r.reversesEntryId)).toEqual(['s1', 's2']);
    expect(saved.every((r) => r.kind === 'spend_reversal')).toBe(true);
  });

  it('already-linked spend is skipped; a later re-spend still reverses', async () => {
    const { tx, saved, reverse } = makeSvc(
      [spend('s1', -30), spend('s2', -20)],
      [{ id: 'x1', kind: 'spend_reversal', reversesEntryId: 's1' }],
    );
    await expect(reverse(tx, input)).resolves.toBe(20);
    expect(saved.map((r) => r.reversesEntryId)).toEqual(['s2']);
  });

  it('all spends already reversed: no-op (double reversal prevented)', async () => {
    const { tx, saved, reverse } = makeSvc(
      [spend('s1', -30)],
      [{ id: 'x1', kind: 'spend_reversal', reversesEntryId: 's1' }],
    );
    await expect(reverse(tx, input)).resolves.toBe(0);
    expect(saved).toEqual([]);
  });

  it('legacy unlinked reversal stays conservative: no new reversal', async () => {
    const { tx, saved, reverse } = makeSvc(
      [spend('s1', -30), spend('s2', -20)],
      [{ id: 'x1', kind: 'spend_reversal', reversesEntryId: null, amount: 50 }],
    );
    await expect(reverse(tx, input)).resolves.toBe(0);
    expect(saved).toEqual([]);
  });
});
