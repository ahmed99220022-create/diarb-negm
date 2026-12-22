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
  const isDoContext = (): boolean =>
    /\bDO\s+(?:LANGUAGE\s+[A-Za-z_][A-Za-z0-9_$]*\s*)?$/i.test(code);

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
      code += isDoContext() ? inlineDoBody(value) : pushString(value);
      i = j;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close !== -1) {
          const value = sql.slice(i + tag[0].length, close);
          code += isDoContext() ? inlineDoBody(value) : pushString(value);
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
    code = stripDeadCaseArm(code);
    code = stripEmptyForLoop(code);
    code = stripExceptionHandler(code);
    code = stripAfterReturnExit(code);
  }
  return code;
}

// CASE WHEN false THEN dead WHEN/ELSE ... END CASE: drop the dead arm.
function stripDeadCaseArm(code: string): string {
  const m = /\bCASE\b[^;]*?\bWHEN\s+(?:false|not\s+true)\s+THEN\b/i.exec(code);
  if (!m) return code;
  const rest = code.slice(m.index + m[0].length);
  const next = /\bWHEN\b[^;]*?\bTHEN\b|\bELSE\b|\bEND\s+CASE\b/i.exec(rest);
  if (!next) return code;
  const keepFrom = m.index + m[0].length + next.index;
  // Keep CASE head up to WHEN so a live ELSE arm stays reachable text.
  const head = code
    .slice(m.index, m.index + m[0].length)
    .replace(/WHEN[\s\S]*$/i, '');
  return code.slice(0, m.index) + head + ' ' + code.slice(keepFrom);
}

// FOR i IN 1..0 LOOP dead END LOOP (empty ascending range, no REVERSE).
function stripEmptyForLoop(code: string): string {
  const m =
    /\bFOR\s+[A-Za-z_][A-Za-z0-9_$]*\s+IN\s+(\d+)\s*\.\.\s*(\d+)\s+LOOP\b/i.exec(
      code,
    );
  if (!m || Number(m[1]) <= Number(m[2])) return code;
  const end = matchEndLoop(code, m.index + m[0].length);
  return end === -1 ? code : code.slice(0, m.index) + ' ' + code.slice(end);
}

// EXCEPTION WHEN ... handler arms run only on error: an ENABLE that
// exists only there is not coverage. Strip handler to its END.
function stripExceptionHandler(code: string): string {
  const m = /\bEXCEPTION\s+WHEN\b/i.exec(code);
  if (!m) return code;
  const rest = code.slice(m.index);
  const end = /\bEND\s*;/i.exec(rest);
  if (!end) return code;
  return (
    code.slice(0, m.index) +
    ' END;' +
    code.slice(m.index + end.index + end[0].length)
  );
}

// Statements after RETURN; / EXIT; in the same block never run.
function stripAfterReturnExit(code: string): string {
  const m = /\b(?:RETURN|EXIT)\s*;/i.exec(code);
  if (!m) return code;
  const rest = code.slice(m.index + m[0].length);
  const end = /\bEND\s+(?:LOOP|IF|CASE)\b|\bEND\s*;/i.exec(rest);
  if (!end) return code;
  return (
    code.slice(0, m.index + m[0].length) +
    ' ' +
    code.slice(m.index + m[0].length + end.index)
  );
}

function stripOneDeadBranch(code: string): string {
  const ifMatch =
    /\bIF\s+(?:\(\s*)?(not\s*\(\s*(?:true|false)\s*\)|false|true|not\s+true|not\s+false)(?:\s*\))?\s+THEN\b/i.exec(
      code,
    );
  const whileMatch =
    /\bWHILE\s+(?:\(\s*)?(?:false|not\s+true|not\s*\(\s*true\s*\))(?:\s*\))?\s+LOOP\b/i.exec(
      code,
    );
  if (whileMatch && (!ifMatch || whileMatch.index < ifMatch.index)) {
    const end = matchEndLoop(code, whileMatch.index + whileMatch[0].length);
    return end === -1
      ? code
      : code.slice(0, whileMatch.index) + ' ' + code.slice(end);
  }
  if (!ifMatch) return code;
  const cond = ifMatch[1]
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\(\s*/g, '( ')
    .replace(/\s*\)/g, ' )');
  const condTrue =
    cond === 'true' || cond === 'not false' || cond === 'not ( false )';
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
const IDENT = String.raw`"(?:[^"]|"")+"|[\p{L}_][\p{L}\p{N}_$]*`;
const QUALIFIED = String.raw`(${IDENT})(?:\s*\.\s*(${IDENT}))?`;

function normIdent(raw: string): string {
  return raw.startsWith('"')
    ? raw.slice(1, -1).replace(/""/g, '"')
    : raw.toLowerCase();
}

// A name arriving as a string literal under %I / in an ARRAY is ONE
// identifier: 'public.foo' becomes public."public.foo", never
// public.foo. Splitting it was a false-PASS (probe N20-N22/N62).
function literalKey(value: string, schema: string): string {
  return `${schema}.${value}`;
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
  quoted: boolean; // %I/quote_ident; %s/raw concat only covers plain names
}

interface EnableEvent {
  key: string;
  pos: number;
  kind: 'explicit' | 'foreach';
  qualified: boolean;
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

  // search_path: unqualified names resolve to its first schema.
  // Fail closed: a non-public first entry re-homes every unqualified
  // create/enable in the file (probe N17/N18); qualified names are
  // unaffected. No chain file sets search_path today.
  let defaultSchema = 'public';
  const spMatch =
    /\bSET\s+(?:LOCAL\s+|SESSION\s+)?search_path\s*(?:TO|=)\s*([^;]+)/i.exec(
      code,
    );
  if (spMatch) {
    const first = spMatch[1]
      .split(',')[0]
      .trim()
      .replace(/^"|"$/g, '')
      .toLowerCase();
    if (first && first !== 'public' && first !== '$user') {
      defaultSchema = first;
    }
  }
  const resolveKey = (first: string, second?: string): string =>
    second
      ? `${normIdent(first)}.${normIdent(second)}`
      : `${defaultSchema}.${normIdent(first)}`;

  const enableEvents: EnableEvent[] = [];
  const alterRe = new RegExp(
    String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${QUALIFIED}\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b`,
    'giu',
  );
  for (const m of code.matchAll(alterRe)) {
    enableEvents.push({
      key: resolveKey(m[1], m[2]),
      pos: m.index,
      kind: 'explicit',
      qualified: !!m[2],
    });
  }
  // Final-state killers: DISABLE after ENABLE, DROP before recreate,
  // and ROLLBACK discarding everything since BEGIN (probe N14/N15/N29).
  const disableEvents: Array<{ key: string; pos: number }> = [];
  const disableRe = new RegExp(
    String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${QUALIFIED}\s+DISABLE\s+ROW\s+LEVEL\s+SECURITY\b`,
    'giu',
  );
  for (const m of code.matchAll(disableRe)) {
    disableEvents.push({ key: resolveKey(m[1], m[2]), pos: m.index });
  }
  const dropEvents: Array<{ key: string; pos: number }> = [];
  const dropRe = new RegExp(
    String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${QUALIFIED}`,
    'giu',
  );
  for (const m of code.matchAll(dropRe)) {
    dropEvents.push({ key: resolveKey(m[1], m[2]), pos: m.index });
  }
  const rollbackPos = [...code.matchAll(/\bROLLBACK\b/gi)].map((m) => m.index);

  // EXECUTE '<literal ALTER ...>' and EXECUTE format('<template>', args):
  // the executed string must be the first argument; a template naming a
  // literal table is explicit coverage, a %I/%s table slot fed by a bare
  // variable is a dynamic enable bound to that variable, and a %I slot fed
  // by a string literal names that table explicitly.
  const dynamic: DynamicEnable[] = [];
  const hiddenCreates: Array<{ key: string; pos: number }> = [];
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
    // EXECUTE 'CREATE TABLE foo ...' is a real create (probe N09):
    // record it at this position; it still needs a later ENABLE.
    const execCreate = new RegExp(
      String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMPORARY\s+|TEMP\s+)?(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
      'iu',
    ).exec(template);
    if (execCreate && !/\bTEMP(?:ORARY)?\b/i.test(template)) {
      hiddenCreates.push({
        key: resolveKey(execCreate[1], execCreate[2]),
        pos: execMatch.index,
      });
    }
    const args = head[1]
      ? splitArgs(code, stmtStart + stmt.indexOf('('))
      : [head[0]];
    const tmpl = new RegExp(
      String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(.+?)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b`,
      'i',
    ).exec(template);
    if (tmpl) {
      const target = tmpl[1].trim();
      const literal = new RegExp(`^${QUALIFIED}$`, 'iu').exec(target);
      const slot = new RegExp(
        String.raw`^(?:(${IDENT})\s*\.\s*)?%([Is])$`,
        'iu',
      ).exec(target);
      const schemaSlot = /^%([Is])\s*\.\s*%([Is])$/i.exec(target);
      if (literal) {
        enableEvents.push({
          key: resolveKey(literal[1], literal[2]),
          pos: execMatch.index,
          kind: 'explicit',
          qualified: !!literal[2],
        });
      } else if (slot || schemaSlot) {
        // %I.%I: schema slot must be fed a string literal naming the
        // schema exactly; a variable schema is unknown -> no coverage
        // (probe N19: assuming public was a false-PASS).
        let schema: string | null = slot
          ? slot[1]
            ? normIdent(slot[1])
            : defaultSchema
          : null;
        if (schemaSlot) {
          const schemaLit = placeholderValue(args[1] ?? '');
          schema = schemaLit !== null ? schemaLit : null;
        }
        const quoted = slot
          ? slot[2] === 'I'
          : !!schemaSlot && schemaSlot[2] === 'I';
        const arg = (schemaSlot ? args[2] : args[1]) ?? '';
        const lit = placeholderValue(arg);
        if (schema !== null && lit !== null) {
          // %s with a non-plain name is a runtime syntax error, not
          // coverage (probe N32); %I dotted literal stays one ident.
          if (quoted || /^[a-z_][a-z0-9_$]*$/.test(lit)) {
            enableEvents.push({
              key: literalKey(lit, schema),
              pos: execMatch.index,
              kind: 'explicit',
              qualified: true,
            });
          }
        } else if (
          schema !== null &&
          /^\s*[A-Za-z_][A-Za-z0-9_$]*\s*$/.test(arg)
        ) {
          dynamic.push({
            varName: arg.trim().toLowerCase(),
            schema,
            pos: execMatch.index,
            quoted,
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
      'iu',
    ).exec(joined);
    if (concat && /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(joined)) {
      const varMatch =
        /\bquote_ident\s*\(\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\)/i.exec(stmt) ??
        /\|\|\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\|\|/.exec(stmt);
      if (varMatch) {
        dynamic.push({
          varName: varMatch[1].toLowerCase(),
          schema: concat[1] ? normIdent(concat[1]) : defaultSchema,
          pos: execMatch.index,
          quoted: /quote_ident/i.test(stmt),
        });
      }
    }
  }

  // FOREACH var IN ARRAY ARRAY['a', ...] LOOP ... END LOOP, plus the
  // DECLARE arr text[] := ARRAY[...] / FOREACH var IN ARRAY arr form.
  // A table is foreach-covered only when its name is an element of that
  // loop's array AND the loop body dynamically enables RLS through the
  // same variable. A literal elsewhere in the file counts for nothing.
  const arrayVars = new Map<string, Array<{ pos: number; names: string[] }>>();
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
  const assignRe =
    /\b(?!(?:BEGIN|DECLARE|THEN|LOOP|ELSE|END)\b)([A-Za-z_][A-Za-z0-9_$]*)\s*(?:[A-Za-z_][A-Za-z0-9_$]*(?:\s*\[\s*\])?\s*)?:=\s*ARRAY\s*\[/gi;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = assignRe.exec(code)) !== null) {
    const { inner } = bracketInner(
      assignMatch.index + assignMatch[0].length - 1,
    );
    const varKey = assignMatch[1].toLowerCase();
    if (varKey === 'declare' || varKey === 'begin') continue;
    const list = arrayVars.get(varKey) ?? [];
    list.push({
      pos: assignMatch.index,
      names: arrayLiteralValues(inner),
    });
    arrayVars.set(varKey, list);
  }

  const foreachRe =
    /\bFOREACH\s+([A-Za-z_][A-Za-z0-9_$]*)\s+(?:SLICE\s+\d+\s+)?IN\s+ARRAY\s+(ARRAY\s*\[|([A-Za-z_][A-Za-z0-9_$]*))/gi;
  let foreachMatch: RegExpExecArray | null;
  while ((foreachMatch = foreachRe.exec(code)) !== null) {
    const varName = foreachMatch[1].toLowerCase();
    let names: string[];
    let afterArray: number;
    // FOREACH ... SLICE n feeds arrays, not names (probe N63).
    const sliced = /\bSLICE\b/i.test(foreachMatch[0]);
    if (foreachMatch[3]) {
      // Only assignments BEFORE the loop count (probe N30); latest wins.
      const prior = (arrayVars.get(foreachMatch[3].toLowerCase()) ?? [])
        .filter((a) => a.pos < foreachMatch.index)
        .sort((a, b) => b.pos - a.pos)[0];
      names = prior ? prior.names : [];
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
    if (sliced) continue;
    for (const enable of dynamic) {
      if (
        enable.varName === varName &&
        enable.pos >= bodyStart &&
        enable.pos < bodyEnd
      ) {
        for (const name of names) {
          if (!enable.quoted && !/^[a-z_][a-z0-9_$]*$/.test(name)) continue;
          enableEvents.push({
            key: literalKey(name, enable.schema),
            pos: enable.pos,
            kind: 'foreach',
            qualified: true,
          });
        }
      }
    }
  }

  // Function bodies are strings to the lexer; a CREATE TABLE inside
  // one is a real (deferred) create the guard must not miss (N33).
  // Only CREATE FUNCTION/PROCEDURE bodies count -- a plain string
  // literal mentioning CREATE TABLE stays inert (V13).
  for (const m of code.matchAll(
    /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b[^;]*?'\uE000(\d+)\uE001'/gi,
  )) {
    const body = strings[Number(m[1])];
    const inner = new RegExp(
      String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMPORARY\s+|TEMP\s+)?(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
      'iu',
    ).exec(body);
    if (inner && !/\bTEMP(?:ORARY)?\b/i.test(body)) {
      hiddenCreates.push({
        key: resolveKey(inner[1], inner[2]),
        pos: m.index,
      });
    }
  }

  const rawCreates: Array<{ key: string; pos: number }> = [...hiddenCreates];
  const tempNames = new Set<string>();
  let tempSkipped = 0;
  const createRe = new RegExp(
    String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(TEMPORARY|TEMP)\s+)?(?:(UNLOGGED)\s+)?(?:(TEMPORARY|TEMP)\s+)?(FOREIGN\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
    'giu',
  );
  for (const m of code.matchAll(createRe)) {
    if (m[1] || m[3]) {
      tempSkipped += 1; // TEMP tables are session-local, exempt
      tempNames.add(normIdent(m[6] ?? m[5]));
      continue;
    }
    // FOREIGN TABLE (m[4]) included: RLS cannot be enabled on it, so
    // it fails closed and needs an explicit allowlist decision (N12).
    rawCreates.push({ key: resolveKey(m[5], m[6]), pos: m.index });
  }

  // Positional final-state coverage: an ENABLE counts only after the
  // CREATE (N13), with no later DISABLE (N14), DROP (N15) or ROLLBACK
  // (N29) undoing it, and an unqualified ENABLE shadowed by a TEMP
  // table of the same name does not cover the real table (N16).
  const creates: AuditedCreate[] = rawCreates
    .sort((a, b) => a.pos - b.pos)
    .map(({ key, pos }) => {
      const bare = key.slice(key.indexOf('.') + 1);
      // A create later dropped in the same file leaves no table
      // behind; only a recreate after the drop needs its own ENABLE.
      if (dropEvents.some((d) => d.key === key && d.pos > pos)) {
        const label = key.startsWith('public.')
          ? key.slice('public.'.length)
          : key;
        return { key, label, coverage: 'explicit' as const };
      }
      const covering = enableEvents
        .filter(
          (e) =>
            e.key === key &&
            e.pos > pos &&
            (e.qualified || !tempNames.has(bare)) &&
            !disableEvents.some((d) => d.key === key && d.pos > e.pos) &&
            !dropEvents.some((d) => d.key === key && d.pos > e.pos) &&
            !rollbackPos.some((r) => r > e.pos),
        )
        .sort((a, b) => a.pos - b.pos)[0];
      const label = key.startsWith('public.')
        ? key.slice('public.'.length)
        : key;
      return { key, label, coverage: covering ? covering.kind : null };
    });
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
