#!/usr/bin/env node
// Route inventory + OpenAPI skeleton generator (API governance, 2026-12-12).
//
// WHY: 492 HTTP route decorators (+1 @Sse) live inside a handful of giant
// *.module.ts files (commerce ~14.6k lines, people ~8.6k). There is no
// global prefix, no URI versioning and no OpenAPI document, so nobody can
// answer "what routes exist, who may call them, and what would break if I
// move this controller?" without grepping. This tool answers that from the
// source, statically — no DB, no boot, no new dependency, zero runtime
// behaviour change. It is the regression net for any future modularization:
// run it before/after moving a controller and diff the JSON; the route set
// (method + path + auth + permissions) must be identical.
//
// Usage (from backend/):
//   node tools/route-inventory.mjs                  # markdown summary
//   node tools/route-inventory.mjs --format json    # full inventory
//   node tools/route-inventory.mjs --format openapi # OpenAPI 3.1 skeleton
//   node tools/route-inventory.mjs --check          # exit 1 on duplicate
//                                                   # method+path (param
//                                                   # names normalised)
//   ... --out <file>                                # write instead of stdout
//
// LIMITS (honest): static parse. It sees decorators, guards, permission
// metadata and @Body DTO type names. It does NOT see service-layer scope
// checks (ownership, vendor match), response shapes, or query DTO fields —
// those stay in API.md / the service code until DTOs carry OpenAPI metadata.
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROUTE_RE =
  /@(Get|Post|Put|Patch|Delete|All|Sse)\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/g;
const CONTROLLER_RE = /@Controller\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/g;

/** Blank out comments (preserving offsets/lines) so prose like
 *  "fell through to @Get(':id')" in a comment is not parsed as a route.
 *  String/template contents are left intact. */
function stripComments(text) {
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    const c = text[i],
      n = text[i + 1];
    if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      for (let j = i; j < stop; j++) if (out[j] !== '\n') out[j] = ' ';
      i = stop;
    } else if (c === '/' && n === '/') {
      let j = i;
      while (j < text.length && text[j] !== '\n') out[j++] = ' ';
      i = j;
    } else if (c === "'" || c === '"' || c === '`') {
      i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === '\\') i++;
        i++;
      }
      i++;
    } else i++;
  }
  return out.join('');
}

function makeLineOf(text) {
  const breaks = [];
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) === 10) breaks.push(i);
  return (index) => {
    let lo = 0,
      hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (breaks[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

function joinPath(prefix, sub) {
  const parts = [prefix, sub]
    .map((p) => (p ?? '').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  return '/' + parts.join('/');
}

/** Guards/permissions declared in a decorator block of source text. */
function parseDecorators(block) {
  const guards = [];
  for (const m of block.matchAll(/@UseGuards\(([^)]*)\)/g)) {
    for (const g of m[1].split(',')) {
      const name = g.trim().replace(/^\.\.\./, '');
      if (name) guards.push(name);
    }
  }
  const permissions = [];
  for (const m of block.matchAll(/@RequirePermissions\(([^)]*)\)/g)) {
    for (const p of m[1].matchAll(/'([^']+)'|"([^"]+)"/g)) {
      permissions.push(p[1] ?? p[2]);
    }
  }
  return { guards, permissions };
}

function classifyAuth(guards, permissions) {
  if (guards.includes('JwtAuthGuard')) return 'required';
  if (guards.includes('OptionalJwtGuard')) return 'optional';
  // PermissionsGuard alone: with permission metadata it 403s when req.user
  // is unset (no JwtAuthGuard ran), without metadata it passes everyone.
  // Either way it is NOT plain "public" — flag it for review.
  if (guards.includes('PermissionsGuard')) {
    return permissions.length
      ? 'permissions-only'
      : 'public-via-permissions-guard';
  }
  if (guards.length) return 'custom-guard';
  return 'public';
}

/** Parse one source file into route records. */
export function parseSource(rawText, file) {
  const text = stripComments(rawText);
  // File-local guard spreads: const ADMIN = [JwtAuthGuard, PermissionsGuard]
  const spreads = {};
  for (const m of text.matchAll(/const (\w+) = \[([^\]]*Guard[^\]]*)\]/g)) {
    spreads[m[1]] = m[2]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const routes = [];
  const lineOf = makeLineOf(text);
  const controllers = [...text.matchAll(CONTROLLER_RE)];
  for (let c = 0; c < controllers.length; c++) {
    const ctrl = controllers[c];
    const prefix = ctrl[1] ?? ctrl[2] ?? '';
    const spanStart = ctrl.index;
    // Controller span ends at the next controller, the module class, or EOF.
    let spanEnd =
      c + 1 < controllers.length ? controllers[c + 1].index : text.length;
    const moduleAt = text.indexOf('@Module(', spanStart);
    if (moduleAt > spanStart && moduleAt < spanEnd) spanEnd = moduleAt;
    const span = text.slice(spanStart, spanEnd);

    const classMatch = span.match(/export class (\w+)/);
    const controller = classMatch ? classMatch[1] : '(unknown)';
    // Class-level decorators sit between @Controller(...) and the class decl
    // (a few files put @UseGuards above @Controller — include a small window
    // before it too, but only back to the previous class/route boundary).
    const before = text.slice(Math.max(0, spanStart - 300), spanStart);
    const classBlock =
      before.slice(
        Math.max(before.lastIndexOf('}'), before.lastIndexOf(';')) + 1,
      ) + span.slice(0, classMatch ? classMatch.index : 0);
    const classDec = parseDecorators(classBlock);

    let cursor = classMatch ? classMatch.index : 0;
    for (const m of span.matchAll(ROUTE_RE)) {
      const method = m[1] === 'Sse' ? 'GET' : m[1].toUpperCase();
      const sub = m[2] ?? m[3] ?? '';
      // Method decorators: everything since the previous route handler end
      // (approximated by the previous route decorator / class decl).
      const methodDec = parseDecorators(span.slice(cursor, m.index));
      // Handler name + signature: first identifier after the decorator and
      // any following decorators, up to the opening brace.
      const after = span.slice(
        m.index + m[0].length,
        m.index + m[0].length + 1200,
      );
      const handlerMatch = after.match(
        /^(?:\s*@[A-Za-z]+\([^)]*\))*\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/,
      );
      // Signature = balanced-paren span of the handler parameter list
      // (a naive indexOf('{') truncates inside ValidationPipe({…}) and
      // inline body types like @Body() b: { reason?: string }).
      let signature = after.slice(0, 400);
      const openParen = handlerMatch
        ? after.indexOf('(', handlerMatch.index)
        : -1;
      if (openParen >= 0) {
        let depth = 0;
        for (let i = openParen; i < after.length; i++) {
          if (after[i] === '(') depth++;
          else if (after[i] === ')' && --depth === 0) {
            signature = after.slice(0, i + 1);
            break;
          }
        }
      }
      const bodyMatch = signature.match(
        /@Body\((?:[^()]|\([^()]*\))*\)\s*\w+\s*:\s*([A-Za-z_$][\w$]*)/,
      );
      const bodyInline = /@Body\((?:[^()]|\([^()]*\))*\)\s*\w+\s*:\s*\{/.test(
        signature,
      );
      const guards = [
        ...new Set(
          [...classDec.guards, ...methodDec.guards].flatMap(
            (g) => spreads[g] ?? [g],
          ),
        ),
      ];
      // PermissionsGuard uses getAllAndOverride: method metadata replaces
      // class metadata wholesale when present.
      const permissions = methodDec.permissions.length
        ? methodDec.permissions
        : classDec.permissions;
      routes.push({
        method,
        path: joinPath(prefix, sub),
        sse: m[1] === 'Sse' || undefined,
        controller,
        handler: handlerMatch ? handlerMatch[1] : '(unknown)',
        domain: file.includes('/') ? file.split('/')[0] : '(root)',
        file,
        line: lineOf(spanStart + m.index),
        guards,
        permissions,
        auth: classifyAuth(guards, permissions),
        bodyDto: bodyMatch ? bodyMatch[1] : undefined,
        bodyInline: bodyInline || undefined,
      });
      cursor = m.index + m[0].length;
    }
  }
  return routes;
}

export function inventory(srcDir) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.ts') && !name.endsWith('.spec.ts'))
        files.push(p);
    }
  };
  walk(srcDir);
  const routes = files.flatMap((p) =>
    parseSource(readFileSync(p, 'utf8'), relative(srcDir, p)),
  );
  routes.sort((a, b) =>
    a.path === b.path
      ? a.method.localeCompare(b.method)
      : a.path.localeCompare(b.path),
  );
  return routes;
}

/** Duplicate method+path, with :param names normalised (Nest/Express would
 *  shadow one of them silently — first match wins). */
export function findDuplicates(routes) {
  const seen = new Map();
  const dupes = [];
  for (const r of routes) {
    const key = `${r.method} ${r.path.replace(/:[^/]+/g, ':param')}`;
    if (seen.has(key)) dupes.push({ key, first: seen.get(key), second: r });
    else seen.set(key, r);
  }
  return dupes;
}

export function summarize(routes) {
  const count = (fn) => {
    const out = {};
    for (const r of routes) out[fn(r)] = (out[fn(r)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
  };
  return {
    total: routes.length,
    byMethod: count((r) => r.method),
    byDomain: count((r) => r.domain),
    byAuth: count((r) => r.auth),
    withPermissions: routes.filter((r) => r.permissions.length).length,
    withBodyDto: routes.filter((r) => r.bodyDto).length,
    withInlineBody: routes.filter((r) => r.bodyInline).length,
    controllers: new Set(routes.map((r) => r.controller)).size,
    duplicates: findDuplicates(routes).map((d) => d.key),
  };
}

/** OpenAPI 3.1 SKELETON: every route, auth and permission metadata, path
 *  params, and the error envelope. Request/response schemas are deliberately
 *  permissive placeholders (x-dto names the DTO class) until DTO fields get
 *  real schema metadata — a skeleton that lies about shapes is worse than
 *  one that admits it. Serving this publicly is a separate decision; this
 *  only generates the document. */
export function toOpenApi(routes) {
  const paths = {};
  for (const r of routes) {
    const oaPath = r.path.replace(/:([^/]+)/g, '{$1}');
    paths[oaPath] ??= {};
    const params = [...r.path.matchAll(/:([^/]+)/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    paths[oaPath][r.method.toLowerCase()] = {
      operationId: `${r.controller}_${r.handler}`,
      tags: [r.domain],
      'x-auth': r.auth,
      ...(r.permissions.length ? { 'x-permissions': r.permissions } : {}),
      ...(r.auth === 'required' || r.auth === 'permissions-only'
        ? { security: [{ bearerAuth: [] }] }
        : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(r.bodyDto
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { type: 'object', additionalProperties: true },
                  'x-dto': r.bodyDto,
                },
              },
            },
          }
        : {}),
      responses: {
        200: { description: 'OK (shape: see API.md / service return type)' },
        default: {
          description: 'Arabic error envelope (LoggingExceptionFilter)',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
            },
          },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title:
        'Diarb Negm API (skeleton — generated, see tools/route-inventory.mjs)',
      version: '0.1.0',
      description:
        'Unversioned legacy surface: paths are served exactly as listed (no /v1 prefix). ' +
        'New breaking changes must add a versioned alias, never mutate these paths.',
    },
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            statusCode: { type: 'integer' },
            message: { type: 'string' },
            error: { type: 'string' },
          },
          required: ['statusCode', 'message'],
        },
      },
    },
  };
}

function toMarkdown(routes) {
  const s = summarize(routes);
  const table = (obj) =>
    Object.entries(obj)
      .map(([k, v]) => `| ${k} | ${v} |`)
      .join('\n');
  return [
    `# Route inventory (generated — do not edit by hand)`,
    ``,
    `Total routes: **${s.total}** across ${s.controllers} controllers. ` +
      `With permission metadata: ${s.withPermissions}. Typed @Body DTO: ${s.withBodyDto}; inline @Body type: ${s.withInlineBody}.`,
    ``,
    `## By method\n\n| method | routes |\n|---|---|\n${table(s.byMethod)}`,
    ``,
    `## By domain (src/ folder)\n\n| domain | routes |\n|---|---|\n${table(s.byDomain)}`,
    ``,
    `## By auth classification\n\n| auth | routes |\n|---|---|\n${table(s.byAuth)}`,
    ``,
    `## Duplicate method+path (param names normalised)`,
    ``,
    s.duplicates.length
      ? s.duplicates.map((d) => `- ${d}`).join('\n')
      : 'None.',
    ``,
    `Full list: \`node tools/route-inventory.mjs --format json\`. ` +
      `OpenAPI skeleton: \`--format openapi\`.`,
    ``,
  ].join('\n');
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const format = args.includes('--format')
    ? args[args.indexOf('--format') + 1]
    : 'md';
  const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
  const srcDir = args.includes('--src')
    ? args[args.indexOf('--src') + 1]
    : join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const routes = inventory(srcDir);
  if (args.includes('--check')) {
    const dupes = findDuplicates(routes);
    const unknown = routes.filter((r) => r.handler === '(unknown)');
    if (dupes.length || unknown.length) {
      for (const d of dupes) {
        console.error(
          `DUPLICATE ${d.key}: ${d.first.file}:${d.first.line} vs ${d.second.file}:${d.second.line}`,
        );
      }
      for (const r of unknown)
        console.error(
          `UNKNOWN HANDLER ${r.method} ${r.path} ${r.file}:${r.line}`,
        );
      process.exit(1);
    }
    console.log(
      `route-inventory check OK: ${routes.length} routes, no duplicates`,
    );
    process.exit(0);
  }
  const text =
    format === 'json'
      ? JSON.stringify({ summary: summarize(routes), routes }, null, 2)
      : format === 'openapi'
        ? JSON.stringify(toOpenApi(routes), null, 2)
        : toMarkdown(routes);
  if (out) {
    // Coverage-infra P2-15: --out confined to repo or /tmp, docs ext.
    const { resolve, sep } = await import('node:path').catch(() => ({}));
    const dest = resolve ? resolve(out) : out;
    const repoRoot = resolve
      ? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
      : '';
    if (
      !/\.(md|json)$/.test(dest) ||
      !(dest.startsWith(repoRoot + sep) || dest.startsWith('/tmp/'))
    ) {
      console.error('--out must be a .md/.json path inside the repo or /tmp');
      process.exit(2);
    }
    writeFileSync(dest, text + '\n');
  } else console.log(text);
}
