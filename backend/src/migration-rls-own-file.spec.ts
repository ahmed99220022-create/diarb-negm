// Task D regression (2026-12-14): AGENTS.md rule — every new table
// enables RLS in its own migration. Static audit of every chained
// migration file: each CREATE TABLE must enable RLS in the same file
// (explicit ALTER TABLE ... ENABLE ROW LEVEL SECURITY, or a dynamic
// same-file FOREACH sweep that names the table in its ARRAY[...] and
// enables RLS through that same loop variable). The only exceptions
// are the 4 legacy tables created before the rule in already-applied,
// checksum-immutable files; those must stay covered by the
// taskd-legacy-tables-rls.sql chain file (adv8 P2-6: chain
// position ~46 of 107 -- NOT immediately before the sweep any
// more; the chain-end deny-all sweep 59 + convergent re-assert
// remain the backstop).
// Editing an applied file to
// add RLS would break its recorded checksum (run-all.sh fails
// closed), so the allowlist below is exact and must never grow: a
// new table without same-file RLS fails this spec.
//
// Guard hardening (2026-12-22, synthetic-verified): the old regex
// guard false-passed on (1) a fake ENABLE inside a /* */ block
// comment, (2) the table name as a string literal anywhere in the
// file plus an ENABLE for a different table, (3) an ENABLE inside a
// string literal or an IF false branch, (4) CREATE UNLOGGED TABLE
// (never detected), (5) CREATE<spaces/newline>TABLE (never
// detected), and (6) non-public schemas / quoted hyphenated names
// (parsed as the wrong table). None of those shapes exist in the
// current chain; the lexer below closes them without weakening the
// Round 2 (2026-12-22, independent 68-case probe: 26 false-PASS
// remained): coverage is now positional/final-state (enable before
// create, DISABLE after enable, DROP+recreate, ROLLBACK, late array
// assignment never count), dotted literals under %I never split into
// schema.table, %I.%I schema slot must be a literal, search_path and
// TEMP shadowing fail closed, DO LANGUAGE / EXECUTE-literal /
// function-body / FOREIGN creates are detected, more dead branches
// (NOT (true), WHILE NOT true, CASE WHEN false, empty FOR range,
// EXCEPTION handler, after RETURN/EXIT) are stripped, %s/SLICE
// dynamic enables only cover runtime-valid names, and the array
// assignment capture bug (DECLARE/BEGIN/IF prefix) is fixed.
// legitimate shapes (explicit ALTER, FOREACH ARRAY[...] +
// EXECUTE format('ALTER TABLE public.%I ENABLE ...', t), TEMP
// tables exempt). Static only: this proves nothing about a live DB.
import { readFileSync } from 'fs';
import { join } from 'path';
import { auditMigrationSql } from './migration-rls-guard';

const MIGRATIONS = join(__dirname, '..', 'migrations');

const LEGACY_ALLOWLIST = new Map<string, string>([
  ['r2-forms-coupons.sql:coupons', 'coupons'],
  [
    'r35-receipt-partial-unique-index.sql:payment_receipts_r35_backup_20261202',
    'payment_receipts_r35_backup_20261202',
  ],
  [
    'r35-receipt-partial-unique-index.sql:bookings_r35_backup_20261202',
    'bookings_r35_backup_20261202',
  ],
  [
    'r35-receipt-partial-unique-index.sql:orders_r35_backup_20261202',
    'orders_r35_backup_20261202',
  ],
]);

function chainFiles(): string[] {
  // Adv5-backup P2-2: strip comment lines FIRST. The old regex
  // stopped at the first ')' — which sits inside a chain comment
  // (money-adv3) — so only 71 of 88 entries were ever checked,
  // incl. NOT auth-extra-phone-claims.sql (the newest table).
  const src = readFileSync(join(MIGRATIONS, 'run-all.sh'), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const files: string[] = [];
  for (const block of src.matchAll(/(?:FILES|CONVERGENT)=\(([^)]*)\)/g)) {
    files.push(
      ...[...block[1].matchAll(/([A-Za-z0-9_.-]+\.sql)/g)].map((m) => m[1]),
    );
  }
  return files;
}

describe('migration RLS in own file (AGENTS.md rule)', () => {
  it('every CREATE TABLE in a chained file enables RLS in that file (exact legacy allowlist only)', () => {
    const violations: string[] = [];
    let creates = 0;
    for (const file of chainFiles()) {
      const sql = readFileSync(join(MIGRATIONS, file), 'utf8');
      for (const create of auditMigrationSql(sql).creates) {
        creates += 1;
        if (
          !create.coverage &&
          !LEGACY_ALLOWLIST.has(`${file}:${create.label}`)
        ) {
          violations.push(`${file}:${create.label}`);
        }
      }
    }
    expect(creates).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('chain extraction reaches the tail (adv5-backup P2-2 regression)', () => {
    const files = chainFiles();
    // The entries after the old truncation point must be present,
    // and every .sql named on its own line in run-all.sh must be
    // extracted (no silent tail loss ever again).
    for (const tail of [
      'auth-extra-phone-claims.sql',
      'action-idempotency.sql',
      'capacity-extra-indexes.sql',
      'rls-deny-all-tables.sql',
    ]) {
      expect(files).toContain(tail);
    }
    const src = readFileSync(join(MIGRATIONS, 'run-all.sh'), 'utf8');
    const named = [...src.matchAll(/^\s+([A-Za-z0-9_.-]+\.sql)\s*$/gm)].map(
      (m) => m[1],
    );
    for (const name of named) expect(files).toContain(name);
    expect(files.length).toBeGreaterThanOrEqual(named.length);
  });

  it('legacy allowlist tables are covered by taskd-legacy-tables-rls.sql in the chain', () => {
    expect(chainFiles()).toContain('taskd-legacy-tables-rls.sql');
    const fix = readFileSync(
      join(MIGRATIONS, 'taskd-legacy-tables-rls.sql'),
      'utf8',
    );
    expect(fix).toMatch(/ENABLE ROW LEVEL SECURITY/);
    for (const table of LEGACY_ALLOWLIST.values()) {
      expect(fix).toContain(`'${table}'`);
    }
  });

  // Synthetic in-memory guard cases (2026-12-22 hardening). Each entry:
  // [name, sql, expected uncovered creates, expected detected creates].
  // The first block is legitimate shapes that must keep passing; the
  // second is the six documented false-PASS shapes and their variants,
  // which must now be caught as uncovered creates.
  const synthetic: Array<[string, string, number, number]> = [
    [
      'V1 explicit plain',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V2 explicit public+quoted',
      `CREATE TABLE IF NOT EXISTS public."foo" (id int); ALTER TABLE public.foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V3 foreach array+format %I',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['foo','bar'] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      0,
      1,
    ],
    ['V4 temp exempt', `CREATE TEMP TABLE foo (id int);`, 0, 0],
    [
      'V5 temporary+local temp exempt',
      `CREATE TEMPORARY TABLE foo (id int); CREATE LOCAL TEMP TABLE bar (id int);`,
      0,
      0,
    ],
    [
      'V6 alter if exists',
      `CREATE TABLE foo (id int); ALTER TABLE IF EXISTS public.foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V7 execute literal alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN EXECUTE 'ALTER TABLE foo ENABLE ROW LEVEL SECURITY'; END $$;`,
      0,
      1,
    ],
    [
      'V8 private schema matched',
      `CREATE TABLE private.foo (id int); ALTER TABLE private.foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V9 hyphen quoted matched',
      `CREATE TABLE "foo-bar" (id int); ALTER TABLE "foo-bar" ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V10 foreach hyphen',
      `CREATE TABLE "foo-bar" (id int); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['foo-bar'] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      0,
      1,
    ],
    [
      'V11 if true alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN IF true THEN ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END IF; END $$;`,
      0,
      1,
    ],
    [
      'V12 block-comment fake create',
      `/* CREATE TABLE ghost (id int); */ CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V13 string fake create',
      `SELECT 'CREATE TABLE ghost (id int)'; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V14 double-space create covered',
      `CREATE  TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V15 unlogged covered',
      `CREATE UNLOGGED TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V16 nested block comment + real',
      `CREATE TABLE foo (id int); /* outer /* ALTER TABLE foo ENABLE ROW LEVEL SECURITY; */ still comment */ ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'V17 if false else real',
      `CREATE TABLE foo (id int); DO $$ BEGIN IF false THEN RAISE NOTICE 'x'; ELSE ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END IF; END $$;`,
      0,
      1,
    ],
    [
      'V18 create newline covered',
      'CREATE\nTABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;',
      0,
      1,
    ],
    [
      'I1 block-comment fake enable (case1)',
      `CREATE TABLE foo (id int); /* ALTER TABLE foo ENABLE ROW LEVEL SECURITY; */`,
      1,
      1,
    ],
    [
      'I2 literal elsewhere + enable other (case2)',
      `CREATE TABLE foo (id int); INSERT INTO cfg VALUES ('foo'); ALTER TABLE other ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'I3a alter in string (case3)',
      `CREATE TABLE foo (id int); SELECT 'ALTER TABLE foo ENABLE ROW LEVEL SECURITY';`,
      1,
      1,
    ],
    [
      'I3b if false alter (case3)',
      `CREATE TABLE foo (id int); DO $$ BEGIN IF false THEN ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END IF; END $$;`,
      1,
      1,
    ],
    [
      'I3c if false foreach',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text; BEGIN IF false THEN FOREACH t IN ARRAY ARRAY['foo'] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END IF; END $$;`,
      1,
      1,
    ],
    ['I4 unlogged no rls (case4)', `CREATE UNLOGGED TABLE foo (id int);`, 1, 1],
    [
      'I5a double-space create no rls (case5)',
      `CREATE  TABLE foo (id int);`,
      1,
      1,
    ],
    ['I5b newline create no rls (case5)', 'CREATE\nTABLE foo (id int);', 1, 1],
    [
      'I6a private create public enable (case6)',
      `CREATE TABLE private.foo (id int); ALTER TABLE public.foo ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'I6b hyphen create plain-foo enable (case6)',
      `CREATE TABLE "foo-bar" (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'I6c private create alter private (case6)',
      `CREATE TABLE private.foo (id int); ALTER TABLE private ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'I7 foreach revoke-only + enable other',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['foo'] LOOP EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t); END LOOP; END $$; ALTER TABLE other ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'I8 foreach other + literal foo',
      `CREATE TABLE foo (id int); INSERT INTO cfg VALUES ('foo'); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['other'] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'I9 line-comment fake enable',
      `CREATE TABLE foo (id int); -- ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    ['I10 no rls at all', `CREATE TABLE foo (id int);`, 1, 1],
    [
      'I11 foreach wrong var in execute',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text; u text := 'other'; BEGIN FOREACH t IN ARRAY ARRAY['foo'] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', u); END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'I12 dollar-string fake enable',
      `CREATE TABLE foo (id int); SELECT $$ALTER TABLE foo ENABLE ROW LEVEL SECURITY$$;`,
      1,
      1,
    ],
    [
      'I13 while false alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN WHILE false LOOP ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'I14 nested block-comment fake enable',
      `CREATE TABLE foo (id int); /* outer /* inner */ ALTER TABLE foo ENABLE ROW LEVEL SECURITY; */`,
      1,
      1,
    ],
    // Round 2: independent-probe false-PASS classes (N-series).
    [
      'N13 enable before create',
      `ALTER TABLE IF EXISTS foo ENABLE ROW LEVEL SECURITY; CREATE TABLE foo (id int);`,
      1,
      1,
    ],
    [
      'N14 enable then disable',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; ALTER TABLE foo DISABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'N15 drop and recreate',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; DROP TABLE foo; CREATE TABLE foo (id int);`,
      1,
      2,
    ],
    [
      'N29 enable rolled back',
      `CREATE TABLE foo (id int); BEGIN; ALTER TABLE foo ENABLE ROW LEVEL SECURITY; ROLLBACK;`,
      1,
      1,
    ],
    [
      'N16 temp shadow',
      `CREATE TEMP TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; CREATE TABLE public.foo (id int);`,
      1,
      1,
    ],
    [
      'N17 search_path private',
      `SET search_path TO private; CREATE TABLE foo (id int); ALTER TABLE public.foo ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'N19 schema slot literal private',
      `CREATE TABLE public.foo (id int); DO $$ DECLARE t text := 'foo'; BEGIN EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', 'private', t); END $$;`,
      1,
      1,
    ],
    [
      'N19b schema slot variable unknown',
      `CREATE TABLE public.foo (id int); DO $$ DECLARE t text := 'foo'; s text := 'public'; BEGIN EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', s, t); END $$;`,
      1,
      1,
    ],
    [
      'N20 dotted literal in array',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['public.foo'] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'N22 dotted literal arg',
      `CREATE TABLE foo (id int); DO $$ BEGIN EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', 'public.foo'); END $$;`,
      1,
      1,
    ],
    [
      'N62 dotted literal unqualified slot',
      `CREATE TABLE private.foo (id int); DO $$ BEGIN EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', 'private.foo'); END $$;`,
      1,
      1,
    ],
    ['N10 non-ascii create detected', `CREATE TABLE جدول (id int);`, 1, 1],
    [
      'N08 do language create',
      `DO LANGUAGE plpgsql $$ BEGIN CREATE TABLE foo (id int); END $$;`,
      1,
      1,
    ],
    [
      'N09 execute literal create',
      `DO $$ BEGIN EXECUTE 'CREATE TABLE foo (id int)'; END $$;`,
      1,
      1,
    ],
    [
      'N33 function body create',
      `CREATE FUNCTION make_foo() RETURNS void AS $$ BEGIN CREATE TABLE foo (id int); END $$ LANGUAGE plpgsql; SELECT make_foo();`,
      1,
      1,
    ],
    [
      'N12 foreign table fail-closed',
      `CREATE FOREIGN TABLE foo (id int) SERVER s;`,
      1,
      1,
    ],
    [
      'N23 if not (true) alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN IF NOT (true) THEN ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END IF; END $$;`,
      1,
      1,
    ],
    [
      'N24 while not true alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN WHILE NOT true LOOP ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'N25 case when false alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN CASE WHEN false THEN ALTER TABLE foo ENABLE ROW LEVEL SECURITY; ELSE NULL; END CASE; END $$;`,
      1,
      1,
    ],
    [
      'N27 empty for range alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN FOR i IN 1..0 LOOP ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'N28 exception handler alter',
      `CREATE TABLE foo (id int); DO $$ BEGIN PERFORM 1; EXCEPTION WHEN OTHERS THEN ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END $$;`,
      1,
      1,
    ],
    [
      'N50 alter after return',
      `CREATE TABLE foo (id int); DO $$ BEGIN RETURN; ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END $$;`,
      1,
      1,
    ],
    [
      'N32 percent-s hyphen name',
      `CREATE TABLE "foo-bar" (id int); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['foo-bar'] LOOP EXECUTE format('ALTER TABLE public.%s ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'N63 foreach slice',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text[]; BEGIN FOREACH t SLICE 1 IN ARRAY ARRAY[['foo']] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      1,
      1,
    ],
    [
      'N30 late array assignment',
      `CREATE TABLE foo (id int); DO $$ DECLARE arr text[] := ARRAY['other']; t text; BEGIN FOREACH t IN ARRAY arr LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; arr := ARRAY['foo']; END $$;`,
      1,
      1,
    ],
    // Round 2 legitimate shapes that must keep passing.
    [
      'W1 declare array var foreach',
      `CREATE TABLE foo (id int); DO $$ DECLARE arr text[] := ARRAY['foo']; t text; BEGIN FOREACH t IN ARRAY arr LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      0,
      1,
    ],
    [
      'W2 begin array assign foreach',
      `CREATE TABLE foo (id int); DO $$ DECLARE arr text[]; t text; BEGIN arr := ARRAY['foo']; FOREACH t IN ARRAY arr LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`,
      0,
      1,
    ],
    [
      'W3 do language enable',
      `CREATE TABLE foo (id int); DO LANGUAGE plpgsql $$ BEGIN ALTER TABLE foo ENABLE ROW LEVEL SECURITY; END $$;`,
      0,
      1,
    ],
    [
      'W4 schema slot literal public',
      `CREATE TABLE foo (id int); DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['foo'] LOOP EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', 'public', t); END LOOP; END $$;`,
      0,
      1,
    ],
    [
      'W5 recreate then enable',
      `CREATE TABLE foo (id int); DROP TABLE foo; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      2,
    ],
    [
      'W6 qualified enable despite temp',
      `CREATE TEMP TABLE foo (id int); CREATE TABLE public.foo (id int); ALTER TABLE public.foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    // Rebuild 2026-12-23: later shapes that broke the old guard.
    [
      'R1 permissive policy to anon after enable',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON foo FOR ALL TO anon USING (true) WITH CHECK (true);`,
      1,
      1,
    ],
    [
      'R2 policy without TO means PUBLIC',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON foo USING (true);`,
      1,
      1,
    ],
    [
      'R3 deny policy explicit passes',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; CREATE POLICY deny_anon_authenticated ON foo FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);`,
      0,
      1,
    ],
    [
      'R4 grant to anon after enable',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT ALL ON foo TO anon;`,
      1,
      1,
    ],
    [
      'R5 grant to anon then revoke passes',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT ALL ON foo TO anon, authenticated; REVOKE ALL ON foo FROM anon; REVOKE ALL ON foo FROM authenticated;`,
      0,
      1,
    ],
    [
      'R6 grant to service_role passes',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT ALL ON foo TO service_role;`,
      0,
      1,
    ],
    [
      'R7 execute format create literal arg uncovered',
      `DO $$ BEGIN EXECUTE format('CREATE TABLE %I (id int)', 'foo'); END $$;`,
      1,
      1,
    ],
    [
      'R8 execute format create literal arg then enable',
      `DO $$ BEGIN EXECUTE format('CREATE TABLE public.%I (id int)', 'foo'); END $$; ALTER TABLE public.foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'R9 execute format create variable fails closed',
      `DO $$ DECLARE t text := 'foo'; BEGIN EXECUTE format('CREATE TABLE public.%I (id int)', t); END $$;`,
      1,
      1,
    ],
    [
      'R10 execute concat create literal uncovered',
      `DO $$ BEGIN EXECUTE 'CREATE TABLE ' || 'foo' || ' (id int)'; END $$;`,
      1,
      1,
    ],
    [
      'R11 materialized view fails closed',
      `CREATE MATERIALIZED VIEW foo AS SELECT * FROM users;`,
      1,
      1,
    ],
    [
      'R12 temp view exempt',
      `CREATE TEMP VIEW foo AS SELECT 1;`,
      0,
      0,
    ],
    [
      'R13 owner to anon after enable',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; ALTER TABLE foo OWNER TO anon;`,
      1,
      1,
    ],
    [
      'R14 multi-action enable then disable',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'R15 multi-action disable then enable',
      `CREATE TABLE foo (id int); ALTER TABLE foo DISABLE ROW LEVEL SECURITY, ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'R16 default privileges grant to anon',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon;`,
      1,
      1,
    ],
    [
      'R17 dynamic disable after enable',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; DO $$ BEGIN EXECUTE 'ALTER TABLE foo DISABLE ROW LEVEL SECURITY'; END $$;`,
      1,
      1,
    ],
    [
      'R18 permissive policy then drop policy passes',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON foo FOR ALL TO anon USING (true); DROP POLICY p ON foo;`,
      0,
      1,
    ],
    [
      'R19 grant on all tables to authenticated',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;`,
      1,
      1,
    ],
    [
      'R20 comment create-table prose invents no table',
      `-- CREATE TABLE IF NOT EXISTS is then a no-op\nCREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    // Lost-delta re-apply: default privileges BEFORE create count,
    // partial REVOKE is not a full cure, GROUP roles are not dropped.
    [
      'R21 default privileges grant BEFORE create is inherited',
      `ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
    [
      'R22 default grant before create, default revoke before create passes',
      `ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon; ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM anon; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      0,
      1,
    ],
    [
      'R23 default grant before create, default revoke AFTER create does not cure inheritance',
      `ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM anon;`,
      1,
      1,
    ],
    [
      'R24 default grant before create, table revoke after create cures',
      `ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; REVOKE ALL ON foo FROM anon;`,
      0,
      1,
    ],
    [
      'R25 partial revoke after grant all is not a cure',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT ALL ON foo TO anon; REVOKE SELECT ON foo FROM anon;`,
      1,
      1,
    ],
    [
      'R26 revoke list covering grant list cures (union across statements)',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT SELECT, INSERT ON foo TO anon; REVOKE SELECT ON foo FROM anon; REVOKE INSERT ON foo FROM anon;`,
      0,
      1,
    ],
    [
      'R27 partial revoke of grant list is not a cure',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT SELECT, INSERT ON foo TO anon; REVOKE SELECT ON foo FROM anon;`,
      1,
      1,
    ],
    [
      'R28 revoke grant option only is not a cure',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT SELECT ON foo TO anon; REVOKE GRANT OPTION FOR SELECT ON foo FROM anon;`,
      1,
      1,
    ],
    [
      'R29 grant to GROUP anon counts',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT ALL ON foo TO GROUP anon;`,
      1,
      1,
    ],
    [
      'R30 policy to GROUP anon counts',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON foo FOR ALL TO GROUP anon USING (true) WITH CHECK (true);`,
      1,
      1,
    ],
    [
      'R31 grant to GROUP anon then revoke from GROUP anon passes',
      `CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY; GRANT ALL ON foo TO GROUP anon; REVOKE ALL ON foo FROM GROUP anon;`,
      0,
      1,
    ],
    [
      'R32 default privileges grant to GROUP anon before create counts',
      `ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO GROUP anon; CREATE TABLE foo (id int); ALTER TABLE foo ENABLE ROW LEVEL SECURITY;`,
      1,
      1,
    ],
  ];

  it.each(synthetic)(
    'synthetic guard case %s',
    (_name, sql, expectedUncovered, expectedCreates) => {
      const audit = auditMigrationSql(sql);
      expect(audit.creates.length).toBe(expectedCreates);
      expect(audit.creates.filter((c) => !c.coverage).length).toBe(
        expectedUncovered,
      );
    },
  );
});
