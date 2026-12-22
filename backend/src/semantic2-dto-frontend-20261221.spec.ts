// Semantic2 P2-2 (2026-12-21): DTO whitelist drift gate.
// The global ValidationPipe (whitelist+transform) silently
// STRIPS any body field a DTO does not declare, so a frontend
// create/edit field missing from its DTO would vanish without
// an error ("field does not save"). This spec statically
// cross-checks every literal-object write call in
// frontend/index.html (apiPost/apiPatch/apiPut/dnCreatePost/
// expansionPost/api with a literal path, incl. '/x/' + id
// concatenation) against the DTO class of the matching backend
// route, and fails on any field that would be stripped.
//
// Honest limits (NOT RUN here): non-literal bodies (payload
// variables built elsewhere), fetch()/FormData uploads, and
// runtime/browser behaviour are not proven by this static
// gate — the counts below are pinned as floors so parser rot
// or a call-style change fails loudly instead of passing empty.
import * as fs from 'fs';
import * as path from 'path';

const SRC = __dirname;
const ROOT = path.join(__dirname, '..', '..');

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFiles(p));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts'))
      out.push(p);
  }
  return out;
}

// ---- DTO classes: name -> declared fields (extends resolved) ----
const dtoRaw = new Map<string, { fields: Set<string>; ext?: string }>();
for (const f of tsFiles(SRC)) {
  const s = fs.readFileSync(f, 'utf8');
  for (const m of s.matchAll(/export class (\w+Dto)\b([^{]*)\{/g)) {
    const name = m[1];
    let depth = 1;
    let j = m.index + m[0].length;
    const start = j;
    while (j < s.length && depth) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}') depth--;
      j++;
    }
    const body = s.slice(start, j - 1);
    // Strip decorators (same-line `@IsOptional() @Allow() x?:`)
    // and nested object-type blocks (Array<{...}> inner fields
    // are not top-level DTO fields).
    let clean = body.replace(
      /@[A-Za-z_]\w*(\([^()]*(\([^()]*\))?[^()]*\))?/g,
      ' ',
    );
    clean = clean.replace(/\{[^{}]*\}/g, '{}').replace(/\{[^{}]*\}/g, '{}');
    const fields = new Set<string>();
    for (const fm of clean.matchAll(
      /(?:^|\n|;)\s*(?:readonly\s+)?([A-Za-z_]\w*)\s*[?!]?\s*:/g,
    )) {
      fields.add(fm[1]);
    }
    const ext = /extends\s+(\w+)/.exec(m[2])?.[1];
    dtoRaw.set(name, { fields, ext });
  }
}
function dtoFields(name: string, seen = new Set<string>()): Set<string> | null {
  const d = dtoRaw.get(name);
  if (!d || seen.has(name)) return d ? new Set(d.fields) : null;
  seen.add(name);
  const out = new Set(d.fields);
  if (d.ext) for (const f of dtoFields(d.ext, seen) ?? []) out.add(f);
  return out;
}

// ---- Backend routes: method + path + @Body DTO type ----
interface Route {
  method: string;
  path: string;
  dto: string | null;
}
const routes: Route[] = [];
for (const f of tsFiles(SRC)) {
  const s = fs.readFileSync(f, 'utf8');
  const ctrls: Array<[number, string]> = [];
  for (const m of s.matchAll(/@Controller\(([^)]*)\)/g)) {
    ctrls.push([m.index, /'([^']*)'/.exec(m[1])?.[1] ?? '']);
  }
  for (const m of s.matchAll(
    /@(Post|Patch|Put|Delete)\(\s*(?:'([^']*)')?\s*\)/g,
  )) {
    const sub = m[2] ?? '';
    let prefix = '';
    for (const [pos, p] of ctrls) if (pos < m.index) prefix = p;
    const seg = s.slice(m.index + m[0].length, m.index + m[0].length + 1500);
    const bm = /@Body\(.*?\)\s*\w+\s*:\s*([A-Za-z_]\w*)/s.exec(seg);
    const nxt = /@(Post|Patch|Put|Delete|Get)\(/.exec(seg);
    const dto = bm && !(nxt && nxt.index < bm.index) ? bm[1] : null;
    const p =
      '/' +
      [prefix, sub]
        .map((x) => x.replace(/^\/|\/$/g, ''))
        .filter(Boolean)
        .join('/');
    routes.push({ method: m[1].toUpperCase(), path: p, dto });
  }
}

// ---- Frontend literal write calls ----
const html = fs.readFileSync(path.join(ROOT, 'frontend', 'index.html'), 'utf8');

function matchBrace(s: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      j++;
      while (j < s.length) {
        if (s[j] === '\\') {
          j += 2;
          continue;
        }
        if (q === '`' && s[j] === '$' && s[j + 1] === '{') {
          j = matchBrace(s, j + 1);
          continue;
        }
        if (s[j] === q) {
          j++;
          break;
        }
        j++;
      }
      continue;
    }
    if (c === '/' && s[j + 1] === '/') {
      const e = s.indexOf('\n', j);
      j = e < 0 ? s.length : e;
      continue;
    }
    if (c === '/' && s[j + 1] === '*') {
      j = s.indexOf('*/', j + 2) + 2;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return s.length;
}

function topKeys(obj: string): string[] {
  const keys: string[] = [];
  const inner = obj.slice(1, -1);
  let depth = 0;
  let expectKey = true;
  let j = 0;
  while (j < inner.length) {
    const c = inner[j];
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      const start = j;
      j++;
      while (j < inner.length) {
        if (inner[j] === '\\') {
          j += 2;
          continue;
        }
        if (q === '`' && inner[j] === '$' && inner[j + 1] === '{') {
          j = matchBrace(inner, j + 1);
          continue;
        }
        if (inner[j] === q) {
          j++;
          break;
        }
        j++;
      }
      if (depth === 0 && expectKey) {
        let k = j;
        while (k < inner.length && ' \t\n'.includes(inner[k])) k++;
        if (inner[k] === ':') {
          keys.push(inner.slice(start + 1, j - 1));
          expectKey = false;
        }
      }
      continue;
    }
    if ('{[( '.includes(c) && c !== ' ') depth++;
    else if ('}])'.includes(c)) depth--;
    else if (depth === 0 && c === ',') expectKey = true;
    else if (depth === 0 && expectKey) {
      if (inner.startsWith('...', j)) {
        expectKey = false;
        j += 3;
        continue;
      }
      const m = /^([A-Za-z_$][\w$]*)/.exec(inner.slice(j));
      if (m) {
        keys.push(m[1]);
        expectKey = false;
        j += m[1].length;
        continue;
      }
    }
    j++;
  }
  return keys;
}

interface Call {
  method: string;
  path: string;
  keys: string[] | null; // null = non-literal body
}
const calls: Call[] = [];
const callPat =
  /\b(apiPost|apiPatch|apiPut|dnCreatePost|expansionPost|api)\s*\(\s*(['"`])/g;
for (const m of html.matchAll(callPat)) {
  const fn = m[1];
  const q = m[2];
  let j = m.index + m[0].length;
  let p = '';
  while (j < html.length) {
    if (html[j] === '\\') {
      p += html.slice(j, j + 2);
      j += 2;
      continue;
    }
    if (q === '`' && html[j] === '$' && html[j + 1] === '{') {
      j = matchBrace(html, j + 1);
      p += '${}';
      continue;
    }
    if (html[j] === q) break;
    p += html[j];
    j++;
  }
  // '/x/' + expr + '/y' concatenation
  let k = j + 1;
  for (;;) {
    const mm = /^\s*\+\s*/.exec(html.slice(k, k + 20));
    if (!mm) break;
    k += mm[0].length;
    if (k < html.length && '\'"`'.includes(html[k])) {
      const q2 = html[k];
      k++;
      const start = k;
      while (k < html.length && html[k] !== q2) {
        if (html[k] === '\\') k++;
        k++;
      }
      p += html.slice(start, k);
      k++;
    } else {
      let depth = 0;
      while (k < html.length) {
        const c = html[k];
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (c === '+' || c === ',')) break;
        k++;
      }
      p += '${}';
    }
  }
  let rest = html.slice(k, k + 6000);
  let method: string;
  if (fn === 'api') {
    const mm = /^\s*,\s*'(POST|PATCH|PUT|DELETE|GET)'\s*,\s*/.exec(rest);
    if (!mm || mm[1] === 'GET') continue;
    method = mm[1];
    rest = rest.slice(mm[0].length);
  } else {
    method = fn === 'apiPatch' ? 'PATCH' : fn === 'apiPut' ? 'PUT' : 'POST';
    const mm = /^\s*,\s*/.exec(rest);
    if (!mm) continue;
    rest = rest.slice(mm[0].length);
  }
  if (rest.startsWith('{')) {
    calls.push({
      method,
      path: p,
      keys: topKeys(rest.slice(0, matchBrace(rest, 0))),
    });
  } else {
    calls.push({ method, path: p, keys: null });
  }
}

// fetch(API_BASE + '/x/' + id, {method:'POST',
//   body: JSON.stringify({field: ...})}) — the import/undo
// batchId strip (semantic2 P2-2) hid in this call style.
for (const m of html.matchAll(/body:\s*JSON\.stringify\(\{/g)) {
  const before = html.slice(Math.max(0, m.index - 600), m.index);
  const fm = [...before.matchAll(/fetch\(API_BASE \+\s*(['"`])/g)].at(-1);
  if (!fm) continue;
  const pathStart = (fm.index ?? 0) + fm[0].length;
  // Re-read the path expression from the full html at that point.
  const absStart = m.index - before.length + pathStart;
  let j = absStart;
  const q = fm[1];
  let p = '';
  while (j < html.length && html[j] !== q) {
    if (q === '`' && html[j] === '$' && html[j + 1] === '{') {
      j = matchBrace(html, j + 1);
      p += '${}';
      continue;
    }
    p += html[j];
    j++;
  }
  let k = j + 1;
  for (;;) {
    const mm = /^\s*\+\s*/.exec(html.slice(k, k + 20));
    if (!mm) break;
    k += mm[0].length;
    if (k < html.length && '\'"`'.includes(html[k])) {
      const q2 = html[k];
      k++;
      const start = k;
      while (k < html.length && html[k] !== q2) k++;
      p += html.slice(start, k);
      k++;
    } else {
      let depth = 0;
      while (k < html.length) {
        const c = html[k];
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (c === '+' || c === ',')) break;
        k++;
      }
      p += '${}';
    }
  }
  const method =
    /method:\s*'(POST|PATCH|PUT|DELETE)'/.exec(html.slice(k, m.index))?.[1] ??
    'POST';
  const objStart = m.index + m[0].length - 1;
  calls.push({
    method,
    path: p,
    keys: topKeys(html.slice(objStart, matchBrace(html, objStart))),
  });
}

function segMatch(routePath: string, callPath: string): boolean {
  const rp = routePath.split('/').filter(Boolean);
  const cp = callPath.split('?')[0].split('/').filter(Boolean);
  if (rp.length !== cp.length) return false;
  return rp.every(
    (a, i) => a.startsWith(':') || cp[i].includes('${}') || a === cp[i],
  );
}

describe('semantic2 P2-2 frontend fields vs DTO whitelist', () => {
  it('parsers see the real surface (floors, anti-rot)', () => {
    expect(dtoRaw.size).toBeGreaterThanOrEqual(200);
    expect(
      routes.filter((r) => r.dto && dtoRaw.has(r.dto)).length,
    ).toBeGreaterThanOrEqual(200);
    expect(calls.length).toBeGreaterThanOrEqual(400);
    expect(calls.filter((c) => c.keys !== null).length).toBeGreaterThanOrEqual(
      300,
    );
  });

  it('no literal frontend field would be stripped by its DTO', () => {
    const stripped: string[] = [];
    const unmatched: string[] = [];
    for (const c of calls) {
      if (c.keys === null) continue;
      const cand = routes.filter(
        (r) => r.method === c.method && segMatch(r.path, c.path),
      );
      if (!cand.length) {
        unmatched.push(`${c.method} ${c.path}`);
        continue;
      }
      const score = (r: Route): [number, number, number] => {
        const rp = r.path.split('/').filter(Boolean);
        const cp = c.path.split('?')[0].split('/').filter(Boolean);
        const exact = rp.filter((a, i) => a === cp[i]).length;
        return [-exact, rp.length - exact, r.dto && dtoRaw.has(r.dto) ? 0 : 1];
      };
      cand.sort((a, b) => {
        const sa = score(a);
        const sb = score(b);
        return sa[0] - sb[0] || sa[1] - sb[1] || sa[2] - sb[2];
      });
      const r = cand[0];
      if (!r.dto || !dtoRaw.has(r.dto)) continue; // no DTO whitelist
      const allowed = dtoFields(r.dto) ?? new Set<string>();
      for (const key of c.keys) {
        if (!allowed.has(key)) {
          stripped.push(`${c.method} ${c.path} -> ${r.dto} strips '${key}'`);
        }
      }
    }
    expect(unmatched).toEqual([]);
    expect(stripped).toEqual([]);
  });
});
