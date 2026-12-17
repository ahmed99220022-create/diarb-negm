// Offline confirmCash local-paid fallback defect (above ac8d9fb):
// confirmCash(id) only took the server path when the vendor had a
// uuid AND a loaded server subscription (W4.subsByVendor[id]) AND a
// token. A SERVER vendor missing any of those (subs not loaded yet /
// load failed, or no token) fell through to the local-only fallback:
//   s.status = 'paid'; b.active = true; saveState(); toast('...مدفوع')
// i.e. the UI showed PAID offline with nothing sent and nothing
// queued — the server ledger never moved, and the false local state
// persisted. A server vendor must instead refuse (no sub id / no
// token: nothing queueable) or queue via the allowlisted
// mark-cash-paid POST, and must NEVER show paid before the server
// confirms. The genuine local-only (seed/demo, no uuid) fallback
// stays.
//
// confirmCash is extracted from frontend/index.html and EXECUTED in
// a vm with stubbed globals — behaviour, not just source pins.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extractConfirmCash(): string {
  const start = HTML.indexOf('function confirmCash(id){');
  const end = HTML.indexOf('\nfunction suspendBiz(id){', start);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error('confirmCash function not found in frontend/index.html');
  }
  return HTML.slice(start, end);
}

type Biz = {
  id: string;
  uuid?: string;
  name: string;
  cat: string;
  active: boolean;
};
type Sub = {
  status: string;
  graceExtra: number;
  reminders: number;
  lastReminder: string;
  fromServer?: boolean;
  serverSub?: { id: string };
};
type Call = { path: string; body: Record<string, unknown> };
type Toast = { msg: string; isErr: boolean };
type Ctx = Record<string, unknown> & {
  __calls: Call[];
  __toasts: Toast[];
  confirmCash: (id: string) => void;
  saveState: jest.Mock;
  dnIdemClear: jest.Mock;
};

function boot(opts: {
  biz: Biz;
  sub: Sub;
  subsByVendor?: Record<string, { id: string }>;
  token?: string;
  apiPostImpl?: (p: string, body: Record<string, unknown>) => Promise<unknown>;
}): Ctx {
  const calls: Call[] = [];
  const toasts: Toast[] = [];
  const ctx: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    guardPerm: () => false,
    bizOf: (id: string) => (opts.biz && opts.biz.id === id ? opts.biz : null),
    S: {
      subs: { [opts.biz.id]: opts.sub },
      tiers: { food: 300 },
    },
    W4: { subsByVendor: opts.subsByVendor ?? {} },
    getToken: () => opts.token ?? '',
    apiPost: (p: string, body: Record<string, unknown>) => {
      calls.push({ path: p, body });
      return opts.apiPostImpl
        ? opts.apiPostImpl(p, body)
        : Promise.resolve({ ok: true });
    },
    dnIdemKey: (scope: string) => 'idem-' + scope,
    dnIdemClear: jest.fn(),
    refreshServerVendors: () => Promise.resolve(),
    w4SyncSubs: () => Promise.resolve(),
    w11RefreshDues: () => Promise.resolve(),
    addLog: jest.fn(),
    render: jest.fn(),
    saveState: jest.fn(),
    egp: (n: number) => n + ' ج.م',
    srvErrMsg: (err: unknown, fallback: string) =>
      typeof err === 'object' &&
      err !== null &&
      (err as { isNetwork?: unknown }).isNetwork
        ? 'ماقدرناش نتصل بالمنصة… حاول تاني'
        : fallback,
    toast: (msg: string, isErr?: boolean) =>
      toasts.push({ msg: String(msg), isErr: !!isErr }),
    __calls: calls,
    __toasts: toasts,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(extractConfirmCash(), ctx);
  return ctx as Ctx;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const toastText = (ctx: Ctx) => ctx.__toasts.map((t) => t.msg).join(' | ');

const serverBiz = () => ({
  id: 'vendor-uuid-1',
  uuid: 'vendor-uuid-1',
  name: 'مطعم خادم',
  cat: 'food',
  active: false,
});
const lateSub = (extra: Partial<Sub> = {}): Sub => ({
  status: 'late',
  graceExtra: 3,
  reminders: 1,
  lastReminder: '',
  ...extra,
});

describe('offline confirmCash — server vendor never shows local paid', () => {
  it('server vendor + token but NO loaded subscription: refuses, no local paid, nothing sent', async () => {
    const biz = serverBiz();
    const sub = lateSub({ fromServer: true });
    const ctx = boot({ biz, sub, subsByVendor: {}, token: 'tok' });
    ctx.confirmCash(biz.id);
    await flush();
    expect(sub.status).toBe('late'); // NOT 'paid'
    expect(sub.graceExtra).toBe(3);
    expect(biz.active).toBe(false); // NOT reactivated locally
    expect(ctx.__calls.length).toBe(0); // no sub id -> nothing queueable
    expect(ctx.saveState).not.toHaveBeenCalled(); // false state never persisted
    expect(toastText(ctx)).toContain('ماتسجلش مدفوع');
    expect(ctx.__toasts[0].isErr).toBe(true);
  });

  it('server vendor + subscription but NO token: refuses, no local paid, nothing sent/queued', async () => {
    const biz = serverBiz();
    const sub = lateSub({ fromServer: true, serverSub: { id: 'sub-1' } });
    const ctx = boot({
      biz,
      sub,
      subsByVendor: { [biz.id]: { id: 'sub-1' } },
      token: '',
    });
    ctx.confirmCash(biz.id);
    await flush();
    expect(sub.status).toBe('late');
    expect(biz.active).toBe(false);
    expect(ctx.__calls.length).toBe(0); // guest op could never replay authenticated
    expect(ctx.saveState).not.toHaveBeenCalled();
    expect(toastText(ctx)).toContain('ماتسجلش مدفوع');
    expect(ctx.__toasts[0].isErr).toBe(true);
  });

  it('server-marked sub (fromServer/serverSub) without uuid + no token: still refuses local paid', async () => {
    const biz = {
      id: 'b-food1',
      name: 'نشاط خادم',
      cat: 'food',
      active: false,
    };
    const sub = lateSub({ fromServer: true, serverSub: { id: 'sub-1' } });
    const ctx = boot({ biz, sub, subsByVendor: {}, token: '' });
    ctx.confirmCash(biz.id);
    await flush();
    expect(sub.status).toBe('late');
    expect(biz.active).toBe(false);
    expect(ctx.__calls.length).toBe(0);
    expect(ctx.saveState).not.toHaveBeenCalled();
  });

  it('offline with sub+token: queues via allowlisted mark-cash-paid, shows pending — never paid', async () => {
    const biz = serverBiz();
    const sub = lateSub({ fromServer: true });
    const queuedErr = Object.assign(new Error('net'), {
      isNetwork: true,
      queued: true,
    });
    const ctx = boot({
      biz,
      sub,
      subsByVendor: { [biz.id]: { id: 'sub-1' } },
      token: 'tok',
      apiPostImpl: () => Promise.reject(queuedErr),
    });
    ctx.confirmCash(biz.id);
    await flush();
    expect(ctx.__calls.length).toBe(1);
    expect(ctx.__calls[0].path).toBe('/subscriptions/sub-1/mark-cash-paid');
    expect(ctx.__calls[0].body.idempotencyKey).toBeTruthy();
    expect(sub.status).toBe('late'); // pending, NOT paid
    expect(biz.active).toBe(false);
    expect(ctx.saveState).not.toHaveBeenCalled();
    expect(toastText(ctx)).toContain('اتحفظ');
    expect(toastText(ctx)).toContain('مش مدفوع');
    expect(toastText(ctx)).not.toContain('الحالة: مدفوع');
  });

  it('subscription known only via S.subs.serverSub (subsByVendor not filled): still server path, queues offline', async () => {
    const biz = serverBiz();
    const sub = lateSub({ fromServer: true, serverSub: { id: 'sub-9' } });
    const queuedErr = Object.assign(new Error('net'), {
      isNetwork: true,
      queued: true,
    });
    const ctx = boot({
      biz,
      sub,
      subsByVendor: {},
      token: 'tok',
      apiPostImpl: () => Promise.reject(queuedErr),
    });
    ctx.confirmCash(biz.id);
    await flush();
    expect(ctx.__calls.length).toBe(1);
    expect(ctx.__calls[0].path).toBe('/subscriptions/sub-9/mark-cash-paid');
    expect(sub.status).toBe('late');
    expect(biz.active).toBe(false);
    expect(toastText(ctx)).toContain('مش مدفوع');
  });

  it('offline and NOT queued (queue refused): error toast, still never paid', async () => {
    const biz = serverBiz();
    const sub = lateSub({ fromServer: true });
    const netErr = Object.assign(new Error('net'), {
      isNetwork: true,
      queued: false,
      queueRefusal: 'full',
    });
    const ctx = boot({
      biz,
      sub,
      subsByVendor: { [biz.id]: { id: 'sub-1' } },
      token: 'tok',
      apiPostImpl: () => Promise.reject(netErr),
    });
    ctx.confirmCash(biz.id);
    await flush();
    expect(sub.status).toBe('late');
    expect(biz.active).toBe(false);
    expect(ctx.saveState).not.toHaveBeenCalled();
    expect(ctx.__toasts.some((t) => t.isErr)).toBe(true);
    expect(toastText(ctx)).not.toContain('الحالة: مدفوع');
  });

  it('online success: paid is claimed only after the server confirms', async () => {
    const biz = serverBiz();
    const sub = lateSub({ fromServer: true });
    const ctx = boot({
      biz,
      sub,
      subsByVendor: { [biz.id]: { id: 'sub-1' } },
      token: 'tok',
      apiPostImpl: () => Promise.resolve({ ok: true }),
    });
    ctx.confirmCash(biz.id);
    await flush();
    await flush();
    expect(ctx.__calls.length).toBe(1);
    expect(ctx.__calls[0].path).toBe('/subscriptions/sub-1/mark-cash-paid');
    expect(ctx.dnIdemClear).toHaveBeenCalled();
    expect(toastText(ctx)).toContain('مدفوع');
  });

  it('genuine local-only vendor (seed/demo, no server markers): local fallback unchanged', async () => {
    const biz = {
      id: 'b-food1',
      name: 'مطعم تجريبي',
      cat: 'food',
      active: false,
    };
    const sub = lateSub();
    const ctx = boot({ biz, sub, subsByVendor: {}, token: '' });
    ctx.confirmCash(biz.id);
    await flush();
    expect(ctx.__calls.length).toBe(0);
    expect(sub.status).toBe('paid');
    expect(biz.active).toBe(true);
    expect(ctx.saveState).toHaveBeenCalled();
  });
});
