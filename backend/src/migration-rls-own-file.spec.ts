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
// legitimate shapes (explicit ALTER, FOREACH ARRAY[...] +
// EXECUTE format('ALTER TABLE public.%I ENABLE ...', t), TEMP
// tables exempt). Static only: this proves nothing about a live DB.
import { readFileSync } from 'fs';
import { join } from 'path';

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

// ---------------------------------------------------------------------------
// Lexer: strip -- and /* */ (nested) comments, and replace every string
// literal (single-quoted, E/B/X/U& prefixed, dollar-quoted) with a
// placeholder '<U+E000>N<U+E001>' whose value is kept in `strings`. A DO body
// (DO $$...$$ or DO '...') is code, so it is lexed recursively and inlined;
// any other dollar-quoted / quoted body (e.g. a function body after AS, or
// a plain SELECT $$...$$) stays a string and can never fake an ENABLE.
// Quoted identifiers "..." are kept verbatim (names may contain '-').
interface Lexed {
  code: string;
  strings: string[];
}

function lexSql(sql: string): Lexed {
  const strings: string[] = [];
  let code = '';
  const pushString = (value: string): string => {
    strings.push(value);
    return `'\uE000${strings.length - 1}\uE001'`;
  };
  const inlineDoBody = (body: string): string => {
    const inner = lexSql(body);
    return (
      ' ' +
      inner.code.replace(/'\uE000(\d+)\uE001'/g, (_m, n: string) =>
        pushString(inner.strings[Number(n)]),
      ) +
      ' '
    );
  };
  const lastWord = (): string => {
    const m = code.match(/([A-Za-z]+)\s*$/);
    return m ? m[1].toUpperCase() : '';
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const nl = sql.indexOf('\n', i);
      code += ' ';
      i = nl === -1 ? sql.length : nl;
      continue;
    }
    if (two === '/*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.slice(i, i + 2) === '/*') depth += 1;
        else if (sql.slice(i, i + 2) === '*/') depth -= 1;
        i +=
          depth > 0 &&
          sql.slice(i, i + 2) !== '/*' &&
          sql.slice(i, i + 2) !== '*/'
            ? 1
            : 2;
        if (depth === 0) break;
      }
      code += ' ';
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') j += 2;
          else {
            j += 1;
            break;
          }
        } else j += 1;
      }
      code += sql.slice(i, j);
      i = j;
      continue;
    }
    // String literal, optionally E'..' / B'..' / X'..' / U&'..'.
    const prefix = /^(E|B|X|U&)'/i.exec(sql.slice(i, i + 3));
    if (ch === "'" || (prefix && !/[A-Za-z0-9_$]/.test(code.slice(-1)))) {
      const isEscape = !!prefix && /^E/i.test(prefix[1]);
      let j = i + (prefix ? prefix[0].length : 1);
      let value = '';
      while (j < sql.length) {
        const c = sql[j];
        if (isEscape && c === '\\' && j + 1 < sql.length) {
          value += sql[j + 1];
          j += 2;
        } else if (c === "'") {
          if (sql[j + 1] === "'") {
            value += "'";
            j += 2;
          } else {
            j += 1;
            break;
          }
        } else {
          value += c;
          j += 1;
        }
      }
      code += lastWord() === 'DO' ? inlineDoBody(value) : pushString(value);
      i = j;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close !== -1) {
          const value = sql.slice(i + tag[0].length, close);
          code += lastWord() === 'DO' ? inlineDoBody(value) : pushString(value);
          i = close + tag[0].length;
          continue;
        }
      }
    }
    code += ch;
    i += 1;
  }
  return { code, strings };
}

// Remove statically-dead PL/pgSQL branches so an ENABLE inside
// IF false / WHILE false can never count, while the live ELSE arm of
// IF false (and the THEN arm of IF true) still does.
function stripDeadBranches(code: string): string {
  let prev = '';
  while (prev !== code) {
    prev = code;
    code = stripOneDeadBranch(code);
  }
  return code;
}

function stripOneDeadBranch(code: string): string {
  const ifMatch =
    /\bIF\s+(?:\(\s*)?(false|true|not\s+true|not\s+false)(?:\s*\))?\s+THEN\b/i.exec(
      code,
    );
  const whileMatch = /\bWHILE\s+(?:\(\s*)?false(?:\s*\))?\s+LOOP\b/i.exec(code);
  if (whileMatch && (!ifMatch || whileMatch.index < ifMatch.index)) {
    const end = matchEndLoop(code, whileMatch.index + whileMatch[0].length);
    return end === -1
      ? code
      : code.slice(0, whileMatch.index) + ' ' + code.slice(end);
  }
  if (!ifMatch) return code;
  const cond = ifMatch[1].toLowerCase().replace(/\s+/g, ' ');
  const condTrue = cond === 'true' || cond === 'not false';
  const thenEnd = ifMatch.index + ifMatch[0].length;
  // Scan for top-level ELSIF / ELSE / END IF.
  const tokenRe =
    /\bEND\s+IF\b|\bELSIF\b[^;]*?\bTHEN\b|\bELSE\b|\bIF\b[^;]*?\bTHEN\b/gi;
  tokenRe.lastIndex = thenEnd;
  let depth = 1;
  let branchStart = -1; // start of first top-level ELSIF/ELSE token
  let branchKeywordEnd = -1;
  let isElsif = false;
  let endIfStart = -1;
  let endIfEnd = -1;
  let tok: RegExpExecArray | null;
  while ((tok = tokenRe.exec(code)) !== null) {
    const text = tok[0].toUpperCase();
    if (text.startsWith('END')) {
      depth -= 1;
      if (depth === 0) {
        endIfStart = tok.index;
        endIfEnd = tok.index + tok[0].length;
        break;
      }
    } else if (text.startsWith('ELSIF') || text === 'ELSE') {
      if (depth === 1 && branchStart === -1) {
        branchStart = tok.index;
        isElsif = text.startsWith('ELSIF');
        branchKeywordEnd = tok.index + (isElsif ? 5 : 4);
      }
    } else {
      depth += 1; // nested IF ... THEN
    }
  }
  if (endIfStart === -1) return code; // unbalanced: leave for other checks
  const before = code.slice(0, ifMatch.index);
  const after = code.slice(endIfEnd);
  if (condTrue) {
    const keepUntil = branchStart === -1 ? endIfStart : branchStart;
    return before + ' ' + code.slice(thenEnd, keepUntil) + ' ' + after;
  }
  if (branchStart === -1) return before + ' ' + after;
  if (isElsif) {
    // IF false THEN dead ELSIF cond THEN live ... -> IF cond THEN live ...
    return before + 'IF' + code.slice(branchKeywordEnd);
  }
  return before + ' ' + code.slice(branchKeywordEnd, endIfStart) + ' ' + after;
}

// Position just past the END LOOP matching a LOOP whose body starts at
// `from`, or -1 if unbalanced.
function matchEndLoop(code: string, from: number): number {
  const tokenRe = /\bEND\s+LOOP\b|\bLOOP\b/gi;
  tokenRe.lastIndex = from;
  let depth = 1;
  let tok: RegExpExecArray | null;
  while ((tok = tokenRe.exec(code)) !== null) {
    if (/^END/i.test(tok[0])) {
      depth -= 1;
      if (depth === 0) return tok.index + tok[0].length;
    } else depth += 1;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Identifier handling: quoted identifiers keep case and may contain '-';
// unquoted fold to lower case. Unqualified names default to public, so
// CREATE TABLE private.foo is NOT covered by ALTER TABLE public.foo.
const IDENT = String.raw`"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*`;
const QUALIFIED = String.raw`(${IDENT})(?:\s*\.\s*(${IDENT}))?`;

function normIdent(raw: string): string {
  return raw.startsWith('"')
    ? raw.slice(1, -1).replace(/""/g, '"')
    : raw.toLowerCase();
}

function tableKey(first: string, second?: string): string {
  return second
    ? `${normIdent(first)}.${normIdent(second)}`
    : `public.${normIdent(first)}`;
}

function literalKey(value: string, defaultSchema: string): string {
  const dot = value.indexOf('.');
  return dot === -1
    ? `${defaultSchema}.${value}`
    : `${value.slice(0, dot)}.${value.slice(dot + 1)}`;
}

export interface AuditedCreate {
  key: string; // schema.table
  label: string; // bare table for public (legacy allowlist format)
  coverage: 'explicit' | 'foreach' | null;
}

export interface MigrationAudit {
  creates: AuditedCreate[];
  tempSkipped: number;
}

interface DynamicEnable {
  varName: string;
  schema: string; // literal schema prefix, or 'public' when unqualified
  pos: number;
}

// Split a parenthesised argument list starting at the '(' index.
function splitArgs(code: string, openIdx: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = openIdx + 1;
  let inQuote = false;
  for (let i = openIdx; i < code.length; i += 1) {
    const c = code[i];
    if (inQuote) {
      if (c === '"') inQuote = false;
      continue;
    }
    if (c === '"') inQuote = true;
    else if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') {
      depth -= 1;
      if (depth === 0) {
        args.push(code.slice(start, i));
        return args;
      }
    } else if (c === ',' && depth === 1) {
      args.push(code.slice(start, i));
      start = i + 1;
    }
  }
  return args;
}

export function auditMigrationSql(rawSql: string): MigrationAudit {
  const lexed = lexSql(rawSql);
  const code = stripDeadBranches(lexed.code);
  const strings = lexed.strings;
  const placeholderValue = (arg: string): string | null => {
    const m = /^\s*'\uE000(\d+)\uE001'\s*$/.exec(arg);
    return m ? strings[Number(m[1])] : null;
  };

  const explicit = new Set<string>();
  const alterRe = new RegExp(
    String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${QUALIFIED}\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b`,
    'gi',
  );
  for (const m of code.matchAll(alterRe)) {
    explicit.add(tableKey(m[1], m[2]));
  }

  // EXECUTE '<literal ALTER ...>' and EXECUTE format('<template>', args):
  // the executed string must be the first argument; a template naming a
  // literal table is explicit coverage, a %I/%s table slot fed by a bare
  // variable is a dynamic enable bound to that variable, and a %I slot fed
  // by a string literal names that table explicitly.
  const dynamic: DynamicEnable[] = [];
  const execRe = /\bEXECUTE\b/gi;
  let execMatch: RegExpExecArray | null;
  while ((execMatch = execRe.exec(code)) !== null) {
    const stmtStart = execMatch.index + execMatch[0].length;
    let depth = 0;
    let stmtEnd = code.length;
    for (let i = stmtStart; i < code.length; i += 1) {
      if (code[i] === '(') depth += 1;
      else if (code[i] === ')') depth -= 1;
      else if (code[i] === ';' && depth <= 0) {
        stmtEnd = i;
        break;
      }
    }
    const stmt = code.slice(stmtStart, stmtEnd);
    const head = /^\s*(format\s*\()?\s*'\uE000(\d+)\uE001'/i.exec(stmt);
    if (!head) continue;
    const template = strings[Number(head[2])];
    const args = head[1]
      ? splitArgs(code, stmtStart + stmt.indexOf('('))
      : [head[0]];
    const tmpl = new RegExp(
      String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(.+?)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b`,
      'i',
    ).exec(template);
    if (tmpl) {
      const target = tmpl[1].trim();
      const literal = new RegExp(`^${QUALIFIED}$`, 'i').exec(target);
      const slot = new RegExp(
        String.raw`^(?:(${IDENT})\s*\.\s*)?%[Is]$`,
        'i',
      ).exec(target);
      const schemaSlot = /^%[Is]\s*\.\s*%[Is]$/i.test(target);
      if (literal) {
        explicit.add(tableKey(literal[1], literal[2]));
      } else if (slot || schemaSlot) {
        const schema = slot && slot[1] ? normIdent(slot[1]) : 'public';
        // %I.%I: schema comes from arg 1, table from arg 2 (unknown
        // schema: only ever matches a public create, fail-safe).
        const arg = (schemaSlot ? args[2] : args[1]) ?? '';
        const lit = placeholderValue(arg);
        if (lit !== null) explicit.add(literalKey(lit, schema));
        else if (/^\s*[A-Za-z_][A-Za-z0-9_$]*\s*$/.test(arg)) {
          dynamic.push({
            varName: arg.trim().toLowerCase(),
            schema,
            pos: execMatch.index,
          });
        }
      }
      continue;
    }
    // Concatenation form: EXECUTE 'ALTER TABLE public.' ||
    // quote_ident(t) || ' ENABLE ROW LEVEL SECURITY'.
    const joined = [...stmt.matchAll(/'\uE000(\d+)\uE001'/g)]
      .map((m) => strings[Number(m[1])])
      .join('\uE002');
    const concat = new RegExp(
      String.raw`ALTER\s+TABLE\s+(?:(${IDENT})\s*\.\s*)?\uE002`,
      'i',
    ).exec(joined);
    if (concat && /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(joined)) {
      const varMatch =
        /\bquote_ident\s*\(\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\)/i.exec(stmt) ??
        /\|\|\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\|\|/.exec(stmt);
      if (varMatch) {
        dynamic.push({
          varName: varMatch[1].toLowerCase(),
          schema: concat[1] ? normIdent(concat[1]) : 'public',
          pos: execMatch.index,
        });
      }
    }
  }

  // FOREACH var IN ARRAY ARRAY['a', ...] LOOP ... END LOOP, plus the
  // DECLARE arr text[] := ARRAY[...] / FOREACH var IN ARRAY arr form.
  // A table is foreach-covered only when its name is an element of that
  // loop's array AND the loop body dynamically enables RLS through the
  // same variable. A literal elsewhere in the file counts for nothing.
  const arrayVars = new Map<string, string[]>();
  const arrayLiteralValues = (inner: string): string[] =>
    [...inner.matchAll(/'\uE000(\d+)\uE001'/g)].map(
      (m) => strings[Number(m[1])],
    );
  const bracketInner = (openIdx: number): { inner: string; end: number } => {
    let depth = 0;
    for (let i = openIdx; i < code.length; i += 1) {
      if (code[i] === '[') depth += 1;
      else if (code[i] === ']') {
        depth -= 1;
        if (depth === 0) return { inner: code.slice(openIdx + 1, i), end: i };
      }
    }
    return { inner: '', end: code.length };
  };
  const assignRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\b[^;:=]*:=\s*ARRAY\s*\[/gi;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = assignRe.exec(code)) !== null) {
    const { inner } = bracketInner(
      assignMatch.index + assignMatch[0].length - 1,
    );
    arrayVars.set(assignMatch[1].toLowerCase(), arrayLiteralValues(inner));
  }

  const foreachCovered = new Set<string>();
  const foreachRe =
    /\bFOREACH\s+([A-Za-z_][A-Za-z0-9_$]*)\s+(?:SLICE\s+\d+\s+)?IN\s+ARRAY\s+(ARRAY\s*\[|([A-Za-z_][A-Za-z0-9_$]*))/gi;
  let foreachMatch: RegExpExecArray | null;
  while ((foreachMatch = foreachRe.exec(code)) !== null) {
    const varName = foreachMatch[1].toLowerCase();
    let names: string[];
    let afterArray: number;
    if (foreachMatch[3]) {
      names = arrayVars.get(foreachMatch[3].toLowerCase()) ?? [];
      afterArray = foreachMatch.index + foreachMatch[0].length;
    } else {
      const openIdx = foreachMatch.index + foreachMatch[0].length - 1;
      const { inner, end } = bracketInner(openIdx);
      names = arrayLiteralValues(inner);
      afterArray = end + 1;
    }
    const loopMatch = /^\s*(?:::[\w[\]]+\s*)?LOOP\b/i.exec(
      code.slice(afterArray),
    );
    if (!loopMatch) continue;
    const bodyStart = afterArray + loopMatch[0].length;
    const bodyEnd = matchEndLoop(code, bodyStart);
    if (bodyEnd === -1) continue;
    for (const enable of dynamic) {
      if (
        enable.varName === varName &&
        enable.pos >= bodyStart &&
        enable.pos < bodyEnd
      ) {
        for (const name of names) {
          foreachCovered.add(literalKey(name, enable.schema));
        }
      }
    }
  }

  const creates: AuditedCreate[] = [];
  let tempSkipped = 0;
  const createRe = new RegExp(
    String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(TEMPORARY|TEMP)\s+)?(?:(UNLOGGED)\s+)?(?:(TEMPORARY|TEMP)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
    'gi',
  );
  for (const m of code.matchAll(createRe)) {
    if (m[1] || m[3]) {
      tempSkipped += 1; // TEMP tables are session-local, exempt
      continue;
    }
    const key = tableKey(m[4], m[5]);
    const label = key.startsWith('public.') ? key.slice('public.'.length) : key;
    creates.push({
      key,
      label,
      coverage: explicit.has(key)
        ? 'explicit'
        : foreachCovered.has(key)
          ? 'foreach'
          : null,
    });
  }
  return { creates, tempSkipped };
}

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
