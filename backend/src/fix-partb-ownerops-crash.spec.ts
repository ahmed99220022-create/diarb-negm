// Part-B item 8 — owner section «إدارة الوظائف وطلبات الخدمة
// والمعاينات والأطباء» crashed once on first open, worked after reload.
//
// Root cause (verified in source): renderAdmin() builds its menu
// counts with bare `.filter()` on S.listings / S.reports /
// S.complaints (and pendingReviewCount() on S.products /
// S.businesses). loadState() restores S from localStorage and its
// migrations patch only SOME fields — a stale stored state can leave
// those lists null, so the first render throws TypeError and
// render() paints «ماقدرناش نعرض هذه الصفحة». After reload,
// buildServerState repopulates the lists from the server, so it
// works. Fix: `||[]` guards at every unguarded menu count (matching
// the guarded neighbours on the same lines), the same in
// pendingReviewCount/adminProdReview, a typeof-guard on the bare W4
// reference in the refunds count, an in-flight guard on
// w45OwnerOpsLoad (every render used to schedule another 6-way
// load), a __w45 init guard in w45OwnerOps, and — so the next
// one-off crash is diagnosable — render()'s catch now logs the tab
// and the exception instead of swallowing it silently.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

const LOAD_SRC = slice(
  'function w45OwnerOpsLoad(){',
  'function w45OwnerOps(){',
);
// The guard head of w45OwnerOps only (the full 16 KB body needs the
// whole app); the guard is the first two statements of the function.
const OPS_HEAD = (() => {
  const a = HTML.indexOf('function w45OwnerOps(){');
  const b = HTML.indexOf(
    'if(!__w45.loaded.all) setTimeout(w45OwnerOpsLoad, 0);',
    a,
  );
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return (
    HTML.slice(a, b) +
    'if(!__w45.loaded.all) setTimeout(w45OwnerOpsLoad, 0);\n}'
  );
})();

interface W45State {
  jobs: unknown[];
  apps: unknown[];
  seekers: unknown[];
  svcReq: unknown[];
  viewing: unknown[];
  doctors: unknown[];
  loaded: { all?: boolean };
  loading?: boolean;
}

interface OwnerOpsLoadSandbox extends vm.Context {
  console: Console;
  apiGet: () => Promise<unknown[]>;
  getToken: () => string;
  adminTab: string;
  render: () => undefined;
  __w45: W45State;
  w45OwnerOpsLoad?: () => void;
}

interface OwnerOpsSandbox extends vm.Context {
  console: Console;
  setTimeout: () => number;
  w45OwnerOpsLoad: () => undefined;
  window?: OwnerOpsSandbox;
  w45OwnerOps?: () => void;
  __w45?: { jobs: unknown[] };
}

describe('Part-B item 8 — first-open crash guards', () => {
  it('source pins: menu counts and review counts guard null lists', () => {
    expect(HTML).toContain(
      "w9MenuCount((S.listings||[]).filter(function(l){return l.status==='pending';}).length",
    );
    expect(HTML).toContain(
      "w9MenuCount((S.reports||[]).filter(function(r){return r.status==='new';}).length",
    );
    expect(HTML).toContain(
      "w9MenuCount((S.complaints||[]).filter(function(c){return c.status==='new';}).length",
    );
    expect(HTML).toContain(
      "((typeof W4!=='undefined' && W4 && W4.refundsSrv)||[]).filter",
    );
    const prc = slice(
      'function pendingReviewCount(){',
      'function adminProdReview(){',
    );
    expect(prc).toContain('(S.products||[]).filter');
    expect(prc).toContain('(S.businesses||[]).filter');
    const apr = slice(
      'function adminProdReview(){',
      'h += \'<div class="sec-head"><h2>أنشطة جديدة قيد المراجعة',
    );
    expect(apr).toContain('var pb = (S.businesses||[]).filter');
    expect(apr).toContain('var pp = (S.products||[]).filter');
  });

  it('source pins: render() logs the crash instead of swallowing it', () => {
    expect(HTML).toContain("console.error('[render] crash tab='");
    expect(HTML).toContain("typeof adminTab !== 'undefined' ? adminTab : '?'");
  });

  it('w45OwnerOpsLoad fires its 6-way load once while in flight', async () => {
    let calls = 0;
    const sandbox: OwnerOpsLoadSandbox = {
      console,
      apiGet: () => {
        calls++;
        return Promise.resolve([]);
      },
      getToken: () => 'tok',
      adminTab: 'ownerops',
      render: () => undefined,
      __w45: {
        jobs: [],
        apps: [],
        seekers: [],
        svcReq: [],
        viewing: [],
        doctors: [],
        loaded: {},
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(LOAD_SRC, sandbox);
    if (!sandbox.w45OwnerOpsLoad) throw new Error('w45OwnerOpsLoad missing');
    const load: () => void = sandbox.w45OwnerOpsLoad;
    load();
    load(); // second render while the first load is in flight
    load();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(6);
    expect(sandbox.__w45.loaded.all).toBe(true);
    expect(sandbox.__w45.loading).toBe(false);
    // A later load (e.g. after refresh) runs again.
    load();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(12);
  });

  it('w45OwnerOps initialises __w45 when it does not exist yet', () => {
    const sandbox: OwnerOpsSandbox = {
      console,
      setTimeout: () => 0,
      w45OwnerOpsLoad: () => undefined,
    };
    vm.createContext(sandbox);
    sandbox.window = sandbox;
    vm.runInContext(OPS_HEAD, sandbox);
    if (!sandbox.w45OwnerOps) throw new Error('w45OwnerOps missing');
    const w45OwnerOps: () => void = sandbox.w45OwnerOps;
    expect(() => w45OwnerOps()).not.toThrow();
    expect(sandbox.__w45).toBeTruthy();
    expect(sandbox.__w45?.jobs).toEqual([]);
  });
});
