#!/usr/bin/env node
// Partial (selected-table) restore — Phase 5 team B foundation.
//
// Full restore (tools/restore-backup.js) is empty-target only and
// all-or-nothing by design. This tool covers the other incident
// shape: one/few tables lost or corrupted while the rest of the DB
// is alive. It NEVER writes to public/live tables. Selected tables
// are restored, from the same encrypted backup format, into a NEW
// staging schema (restore_*) inside the target DB, in ONE
// transaction, verified per-table by count + content_sha256 against
// the manifest. The operator then compares/merges staging -> live
// deliberately (documented in docs/backup-encryption-operations.md);
// there is intentionally no auto-merge and no overwrite mode.
//
// Safety contract (fail closed, zero writes on refusal):
//  - sha256 (if given), decryption (wrong key/tamper/truncation),
//    plaintext policy and manifest consistency are all checked
//    BEFORE any DB connection, reusing restore-backup.js helpers.
//  - --dry-run prints the plan and never connects to a DB.
//  - Staging schema must match ^restore_[a-z0-9_]{1,48}$ and must
//    not already exist; public/pg_* are unreachable by construction.
//  - Unknown/duplicate table names refuse. FKs are recreated only
//    when BOTH ends are selected; FKs to unselected tables, triggers
//    and exclusion constraints are skipped AND named in the report
//    (never silently dropped). RLS is enabled/forced as in the
//    manifest; a policy whose roles do not exist in the target is
//    skipped and named (RLS stays on = deny for non-owners).
//  - Any failure rolls the whole transaction back: no staging
//    schema, no partial tables, retry is clean.
// Usage:
//   PARTIAL_RESTORE_DATABASE_URL=postgres://... \
//     node tools/partial-restore.js <file.json.gz.enc> \
//       --tables orders,finance_ledger --schema restore_20261214 \
//       [--sha256 <hex>] [--allow-plaintext] [--dry-run]
'use strict';
const fs = require('fs');
const zlib = require('zlib');
const nodeCrypto = require('crypto');
const { Client } = require('pg');
const {
  loadBackupKeyFromEnv,
  encryptionRequiredFromEnv,
} = require('./lib/backup-crypto');
const {
  unwrapBackupFile,
  manifestProblems,
  denormalize,
  canonicalRow,
  parsePgTextArray,
  restoreConnectionConfig,
} = require('./restore-backup');

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function parseTableList(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('--tables must name at least one table (comma-separated)');
  }
  const names = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!names.length) throw new Error('--tables must name at least one table');
  const seen = new Set();
  for (const n of names) {
    if (seen.has(n)) throw new Error(`duplicate table in --tables: ${n}`);
    seen.add(n);
  }
  return names;
}

// Adv7-backup P2-11: staging expiry in schema COMMENT (7d);
// --cleanup-expired-staging drops only expired restore_*.
function stagingExpiryComment(now = new Date(), days = 7) {
  const expires = new Date(now.getTime() + days * 24 * 3600 * 1000);
  return `diarb-negm partial-restore staging; created_at=${now.toISOString()}; expires_at=${expires.toISOString()}`;
}
function stagingCommentExpired(comment, now = new Date()) {
  const m = /expires_at=([0-9T:.Z+-]+)/.exec(String(comment || ''));
  if (!m) return null;
  const t = Date.parse(m[1]);
  return Number.isFinite(t) ? t <= now.getTime() : null;
}
async function cleanupExpiredStaging(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i > -1 ? argv[i + 1] : null;
  };
  const url =
    process.env.PARTIAL_RESTORE_DATABASE_URL ||
    process.env.RESTORE_DATABASE_URL;
  if (!url) {
    console.error('REFUSING: PARTIAL_RESTORE_DATABASE_URL is required');
    process.exit(2);
  }
  const targetDb = (() => {
    try {
      return new URL(url).pathname.replace(/^\//, '');
    } catch {
      return '';
    }
  })();
  if (opt('--confirm-target') !== targetDb) {
    console.error(
      `REFUSING: pass --confirm-target=${targetDb} (expired restore_* staging schemas will be dropped there)`,
    );
    process.exit(2);
  }
  const client = new Client(
    restoreConnectionConfig(url, {
      allowInsecureRemote: argv.includes('--allow-insecure-remote'),
    }),
  );
  await client.connect();
  try {
    const res = await client.query(
      "SELECT n.nspname AS name, obj_description(n.oid, 'pg_namespace') AS comment FROM pg_namespace n WHERE n.nspname LIKE 'restore_%'",
    );
    const dropped = [];
    const kept = [];
    for (const row of res.rows) {
      if (!/^restore_[a-z0-9_]{1,48}$/.test(row.name)) continue;
      const expired = stagingCommentExpired(row.comment);
      if (expired === true) {
        await client.query(`DROP SCHEMA ${quoteIdent(row.name)} CASCADE`);
        dropped.push(row.name);
      } else kept.push({ schema: row.name, expired });
    }
    console.log(
      JSON.stringify({ staging_cleanup: { dropped, kept } }, null, 2),
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

function validateStagingSchema(name) {
  if (typeof name !== 'string' || !/^restore_[a-z0-9_]{1,48}$/.test(name)) {
    throw new Error(
      '--schema must match restore_[a-z0-9_]{1,48} (staging only; public/live schemas are refused)',
    );
  }
  return name;
}

/** Selected manifest tables, in manifest order. Unknown names throw
 *  (a typo must never silently restore a subset of what was asked). */
function selectTables(doc, names) {
  const byName = new Map((doc.manifest.tables || []).map((t) => [t.name, t]));
  for (const n of names) {
    if (!byName.has(n)) {
      throw new Error(
        `table ${n} is not in this backup manifest (tables: ${[...byName.keys()].join(', ')})`,
      );
    }
  }
  const wanted = new Set(names);
  return doc.manifest.tables.filter((t) => wanted.has(t.name));
}

/** Referenced table of an FK definition, e.g.
 *  FOREIGN KEY ("userId") REFERENCES users(id) / REFERENCES public."users"(id).
 *  Returns null when unparseable (caller then skips + names it). */
function fkReferencedTable(definition) {
  const m = String(definition || '').match(
    /REFERENCES\s+(?:"?([A-Za-z0-9_]+)"?\.)?"?([A-Za-z0-9_]+)"?\s*\(/i,
  );
  return m ? m[2] : null;
}

/** Plan which constraints travel with a partial restore. Pure. */
function constraintPlan(tables) {
  const selected = new Set(tables.map((t) => t.name));
  const included = [];
  const skipped = [];
  for (const t of tables) {
    for (const con of t.constraints || []) {
      if (con.kind === 'fk') {
        const ref = fkReferencedTable(con.definition);
        if (ref && selected.has(ref))
          included.push({
            table: t.name,
            name: con.name,
            kind: 'fk',
            references: ref,
          });
        else
          skipped.push({
            table: t.name,
            name: con.name,
            kind: 'fk',
            reason: `references unselected table ${ref || '(unparseable)'}`,
          });
      } else if (con.kind === 'exclusion') {
        skipped.push({
          table: t.name,
          name: con.name,
          kind: 'exclusion',
          reason:
            'exclusion constraints are not recreated in staging (recreate manually if needed)',
        });
      } else {
        included.push({ table: t.name, name: con.name, kind: con.kind });
      }
    }
    for (const trg of t.triggers || []) {
      skipped.push({
        table: t.name,
        name: String(trg).slice(0, 80),
        kind: 'trigger',
        reason:
          'triggers are not recreated in staging (side effects must not fire during recovery)',
      });
    }
  }
  return { included, skipped };
}

/** Rewrite a manifest column type / default for the staging schema:
 *  enum/domain types created in staging are qualified there, and
 *  nextval('public.<seq>') for a selected table's own sequence is
 *  pointed at the staging sequence. Anything else is left verbatim
 *  and will fail the transaction closed if it cannot resolve. */
function stagingType(type, stagingTypes, schema) {
  const t = String(type || '');
  const array = t.endsWith('[]');
  const base = array ? t.slice(0, -2) : t;
  const bare = base.replace(/^public\./, '').replace(/^"|"$/g, '');
  if (stagingTypes.has(bare)) {
    return `${quoteIdent(schema)}.${quoteIdent(bare)}${array ? '[]' : ''}`;
  }
  return t;
}
function stagingDefault(def, stagingSeqs, schema, stagingTypes = new Set()) {
  if (!def) return def;
  let out = String(def).replace(
    /nextval\('(?:public\.)?"?([A-Za-z0-9_]+)"?'(?:::regclass)?\)/g,
    (whole, seq) =>
      stagingSeqs.has(seq) ? `nextval('${schema}.${seq}'::regclass)` : whole,
  );
  // Enum/domain defaults arrive as 'paid'::order_status (or
  // ::public.order_status): the cast must name the STAGING type,
  // or Postgres rejects the column (distinct type identity).
  out = out.replace(
    /::(?:"?public"?\.)?"?([A-Za-z0-9_]+)"?(\[\])?/g,
    (whole, type, arr) =>
      stagingTypes.has(type)
        ? `::${quoteIdent(schema)}.${quoteIdent(type)}${arr || ''}`
        : whole,
  );
  return out;
}
function stagingFkDefinition(def, schema) {
  return String(def).replace(
    /REFERENCES\s+(?:"?[A-Za-z0-9_]+"?\.)?"?([A-Za-z0-9_]+)"?\s*\(/i,
    (whole, ref) => `REFERENCES ${quoteIdent(schema)}.${quoteIdent(ref)}(`,
  );
}
function stagingIndexDefinition(def, schema, table) {
  // CREATE [UNIQUE] INDEX name ON public.table USING ... (also
  // ON ONLY public."table"). Index names are schema-scoped, so the
  // manifest name is safe inside the fresh staging schema.
  return String(def).replace(
    new RegExp(`ON\\s+(ONLY\\s+)?(?:"?public"?\\.)?"?${table}"?\\b`, 'i'),
    `ON $1${quoteIdent(schema)}.${quoteIdent(table)}`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--cleanup-expired-staging'))
    return cleanupExpiredStaging(argv);
  const file = argv.find((a) => !a.startsWith('--'));
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i > -1 ? argv[i + 1] : null;
  };
  const dryRun = argv.includes('--dry-run');
  const allowPlaintext = argv.includes('--allow-plaintext');
  const expectedSha = opt('--sha256');
  if (!expectedSha && !dryRun && !argv.includes('--allow-unverified-sha')) {
    console.error(
      'REFUSING: --sha256 <recorded fingerprint> is required for a writing partial restore (or --allow-unverified-sha explicitly)',
    );
    process.exit(2);
  }
  const url =
    process.env.PARTIAL_RESTORE_DATABASE_URL ||
    process.env.RESTORE_DATABASE_URL;
  let tables;
  let schema;
  try {
    tables = parseTableList(opt('--tables'));
    schema = validateStagingSchema(opt('--schema'));
  } catch (e) {
    console.error(`error: ${e.message}`);
    console.error(
      'usage: PARTIAL_RESTORE_DATABASE_URL=... node tools/partial-restore.js <file.json.gz.enc> --tables a,b --schema restore_<name> [--sha256 <hex>] [--allow-plaintext] [--dry-run]',
    );
    process.exit(2);
  }
  if (!file || (!url && !dryRun)) {
    console.error(
      'usage: PARTIAL_RESTORE_DATABASE_URL=... node tools/partial-restore.js <file.json.gz.enc> --tables a,b --schema restore_<name> [--sha256 <hex>] [--allow-plaintext] [--dry-run]',
    );
    process.exit(2);
  }
  const buf = fs.readFileSync(file);
  const sha = nodeCrypto.createHash('sha256').update(buf).digest('hex');
  console.log(`file sha256=${sha} size=${buf.length}`);
  if (expectedSha && expectedSha !== sha) {
    console.error('SHA MISMATCH — refusing before any write');
    process.exit(1);
  }
  if (!expectedSha) {
    console.warn(
      'warning: no --sha256 — file integrity vs the recorded fingerprint not checked (dry-run or --allow-unverified-sha only)',
    );
  }
  let unwrapped;
  try {
    const key = loadBackupKeyFromEnv(process.env, { required: false });
    unwrapped = unwrapBackupFile(buf, {
      key,
      allowPlaintext,
      requireEncryption: encryptionRequiredFromEnv(process.env),
    });
  } catch (e) {
    console.error(
      `ENCRYPTION CHECK FAILED — refusing before any write: ${e.message}`,
    );
    process.exit(1);
  }
  const doc = JSON.parse(zlib.gunzipSync(unwrapped.plaintext).toString('utf8'));
  if (doc.format !== 'diarb-negm-backup' || doc.format_version !== 1) {
    console.error('unknown format:', doc.format, doc.format_version);
    process.exit(1);
  }
  const problems = manifestProblems(doc);
  if (problems.length) {
    console.error(
      'MANIFEST INCONSISTENT — refusing before any write:\n - ' +
        problems.join('\n - '),
    );
    process.exit(1);
  }
  let selected;
  try {
    selected = selectTables(doc, tables);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
  const plan = constraintPlan(selected);
  const report = {
    encrypted: unwrapped.encrypted,
    app_commit: doc.app_commit,
    backup_created_at_utc: doc.created_at_utc,
    staging_schema: schema,
    dry_run: dryRun,
    tables: selected.map((t) => ({
      name: t.name,
      row_count: t.row_count,
      content_sha256: t.content_sha256,
    })),
    rows_total_selected: selected.reduce(
      (n, t) => n + Number(t.row_count || 0),
      0,
    ),
    constraints_included: plan.included,
    constraints_skipped: plan.skipped,
  };
  if (dryRun) {
    console.log(JSON.stringify({ partial_restore_plan: report }, null, 2));
    console.log('PARTIAL RESTORE DRY-RUN OK — no DB connection, zero writes');
    return;
  }

  // Coverage-infra P2-11: same TLS policy as full restore (remote
  // target without TLS refused) + explicit target confirmation —
  // the operator must name the database they are writing staging
  // schema into.
  let connCfg;
  try {
    connCfg = restoreConnectionConfig(url, {
      allowInsecureRemote: argv.includes('--allow-insecure-remote'),
    });
  } catch (e) {
    console.error(`PARTIAL RESTORE TARGET REFUSED — ${e.message}`);
    process.exit(1);
  }
  const targetDb = (() => {
    try {
      return new URL(url).pathname.replace(/^\//, '');
    } catch {
      return '';
    }
  })();
  if (opt('--confirm-target') !== targetDb) {
    console.error(
      `REFUSING: pass --confirm-target=${targetDb} to confirm the target database (staging schema ${schema} will be created there)`,
    );
    process.exit(2);
  }
  const client = new Client(connCfg);
  await client.connect();
  try {
    const exists = await client.query(
      'SELECT 1 FROM pg_namespace WHERE nspname = $1',
      [schema],
    );
    if (exists.rows.length) {
      console.error(
        `staging schema ${schema} already exists — refusing to write into it; pick a fresh restore_* name or drop it deliberately first`,
      );
      process.exit(1);
    }
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
    await client.query(
      `REVOKE ALL ON SCHEMA ${quoteIdent(schema)} FROM PUBLIC`,
    );
    await client.query(`COMMENT ON SCHEMA ${quoteIdent(schema)} IS $1`, [
      stagingExpiryComment(),
    ]);
    const objs = doc.manifest.schema_objects || {};
    const stagingTypes = new Set();
    for (const en of objs.enums || []) {
      const labels = parsePgTextArray(en.labels, 'enum labels')
        .map((l) => `'${String(l).replace(/'/g, "''")}'`)
        .join(', ');
      await client.query(
        `CREATE TYPE ${quoteIdent(schema)}.${quoteIdent(en.name)} AS ENUM (${labels})`,
      );
      stagingTypes.add(en.name);
    }
    for (const d of objs.domains || []) {
      let sql = `CREATE DOMAIN ${quoteIdent(schema)}.${quoteIdent(d.name)} AS ${d.base_type}`;
      if (d.default) sql += ` DEFAULT ${d.default}`;
      if (d.not_null) sql += ' NOT NULL';
      await client.query(sql);
      stagingTypes.add(d.name);
    }
    const selectedNames = new Set(selected.map((t) => t.name));
    const stagingSeqs = new Map();
    for (const seq of doc.manifest.sequences || []) {
      if (!seq.owned_by || seq.owned_kind === 'identity') continue;
      const [tbl] = String(seq.owned_by).split('.');
      if (!selectedNames.has(tbl)) continue;
      const def = seq.definition || {};
      const type =
        def.data_type === 'bigint'
          ? 'bigint'
          : def.data_type === 'smallint'
            ? 'smallint'
            : 'integer';
      await client.query(
        `CREATE SEQUENCE ${quoteIdent(schema)}.${quoteIdent(seq.name)} AS ${type}
           START WITH ${Number(def.start_value) || 1}
           INCREMENT BY ${Number(def.increment) || 1}
           ${def.cycle ? 'CYCLE' : 'NO CYCLE'}`,
      );
      stagingSeqs.set(seq.name, seq);
    }
    for (const t of selected) {
      const cols = t.columns.map((c) => {
        let s = `${quoteIdent(c.name)} ${stagingType(c.type, stagingTypes, schema)}`;
        if (c.generated) s += ` GENERATED ALWAYS AS (${c.generated}) STORED`;
        else if (c.identity === 'always') s += ' GENERATED ALWAYS AS IDENTITY';
        else if (c.identity === 'by_default')
          s += ' GENERATED BY DEFAULT AS IDENTITY';
        else if (c.default)
          s += ` DEFAULT ${stagingDefault(c.default, stagingSeqs, schema, stagingTypes)}`;
        if (!c.nullable && !c.generated) s += ' NOT NULL';
        return s;
      });
      await client.query(
        `CREATE TABLE ${quoteIdent(schema)}.${quoteIdent(t.name)} (${cols.join(', ')})`,
      );
    }
    for (const [name, seq] of stagingSeqs) {
      const [tbl, col] = String(seq.owned_by).split('.');
      await client.query(
        `ALTER SEQUENCE ${quoteIdent(schema)}.${quoteIdent(name)}
           OWNED BY ${quoteIdent(schema)}.${quoteIdent(tbl)}.${quoteIdent(col)}`,
      );
    }
    for (const t of selected) {
      const rows = doc.tables[t.name] || [];
      const insertCols = t.columns.filter((c) => !c.generated);
      const hasIdentity = insertCols.some((c) => c.identity);
      const colSql = insertCols.map((c) => quoteIdent(c.name)).join(', ');
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        const values = [];
        const params = [];
        batch.forEach((row, bi) => {
          const ph = insertCols.map((c, ci) => {
            params.push(denormalize(row[c.name], c));
            return `$${bi * insertCols.length + ci + 1}`;
          });
          values.push(`(${ph.join(', ')})`);
        });
        await client.query(
          `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(t.name)} (${colSql})
           ${hasIdentity ? 'OVERRIDING SYSTEM VALUE' : ''} VALUES ${values.join(', ')}`,
          params,
        );
      }
    }
    const included = new Set(plan.included.map((c) => `${c.table}.${c.name}`));
    for (const t of selected) {
      if (t.primary_key && t.primary_key.length) {
        await client.query(
          `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(t.name)} ADD PRIMARY KEY (${t.primary_key.map(quoteIdent).join(', ')})`,
        );
      }
      for (const con of t.constraints || []) {
        if (con.kind === 'fk' || con.kind === 'exclusion') continue;
        if (!included.has(`${t.name}.${con.name}`)) continue;
        await client.query(
          `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(t.name)} ADD CONSTRAINT ${quoteIdent(con.name)} ${con.definition}`,
        );
      }
    }
    const skippedPolicies = [];
    for (const t of selected) {
      for (const con of t.constraints || []) {
        if (con.kind !== 'fk' || !included.has(`${t.name}.${con.name}`))
          continue;
        await client.query(
          `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(t.name)} ADD CONSTRAINT ${quoteIdent(con.name)} ${stagingFkDefinition(con.definition, schema)}`,
        );
      }
      for (const idx of t.indexes || []) {
        if (idx.constraint_backed) continue;
        await client.query(
          stagingIndexDefinition(idx.definition, schema, t.name),
        );
      }
      if (t.rls && t.rls.enabled) {
        await client.query(
          `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(t.name)} ENABLE ROW LEVEL SECURITY`,
        );
        if (t.rls.force) {
          await client.query(
            `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(t.name)} FORCE ROW LEVEL SECURITY`,
          );
        }
        for (const p of t.rls.policies || []) {
          const roles = parsePgTextArray(p.roles, 'policy roles');
          const missing = [];
          for (const r of roles) {
            if (r.toLowerCase() === 'public') continue;
            const rr = await client.query(
              'SELECT 1 FROM pg_roles WHERE rolname = $1',
              [r],
            );
            if (!rr.rows.length) missing.push(r);
          }
          if (missing.length) {
            skippedPolicies.push({
              table: t.name,
              policy: p.name,
              missing_roles: missing,
            });
            continue;
          }
          const cmd = String(p.cmd || 'ALL').toUpperCase();
          if (!['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(cmd)) {
            throw new Error(`manifest policy ${p.name}: invalid cmd ${p.cmd}`);
          }
          let sql = `CREATE POLICY ${quoteIdent(p.name)} ON ${quoteIdent(schema)}.${quoteIdent(t.name)} FOR ${cmd}`;
          if (roles.length) {
            sql += ` TO ${roles.map((r) => (r.toLowerCase() === 'public' ? 'PUBLIC' : quoteIdent(r))).join(', ')}`;
          }
          if (p.qual) sql += ` USING (${p.qual})`;
          if (p.with_check) sql += ` WITH CHECK (${p.with_check})`;
          await client.query(sql);
        }
      }
    }
    for (const [name, seq] of stagingSeqs) {
      if (seq.last_value === null || seq.last_value === undefined) continue;
      await client.query('SELECT setval($1::regclass, $2::bigint, $3)', [
        `${quoteIdent(schema)}.${quoteIdent(name)}`,
        seq.last_value,
        !!seq.is_called,
      ]);
    }
    for (const seq of doc.manifest.sequences || []) {
      if (seq.owned_kind !== 'identity' || !seq.owned_by) continue;
      const [tbl, col] = String(seq.owned_by).split('.');
      if (!selectedNames.has(tbl) || seq.last_value == null) continue;
      const r = await client.query(
        'SELECT pg_get_serial_sequence($1, $2) AS seq',
        [`${quoteIdent(schema)}.${quoteIdent(tbl)}`, col],
      );
      if (r.rows[0].seq) {
        await client.query('SELECT setval($1::regclass, $2::bigint, $3)', [
          r.rows[0].seq,
          seq.last_value,
          !!seq.is_called,
        ]);
      }
    }
    // Verify count + content hash per selected table, inside the tx.
    let failures = 0;
    const textTypes = new Set([
      'date',
      'timestamp without time zone',
      'time without time zone',
      'time with time zone',
      'interval',
    ]);
    for (const t of selected) {
      const order =
        t.primary_key && t.primary_key.length
          ? t.primary_key.map(quoteIdent).join(', ')
          : 'ctid';
      const selectList = t.columns
        .map((c) =>
          textTypes.has(c.type)
            ? `${quoteIdent(c.name)}::text AS ${quoteIdent(c.name)}`
            : quoteIdent(c.name),
        )
        .join(', ');
      const hash = nodeCrypto.createHash('sha256');
      let count = 0;
      for (let offset = 0; ; offset += 1000) {
        const res = await client.query(
          `SELECT ${selectList} FROM ${quoteIdent(schema)}.${quoteIdent(t.name)} ORDER BY ${order} LIMIT 1000 OFFSET $1`,
          [offset],
        );
        if (!res.rows.length) break;
        for (const row of res.rows) {
          hash.update(canonicalRow(row) + '\n');
          count++;
        }
        if (res.rows.length < 1000) break;
      }
      const digest = hash.digest('hex');
      if (count !== t.row_count || digest !== t.content_sha256) {
        failures++;
        console.error(
          `MISMATCH ${t.name}: count ${count} vs ${t.row_count}, hash ${digest.slice(0, 12)} vs ${String(t.content_sha256).slice(0, 12)}`,
        );
      }
    }
    if (failures) {
      await client.query('ROLLBACK');
      console.error(
        `partial restore verification failed for ${failures} table(s) — rolled back, no staging schema left`,
      );
      process.exit(1);
    }
    await client.query('COMMIT');
    console.log(
      JSON.stringify(
        {
          partial_restore: { ...report, skipped_policies: skippedPolicies },
        },
        null,
        2,
      ),
    );
    console.log(
      `PARTIAL RESTORE OK — ${selected.length} table(s) verified in staging schema ${schema}; public/live tables untouched, merge is a deliberate operator step`,
    );
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('partial restore failed:', e.message);
    process.exit(1);
  });
}
module.exports = {
  parseTableList,
  validateStagingSchema,
  selectTables,
  fkReferencedTable,
  constraintPlan,
  stagingType,
  stagingDefault,
  stagingFkDefinition,
  stagingIndexDefinition,
  stagingExpiryComment,
  stagingCommentExpired,
};
