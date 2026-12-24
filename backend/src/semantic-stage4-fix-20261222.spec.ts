// Semantic-stage4 fix (2026-12-22): proof per audit item
// P1-S4-1 + P2-S4-1..9 (diarb-negm-merge-stage4-semantic-audit).
// Behavioural where a pure/stubbable surface exists; static pins
// only where execution needs PG/CI (those stay NOT RUN on the
// final union — see the fix report).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { VendorFeesBodyDto } from './body-dtos';
import { parsePagination } from './pagination';

const root = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('frontend/index.html');

describe('P2-S4-2/3 migration twins + verify-chain UQ guard (static; PG NOT RUN here)', () => {
  const semantic2 = read(
    'backend/migrations/semantic2-wallet-reversal-link-20261221.sql',
  );
  const money7 = read('backend/migrations/money-adv7-20261221.sql');
  const verify = read('backend/migrations/verify-chain.sh');
  it('both twins: uuid, fail-closed conversion, no varchar ADD', () => {
    for (const sql of [semantic2, money7]) {
      expect(sql).toContain('ADD COLUMN IF NOT EXISTS "reversesEntryId" uuid');
      expect(sql).not.toContain(
        'ADD COLUMN IF NOT EXISTS "reversesEntryId" varchar',
      );
      expect(sql).toContain('ALTER COLUMN "reversesEntryId" TYPE uuid');
      expect(sql).toContain('RAISE EXCEPTION');
    }
    // Index owned by semantic2 only (adv8 P2-4: duplicate UQ_
    // names across the chain are forbidden by verify-chain).
    expect(semantic2).toContain('UQ_wallet_ledger_reverses_entry');
    expect(money7).not.toContain('CREATE UNIQUE INDEX');
    // money7 is table-guarded by a DO block (empty-DB safe claim
    // is true): the to_regclass NULL return precedes any ALTER,
    // and it creates no index at all (semantic2 owns it).
    expect(money7).toContain("to_regclass('public.wallet_ledger') IS NULL");
    expect(money7.indexOf("to_regclass('public.wallet_ledger')")).toBeLessThan(
      money7.indexOf('ADD COLUMN'),
    );
  });
  it('verify-chain duplicate check covers IDX_ + UQ_ + constraint names', () => {
    expect(verify).toContain('UQ_DUPES=');
    expect(verify).toContain('CON_DUPES=');
    expect(verify).toContain('duplicate UQ_ index names across chain');
    expect(verify).toContain('UQ_wallet_ledger_reverses_entry');
  });
});

describe('P2-S4-4 GitHub harness unified (no experimental-vm-modules)', () => {
  it('ci.yml + run-e2e.sh dropped the flag, kept heap caps', () => {
    for (const f of ['.github/workflows/ci.yml', '.github/ci/run-e2e.sh']) {
      expect(read(f)).not.toContain('--experimental-vm-modules');
      expect(read(f)).toContain('--max-old-space-size=');
    }
  });
});

describe('P2-S4-5 ESM transformer AST rewrite + cache key', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const transformer = require('../test/jest-esm-transformer.cjs') as {
    process: (s: string, p: string) => { code: string };
    getCacheKey: (s: string, p: string) => string;
    _rewriteEsmOnlyConstructs: (s: string, p: string) => string;
  };
  it('strings/comments/templates untouched; real import.meta rewritten', () => {
    const src = [
      "const a = 'import.meta.url require(';",
      '// import.meta.dirname require(',
      'const b = `import.meta.filename`;',
      'const u = import.meta.url;',
      'const d = import.meta.dirname;',
    ].join('\n');
    const out = transformer._rewriteEsmOnlyConstructs(src, 'dep.js');
    expect(out).toContain("'import.meta.url require('");
    expect(out).toContain('// import.meta.dirname require(');
    expect(out).toContain('`import.meta.filename`');
    expect(out).toContain('pathToFileURL(__filename).href');
    expect(out).toContain('const d = __dirname;');
  });
  it('top-level require renamed; property require untouched; shorthand preserved', () => {
    const src = [
      "import { createRequire } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "const x = require('./x.js');",
      'const y = obj.require;',
      'const z = { require: 1 };',
      'const w = { require };',
    ].join('\n');
    const out = transformer._rewriteEsmOnlyConstructs(src, 'dep.js');
    expect(out).toContain('const __esmRequire = createRequire(');
    expect(out).toContain("const x = __esmRequire('./x.js');");
    expect(out).toContain('obj.require');
    expect(out).toContain('{ require: 1 }');
    expect(out).toContain('{ require: __esmRequire }');
    const { code } = transformer.process(src, 'dep.js');
    expect(code).not.toContain('import.meta');
    expect(code).toContain('__esmRequire');
  });
  it('cache key: deterministic, source-sensitive, binds ts version + own content', () => {
    expect(transformer.getCacheKey('a', 'x.js')).toBe(
      transformer.getCacheKey('a', 'x.js'),
    );
    expect(transformer.getCacheKey('a', 'x.js')).not.toBe(
      transformer.getCacheKey('b', 'x.js'),
    );
    const src = read('backend/test/jest-esm-transformer.cjs');
    expect(src).toContain('ts.version');
    expect(src).toContain('readFileSync(__filename)');
    expect(src).not.toContain('jest-esm-transformer-v1');
  });
});

describe('P2-S4-6b pagination ceiling enforced in parsePagination itself', () => {
  it('above-ceiling max/default are clamped to 500', () => {
    expect(parsePagination({ limit: 9999 }, 100, 5000).take).toBe(500);
    expect(parsePagination({}, 5000, 5000).take).toBe(500);
    expect(parsePagination({ limit: 50 }, 100, 500).take).toBe(50);
    expect(parsePagination({ limit: 9999 }).take).toBe(500);
  });
});

describe('P2-S4-7 realtime stale connection cannot touch shared state', () => {
  const start = html.indexOf('var __dnRt');
  const end = html.indexOf('\ntry{\n/* فحص محلي رخيص', start);
  const segment = html.slice(start, end);
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  function harness() {
    const state = { tok: 'A' };
    const fetches: Array<{
      resolve: (v: unknown) => void;
      reject: (e: unknown) => void;
    }> = [];
    const sandbox: Record<string, unknown> = {
      console,
      TextDecoder,
      TextEncoder,
      AbortController,
      API_BASE: '',
      getToken: () => state.tok,
      dnApiHeaders: () => ({}),
      dnCatchLog: () => undefined,
      setTimeout: () => 0,
      fetch: () =>
        new Promise((resolve, reject) => fetches.push({ resolve, reject })),
    };
    vm.createContext(sandbox);
    vm.runInContext(
      segment +
        '\n;globalThis.__rt = __dnRt; globalThis.__connect = dnRtConnect;',
      sandbox,
    );
    return { state, fetches, sandbox };
  }
  const res = (over: Record<string, unknown>) => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: null,
    ...over,
  });

  it('old 401 after account switch does not set deadToken or kill the new ctrl', async () => {
    const { state, fetches, sandbox } = harness();
    (sandbox.__connect as () => void)();
    state.tok = 'B';
    (sandbox.__connect as () => void)();
    const rt = sandbox.__rt as Record<string, unknown>;
    const ctrlB = rt.ctrl;
    expect(ctrlB).toBeTruthy();
    fetches[0].resolve(res({ status: 401, ok: false }));
    await flush();
    expect(rt.deadToken).toBe('');
    expect(rt.ctrl).toBe(ctrlB);
    expect(rt.token).toBe('B');
    // New connection still works and records its cursor.
    const chunk = new TextEncoder().encode('id: 42\nevent: dn\ndata: {}\n\n');
    let readCount = 0;
    fetches[1].resolve(
      res({
        body: {
          getReader: () => ({
            read: () =>
              ++readCount === 1
                ? Promise.resolve({ done: false, value: chunk })
                : new Promise(() => undefined),
          }),
        },
      }),
    );
    await flush();
    expect(rt.lastEventId).toBe('42');
    expect(rt.lastEventToken).toBe('B');
  });

  it('old pump chunk after switch does not overwrite the replay cursor', async () => {
    const { state, fetches, sandbox } = harness();
    (sandbox.__connect as () => void)();
    let resolveRead: (v: unknown) => void = () => undefined;
    fetches[0].resolve(
      res({
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                resolveRead = resolve;
              }),
          }),
        },
      }),
    );
    await flush();
    state.tok = 'B';
    (sandbox.__connect as () => void)();
    const rt = sandbox.__rt as Record<string, unknown>;
    resolveRead({
      done: false,
      value: new TextEncoder().encode('id: 999\nevent: dn\ndata: {}\n\n'),
    });
    await flush();
    expect(rt.lastEventId).not.toBe('999');
    expect(rt.token).toBe('B');
  });
});

describe('P2-S4-8 catch logging + dnCatchLog dedupe by message+site', () => {
  it('simple catch-return without dnCatchLog: only the reject() rethrow remains', () => {
    const simple = [
      ...html.matchAll(/catch\s*\((\w+)\)\s*\{([^{}]*)\}/g),
    ].filter((m) => /\breturn\b/.test(m[2]) && !m[2].includes('dnCatchLog'));
    expect(simple.map((m) => m[0])).toEqual(['catch(e){ reject(e); return; }']);
  });
  it('union invariants intact: escU present, egp(x||0)=0, empty catch=0', () => {
    expect(html.split('escU').length - 1).toBeGreaterThanOrEqual(581);
    expect(html.match(/egp\([^)]*\|\|0\)/g) ?? []).toEqual([]);
    expect(html.match(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/g) ?? []).toEqual([]);
  });
  it('same message at different sites = separate entries; same site dedupes', () => {
    const start = html.indexOf('function dnCatchLog(e){');
    const end = html.indexOf('/* ADV6-UI P2-2', start);
    const sandbox: Record<string, unknown> = {
      window: {},
      console: { debug: () => undefined },
      Date,
    };
    vm.createContext(sandbox);
    vm.runInContext(
      html.slice(start, end) + '\n;globalThis.__log = dnCatchLog;',
      sandbox,
    );
    const log = sandbox.__log as (e: unknown) => void;
    const mk = (frame: string) => {
      const e = new Error('Failed to fetch');
      e.stack = 'Error: Failed to fetch\n    at ' + frame;
      return e;
    };
    log(mk('siteA (index.html:1:1)'));
    log(mk('siteB (index.html:2:1)'));
    log(mk('siteA (index.html:1:1)'));
    const entries = (sandbox.window as Record<string, unknown>)
      .__dnCatchLog as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    expect(entries[0].count).toBe(2);
    expect(String(entries[0].where)).toContain('siteA');
  });
});

describe('P2-S4-9b commissionPercent ceiling (DTO)', () => {
  it('VendorFeesBodyDto rejects 12.345 and 101, accepts 12.34', async () => {
    const bad = await validate(
      plainToInstance(VendorFeesBodyDto, { commissionPercent: 12.345 }),
    );
    expect(bad.length).toBeGreaterThan(0);
    const over = await validate(
      plainToInstance(VendorFeesBodyDto, { commissionPercent: 101 }),
    );
    expect(over.length).toBeGreaterThan(0);
    const ok = await validate(
      plainToInstance(VendorFeesBodyDto, { commissionPercent: 12.34 }),
    );
    expect(ok).toEqual([]);
    // Service-level guard for direct callers bypassing the DTO.
    expect(read('backend/src/people/people.module.ts')).toContain(
      'dto.commissionPercent !== undefined',
    );
  });
});
