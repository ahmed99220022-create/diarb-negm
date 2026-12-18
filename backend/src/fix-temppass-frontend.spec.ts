// fix-temppass frontend tests — D10 double-fire race + act-as name list.
//
// D10 (live re-check Part B): the owner reset buttons had NO busy guard —
// a second click while the first reset was still in flight issued a
// SECOND temp on the server, and whichever response arrived LAST won the
// dialog. When the responses arrived out of order the dialog showed the
// STALE temp (already overwritten server-side), so the first login
// attempt 401'd. This spec pins single-flight behaviour for both reset
// buttons (member-directory reset + employee temp-password button).
//
// Name list: w8LoadActAsEmployees still calls GET /auth/employees,
// which unified login REMOVED (404) — so S.employees never loads and
// the act-as select shows «لا يوجد موظفون مسجلون بعد». The list must
// come from GET /admin/employees, whose rows carry the name nested as
// user.fullName.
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

const LOADER_SRC = slice(
  'function w8LoadActAsEmployees(){',
  'var __w8orig_actAsBarHTML',
);
const RESET_USER_SRC = slice(
  'window.w4ResetUserPassword = function(userId){',
  '/* ---------- تفعيل حساب بانتظار التفعيل (مالك المنصة بس) — R48 ---------- */',
);
const RESET_EMP_SRC = slice(
  'resetEmpPassword = function(id){',
  'deleteEmployee = function(id){',
);

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('act-as name list — w8LoadActAsEmployees', () => {
  it('source pin: the loader calls GET /admin/employees, never the removed /auth/employees', () => {
    expect(LOADER_SRC).toContain("apiGet('/admin/employees')");
    expect(LOADER_SRC).not.toContain("apiGet('/auth/employees')");
  });

  it('loader maps /admin/employees rows (name nested as user.fullName) into S.employees', async () => {
    const calls: string[] = [];
    const rows = [
      {
        id: 'emp-mona',
        userId: 'u-mona',
        jobTitle: 'موظفة استقبال',
        departmentId: null,
        hireDate: '2026-01-01',
        accountStatus: 'active',
        user: {
          fullName: 'منى عبد الله',
          phone: '01000000200',
          role: 'customer',
          status: 'active',
        },
      },
    ];
    const sandbox: Record<string, unknown> = {
      console,
      W8: { empsLoading: false, empsLoaded: false, empsReloadQueued: false },
      S: { employees: [] as unknown[] },
      apiGet: (p: string) => {
        calls.push(p);
        return Promise.resolve(rows);
      },
      render: () => undefined,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(LOADER_SRC, ctx);
    (
      ctx as unknown as { w8LoadActAsEmployees: () => void }
    ).w8LoadActAsEmployees();
    await tick();
    await tick();
    expect(calls).toEqual(['/admin/employees']);
    const emps = (
      sandbox.S as { employees: { id: string; name: string; title: string }[] }
    ).employees;
    expect(emps).toHaveLength(1);
    expect(emps[0].id).toBe('emp-mona');
    expect(emps[0].name).toBe('منى عبد الله');
    expect(emps[0].title).toBe('موظفة استقبال');
  });
});

function makeResetSandbox() {
  const posts: {
    path: string;
    def: ReturnType<typeof deferred<Record<string, unknown>>>;
  }[] = [];
  const modals: string[] = [];
  const toasts: string[] = [];
  const sandbox: Record<string, unknown> = {
    console,
    window: {},
    W4: { users: {} },
    guardOwnerOnly: () => false,
    guardCode: () => false,
    apiPost: (p: string) => {
      const def = deferred<Record<string, unknown>>();
      posts.push({ path: p, def });
      return def.promise;
    },
    apiGet: () => Promise.resolve([]),
    openModal: (html: string) => {
      modals.push(html);
    },
    closeModal: () => undefined,
    esc: (s: string | number | null | undefined) => String(s ?? ''),
    icon: () => '',
    toast: (m: string) => {
      toasts.push(String(m));
    },
    w4Err: (e: unknown) => {
      toasts.push(String((e as Error)?.message ?? e));
    },
    w4SyncEmployees: () => undefined,
    w4SyncUsers: () => undefined,
    w4EmpById: () => ({ id: 'emp-1' }),
    w4EmpNameOf: () => 'منى عبد الله',
    w4ShowTempPassOnce: () => undefined,
    render: () => undefined,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(RESET_USER_SRC + '\n' + RESET_EMP_SRC, ctx);
  return { ctx, posts, modals, toasts, sandbox };
}

describe('D10 single-flight — owner reset buttons', () => {
  it('w4ResetUserPassword: a second call while the first is in flight issues NO second POST', async () => {
    const { ctx, posts, modals } = makeResetSandbox();
    const fn = (
      ctx as unknown as {
        window: { w4ResetUserPassword: (id: string) => void };
      }
    ).window.w4ResetUserPassword;
    fn('user-1');
    fn('user-1');
    await tick();
    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe('/admin/users/user-1/reset-password');
    posts[0].def.resolve({
      tempPassword: 'Diarb-Temp-Ab12_cd3',
      activated: true,
    });
    await tick();
    await tick();
    expect(modals).toHaveLength(1);
    expect(modals[0]).toContain('Diarb-Temp-Ab12_cd3');
    // After the first round finishes, a new reset is allowed again.
    fn('user-1');
    await tick();
    expect(posts).toHaveLength(2);
  });

  it('w4ResetUserPassword: a failed first attempt clears the guard (retry allowed)', async () => {
    const { ctx, posts } = makeResetSandbox();
    const fn = (
      ctx as unknown as {
        window: { w4ResetUserPassword: (id: string) => void };
      }
    ).window.w4ResetUserPassword;
    fn('user-1');
    await tick();
    expect(posts).toHaveLength(1);
    posts[0].def.reject(new Error('boom'));
    await tick();
    await tick();
    fn('user-1');
    await tick();
    expect(posts).toHaveLength(2);
  });

  it('resetEmpPassword: a second call while the first is in flight issues NO second POST', async () => {
    const { ctx, posts } = makeResetSandbox();
    const fn = (ctx as unknown as { resetEmpPassword: (id: string) => void })
      .resetEmpPassword;
    fn('emp-1');
    fn('emp-1');
    await tick();
    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe('/admin/employees/emp-1/temp-password');
    posts[0].def.resolve({ tempPassword: 'Diarb-Temp-Xy98_zZ2' });
    await tick();
    await tick();
    fn('emp-1');
    await tick();
    expect(posts).toHaveLength(2);
  });
});
