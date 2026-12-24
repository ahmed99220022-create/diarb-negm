// Migration RLS guard (AGENTS.md rule: every new table enables RLS
// in its own migration). Extracted from migration-rls-own-file.spec
// (2026-12-23 rebuild) so every suite audits with the SAME guard:
// the gap-data suite previously kept its own weaker regex copy,
// which false-failed on a comment mentioning CREATE TABLE
// (coverage-service-recruiter-uuid-20261222.sql: "...is then a
// no-op" invented a table named "is") and false-passed dynamic /
// commented / string-literal shapes the real guard catches.
// The 791f6f9b-era guard is NOT merged as-is: later shapes broke
// it. This rebuild keeps every prior protection and adds final-
// state exposure checks (permissive policy, API-role GRANT, OWNER
// TO an API role, default-privileges GRANT), multi-action ALTER
// (ENABLE, DISABLE in one statement), dynamic EXECUTE-format/concat
// CREATE detection, dynamic DISABLE, and CREATE [MATERIALIZED]
// VIEW fail-closed. Static only: proves nothing about a live DB.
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
  // Final-state killers: DISABLE after ENABLE, DROP before recreate,
  // and ROLLBACK discarding everything since BEGIN (probe N14/N15/N29).
  const disableEvents: Array<{ key: string; pos: number }> = [];
  // Rebuild (2026-12-23): exposures undo an ENABLE in the final state
  // even though rowsecurity stays on -- a permissive policy for an
  // API role, a GRANT to anon/authenticated/PUBLIC, OWNER TO an API
  // role (owner bypasses RLS: no FORCE), or a default-privileges
  // GRANT reopening the future-table window. key=null means every
  // table created in the file. Cures are the matching REVOKE /
  // DROP POLICY later in the same file.
  interface Exposure {
    key: string | null;
    pos: number;
    kind: 'policy' | 'grant' | 'owner' | 'default-grant';
    roles: string[];
    policyName: string | null;
    // Privileges granted ('ALL' or e.g. ['SELECT','INSERT']);
    // unknown shapes fail closed as ['ALL'].
    privileges: string[];
  }
  const exposures: Exposure[] = [];
  const cures: Array<{
    key: string | null;
    pos: number;
    kind: Exposure['kind'];
    roles: string[];
    policyName: string | null;
    // Privileges actually revoked. A partial REVOKE (SELECT only
    // after GRANT ALL) is NOT a full cure -- the union of matching
    // revokes per role must cover the granted privileges.
    privileges: string[];
  }> = [];
  const disableAllPos: number[] = [];
  const API_ROLES = ['anon', 'authenticated', 'public'];
  const parseRoles = (seg: string): string[] =>
    seg
      .split(',')
      // TO/FROM GROUP anon is valid PG role syntax; the GROUP
      // keyword must not make parseRoles drop the role (it did:
      // 'group anon' failed the identifier filter, so a GRANT ...
      // TO GROUP anon read as no API role at all).
      .map((r) =>
        r
          .trim()
          .toLowerCase()
          .replace(/^group\s+/, '')
          .replace(/^"|"$/g, ''),
      )
      .filter((r) => /^[a-z_][a-z0-9_$]*$/.test(r));
  // Privilege list between GRANT/REVOKE and ON. ALL (PRIVILEGES)
  // stays 'ALL'; a column list (SELECT (col)) counts as its verb;
  // REVOKE GRANT OPTION FOR x revokes no privilege itself ([]).
  // Unparseable grant shapes fail closed as ['ALL'].
  const parsePrivileges = (
    text: string,
    verb: 'GRANT' | 'REVOKE',
  ): string[] => {
    const m = new RegExp(`\\b${verb}\\b([\\s\\S]*?)\\bON\\b`, 'i').exec(text);
    if (!m) return verb === 'GRANT' ? ['ALL'] : [];
    let seg = m[1].trim();
    if (/^GRANT\s+OPTION\s+FOR\b/i.test(seg)) return [];
    seg = seg.replace(/\bGRANT\s+OPTION\b/gi, ' ');
    const privs = seg
      .split(',')
      .map(
        (x) =>
          x
            .trim()
            .split(/[\s(]+/)[0]
            ?.toUpperCase() ?? '',
      )
      .filter((x) => /^[A-Z]+$/.test(x));
    if (!privs.length) return verb === 'GRANT' ? ['ALL'] : [];
    return privs.includes('ALL') ? ['ALL'] : [...new Set(privs)];
  };
  // Multi-action ALTER: ALTER TABLE t ENABLE ..., DISABLE ...; is
  // one statement whose LAST action wins. The old single-action
  // regex saw only the first shape and false-passed enable+disable.
  const alterHeadRe = new RegExp(
    String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${QUALIFIED}`,
    'giu',
  );
  for (const m of code.matchAll(alterHeadRe)) {
    const key = resolveKey(m[1], m[2]);
    let stmtEnd = code.indexOf(';', m.index);
    if (stmtEnd === -1) stmtEnd = code.length;
    const stmt = code.slice(m.index, stmtEnd);
    const actions = stmt.slice(m[0].length);
    let depth = 0;
    let actStart = 0;
    const parts: Array<{ text: string; off: number }> = [];
    for (let i = 0; i <= actions.length; i += 1) {
      const c = actions[i];
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      if (i === actions.length || (c === ',' && depth === 0)) {
        parts.push({ text: actions.slice(actStart, i), off: actStart });
        actStart = i + 1;
      }
    }
    for (const part of parts) {
      const pos = m.index + m[0].length + part.off;
      if (/^\s*ENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(part.text)) {
        enableEvents.push({ key, pos, kind: 'explicit', qualified: !!m[2] });
      } else if (/^\s*DISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(part.text)) {
        disableEvents.push({ key, pos });
      } else {
        const owner =
          /^\s*OWNER\s+TO\s+("?(?:[^"]|"")+"?|[A-Za-z_][A-Za-z0-9_$]*)/i.exec(
            part.text,
          );
        if (owner) {
          const role = normIdent(owner[1].replace(/^"|"$/g, ''));
          if (API_ROLES.includes(role)) {
            exposures.push({
              key,
              pos,
              kind: 'owner',
              roles: [role],
              policyName: null,
              privileges: ['ALL'],
            });
          }
        }
      }
    }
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

  // CREATE POLICY / GRANT / REVOKE / DROP POLICY / default-privilege
  // grants, in explicit code or in an EXECUTE template (joinedAll).
  // House posture is deny-all: a policy for anon/authenticated/
  // PUBLIC (or no TO clause, which means PUBLIC, or an unknown
  // dynamic role list) is an exposure unless it provably denies
  // (USING (false) and, where the command needs it, WITH CHECK
  // (false) -- the exact deny_anon_authenticated shape). Policies
  // only for service_role/postgres/supabase_admin are not exposures.
  const auditPolicyOrGrantText = (
    rawText: string,
    pos: number,
    dynamic: boolean,
  ): void => {
    const text = rawText.replace(/\uE002/g, ' ');
    const targetKey = (seg: string): string | null => {
      const slot = new RegExp(
        String.raw`^(?:(${IDENT})\s*\.\s*)?%[Is]\b`,
        'iu',
      ).exec(seg.trim());
      if (slot) return null; // variable table: every create exposed
      const lit = new RegExp(`^${QUALIFIED}`, 'iu').exec(seg.trim());
      return lit ? resolveKey(lit[1], lit[2]) : null;
    };
    const pol =
      /\bCREATE\s+POLICY\s+("?(?:[^"]|"")+"?|[A-Za-z_][A-Za-z0-9_$]*)\s+ON\s+([^\s;]+(?:\s*\.\s*[^\s;]+)?)/i.exec(
        text,
      );
    if (pol) {
      const cmd = (
        /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(text)?.[1] ?? 'ALL'
      ).toUpperCase();
      const usingFalse = /\bUSING\s*\(\s*false\s*\)/i.test(text);
      const checkFalse = /\bWITH\s+CHECK\s*\(\s*false\s*\)/i.test(text);
      const provablyDeny =
        cmd === 'SELECT' || cmd === 'DELETE'
          ? usingFalse
          : cmd === 'INSERT'
            ? checkFalse
            : usingFalse && checkFalse;
      const toSeg = /\bTO\s+([^;]*?)(?=\bUSING\b|\bWITH\s+CHECK\b|;|$)/i.exec(
        text,
      );
      const roles = toSeg
        ? /%[Is]/.test(toSeg[1])
          ? [...API_ROLES]
          : parseRoles(toSeg[1])
        : ['public'];
      const allowedOnly = roles.every((r) =>
        ['service_role', 'postgres', 'supabase_admin'].includes(r),
      );
      if (!provablyDeny && !allowedOnly) {
        exposures.push({
          key: targetKey(pol[2]),
          pos,
          kind: 'policy',
          roles,
          policyName: normIdent(pol[1].replace(/^"|"$/g, '')),
          privileges: ['ALL'],
        });
      }
      return;
    }
    const dropPol =
      /\bDROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?("?(?:[^"]|"")+"?|[A-Za-z_][A-Za-z0-9_$]*)\s+ON\s+([^\s;]+(?:\s*\.\s*[^\s;]+)?)/i.exec(
        text,
      );
    if (dropPol) {
      cures.push({
        key: targetKey(dropPol[2]),
        pos,
        kind: 'policy',
        roles: [],
        policyName: normIdent(dropPol[1].replace(/^"|"$/g, '')),
        privileges: ['ALL'],
      });
      return;
    }
    if (/\bALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(text)) {
      const grantTo = /\bGRANT\b[^;]*?\bTO\s+([^;]+)/i.exec(text);
      const revokeFrom = /\bREVOKE\b[^;]*?\bFROM\s+([^;]+)/i.exec(text);
      if (grantTo) {
        const roles = parseRoles(grantTo[1].replace(/\bWITH\b[\s\S]*$/i, ''));
        if (roles.some((r) => API_ROLES.includes(r))) {
          exposures.push({
            key: null,
            pos,
            kind: 'default-grant',
            roles,
            policyName: null,
            privileges: parsePrivileges(text, 'GRANT'),
          });
        }
      } else if (revokeFrom) {
        cures.push({
          key: null,
          pos,
          kind: 'default-grant',
          roles: parseRoles(revokeFrom[1]),
          policyName: null,
          privileges: parsePrivileges(text, 'REVOKE'),
        });
      }
      return;
    }
    const grant =
      /\bGRANT\b[^;]*?\bON\s+(?:TABLE\s+)?(ALL\s+TABLES\s+IN\s+SCHEMA\s+\S+|[^\s;]+(?:\s*\.\s*[^\s;]+)?)\s+TO\s+([^;]+)/i.exec(
        text,
      );
    if (grant) {
      const roles = /%[Is]/.test(grant[2])
        ? [...API_ROLES]
        : parseRoles(grant[2].replace(/\bWITH\b[\s\S]*$/i, ''));
      if (roles.some((r) => API_ROLES.includes(r))) {
        exposures.push({
          key: /^ALL\s+TABLES/i.test(grant[1]) ? null : targetKey(grant[1]),
          pos,
          kind: 'grant',
          roles,
          policyName: null,
          privileges: parsePrivileges(text, 'GRANT'),
        });
      }
      return;
    }
    const revoke =
      /\bREVOKE\b[^;]*?\bON\s+(?:TABLE\s+)?(ALL\s+TABLES\s+IN\s+SCHEMA\s+\S+|[^\s;]+(?:\s*\.\s*[^\s;]+)?)\s+FROM\s+([^;]+)/i.exec(
        text,
      );
    if (revoke) {
      cures.push({
        key: /^ALL\s+TABLES/i.test(revoke[1]) ? null : targetKey(revoke[1]),
        pos,
        kind: 'grant',
        roles: parseRoles(revoke[2].replace(/\bCASCADE\b|\bRESTRICT\b/gi, '')),
        policyName: null,
        privileges: parsePrivileges(text, 'REVOKE'),
      });
    }
  };
  // Explicit statements (dynamic templates are audited in the
  // EXECUTE loop below; their text never appears in `code`).
  {
    let chunkStart = 0;
    for (let i = 0; i <= code.length; i += 1) {
      if (i === code.length || code[i] === ';') {
        const chunk = code.slice(chunkStart, i);
        if (
          /\b(CREATE\s+POLICY|DROP\s+POLICY|GRANT|REVOKE|ALTER\s+DEFAULT\s+PRIVILEGES)\b/i.test(
            chunk,
          )
        ) {
          auditPolicyOrGrantText(chunk, chunkStart, false);
        }
        chunkStart = i + 1;
      }
    }
  }

  // EXECUTE '<literal ALTER ...>' and EXECUTE format('<template>', args):
  // the executed string must be the first argument; a template naming a
  // literal table is explicit coverage, a %I/%s table slot fed by a bare
  // variable is a dynamic enable bound to that variable, and a %I slot fed
  // by a string literal names that table explicitly.
  const dynamic: DynamicEnable[] = [];
  const hiddenCreates: Array<{
    key: string;
    pos: number;
    forceUncovered?: boolean;
  }> = [];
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
    // EXECUTE 'CREATE TABLE foo ...' is a real create (probe N09):
    // record it at this position; it still needs a later ENABLE.
    // Rebuild: format('CREATE TABLE %I ...', 'foo') / public.%I and
    // concat forms were invisible or misparsed as public.public;
    // a variable table name is an unprovable create and fails
    // closed as <dynamic> (needs an explicit allowlist decision).
    const joinedAll = [...stmt.matchAll(/'\uE000(\d+)\uE001'/g)]
      .map((m) => strings[Number(m[1])])
      .join('\uE002');
    const createHead =
      /\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMPORARY\s+|TEMP\s+)?(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i.exec(
        template,
      );
    if (createHead && !/\bTEMP(?:ORARY)?\b/i.test(template)) {
      const rest = template.slice(createHead.index + createHead[0].length);
      const slotCreate = new RegExp(
        String.raw`^(?:(${IDENT})\s*\.\s*)?%([Is])\b`,
        'iu',
      ).exec(rest);
      const litCreate = new RegExp(`^${QUALIFIED}`, 'iu').exec(rest);
      if (slotCreate) {
        const schema = slotCreate[1] ? normIdent(slotCreate[1]) : defaultSchema;
        const lit = placeholderValue(args[1] ?? '');
        if (
          lit !== null &&
          (slotCreate[2] === 'I' || /^[a-z_][a-z0-9_$]*$/.test(lit))
        ) {
          hiddenCreates.push({
            key: literalKey(lit, schema),
            pos: execMatch.index,
          });
        } else {
          hiddenCreates.push({
            key: `${schema}.<dynamic>`,
            pos: execMatch.index,
            forceUncovered: true,
          });
        }
      } else if (litCreate) {
        hiddenCreates.push({
          key: resolveKey(litCreate[1], litCreate[2]),
          pos: execMatch.index,
        });
      } else {
        hiddenCreates.push({
          key: `${defaultSchema}.<dynamic>`,
          pos: execMatch.index,
          forceUncovered: true,
        });
      }
    } else if (
      /\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:UNLOGGED\s+)?TABLE\b/i.test(
        joinedAll,
      ) &&
      !/\bTEMP(?:ORARY)?\b/i.test(joinedAll)
    ) {
      // Concat create: 'CREATE TABLE ' || 'foo' || ' (...)' resolves
      // when every piece is a literal; a variable piece is dynamic.
      const pieces = joinedAll.split('\uE002');
      const varPieces = (stmt.match(/\|\|/g) ?? []).length + 1 - pieces.length;
      const concatCreate = new RegExp(
        String.raw`\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
        'iu',
      ).exec(pieces.join(''));
      if (concatCreate && varPieces <= 0) {
        hiddenCreates.push({
          key: resolveKey(concatCreate[1], concatCreate[2]),
          pos: execMatch.index,
        });
      } else {
        hiddenCreates.push({
          key: `${defaultSchema}.<dynamic>`,
          pos: execMatch.index,
          forceUncovered: true,
        });
      }
    }
    // Dynamic DISABLE / permissive policy / GRANT templates.
    if (/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(joinedAll)) {
      const disLit = new RegExp(
        String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${QUALIFIED}\s+DISABLE\s+ROW\s+LEVEL\s+SECURITY\b`,
        'iu',
      ).exec(template);
      if (disLit) {
        disableEvents.push({
          key: resolveKey(disLit[1], disLit[2]),
          pos: execMatch.index,
        });
      } else {
        disableAllPos.push(execMatch.index);
      }
    }
    auditPolicyOrGrantText(joinedAll, execMatch.index, true);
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
      const loopPos = foreachMatch.index;
      const prior = (arrayVars.get(foreachMatch[3].toLowerCase()) ?? [])
        .filter((a) => a.pos < loopPos)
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

  const rawCreates: Array<{
    key: string;
    pos: number;
    forceUncovered?: boolean;
  }> = [...hiddenCreates];
  // Views cannot carry RLS and a materialized view copies rows:
  // fail closed (explicit allowlist decision required), TEMP views
  // are session-local and exempt like TEMP tables.
  const viewRe = new RegExp(
    String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(TEMPORARY|TEMP)\s+)?(?:(MATERIALIZED)\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
    'giu',
  );
  for (const m of code.matchAll(viewRe)) {
    if (m[1]) continue;
    rawCreates.push({
      key: resolveKey(m[3], m[4]),
      pos: m.index,
      forceUncovered: true,
    });
  }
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
    .map(({ key, pos, forceUncovered }) => {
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
            !disableAllPos.some((d) => d > e.pos) &&
            !dropEvents.some((d) => d.key === key && d.pos > e.pos) &&
            !rollbackPos.some((r) => r > e.pos),
        )
        .sort((a, b) => a.pos - b.pos)[0];
      // Final-state exposure: an uncured permissive policy / API
      // grant / API owner / default-privileges grant after the
      // create voids coverage even with RLS enabled.
      // A role is cured only when the UNION of matching revokes
      // covers every granted privilege (partial REVOKE != cure;
      // REVOKE ALL covers a list, a list never covers ALL).
      const curedForRole = (x: Exposure, role: string): boolean => {
        const revoked = new Set<string>();
        for (const c of cures) {
          if (c.pos <= x.pos || !c.roles.includes(role)) continue;
          if (x.kind === 'default-grant') {
            // Default privileges set BEFORE the CREATE TABLE are
            // inherited by it, so they count as an exposure for
            // this create. A default-privileges REVOKE only cures
            // it if it lands before the create (nothing inherited
            // yet) or the grant itself was after the create (the
            // future-table window closing); after inheritance only
            // a table-level REVOKE on this table cures it.
            const defaultCure =
              c.kind === 'default-grant' && (c.pos < pos || x.pos > pos);
            const tableCure =
              c.kind === 'grant' &&
              c.pos > pos &&
              (c.key === null || c.key === key);
            if (!defaultCure && !tableCure) continue;
          } else if (
            c.kind !== x.kind ||
            !(c.key === null || c.key === x.key)
          ) {
            continue;
          }
          for (const priv of c.privileges) revoked.add(priv);
        }
        if (revoked.has('ALL')) return true;
        return x.privileges.every((priv) => revoked.has(priv));
      };
      const exposed = exposures.some(
        (x) =>
          (x.key === null || x.key === key) &&
          // default-grant counts even before the create (inherited);
          // every other exposure must follow the create.
          (x.kind === 'default-grant' || x.pos > pos) &&
          !rollbackPos.some((r) => r > x.pos && (x.pos > pos || r < pos)) &&
          !(x.kind === 'policy'
            ? cures.some(
                (c) =>
                  c.kind === 'policy' &&
                  c.pos > x.pos &&
                  (c.key === null || c.key === x.key) &&
                  c.policyName === x.policyName,
              )
            : x.roles
                .filter((r) => API_ROLES.includes(r))
                .every((r) => curedForRole(x, r))),
      );
      const label = key.startsWith('public.')
        ? key.slice('public.'.length)
        : key;
      return {
        key,
        label,
        coverage:
          covering && !exposed && !forceUncovered ? covering.kind : null,
      };
    });
  return { creates, tempSkipped };
}
