// Team B — offline queue defects (candidate ef30129):
//  1. dnIdemKey lived only in window.__dnIdemKeys: a reload / app kill
//     after the server landed a financial op but the response was lost
//     minted a NEW key on manual retry -> duplicate order/payment.
//  2. No offline mutation queue at all: a mutation attempted offline
//     was simply lost (only an 'offline' toast), with no pending state
//     and no resync on reconnect.
//  3. Offline logout: revokeServerSession was fire-and-forget with
//     retries:0; offline, the server tokenVersion never bumped and
//     nothing retried on reconnect, so a copied token stayed valid.
//
// The queue block is extracted from frontend/index.html between the
// DN-OFFLINE-QUEUE markers and EXECUTED in a vm with stubbed
// localStorage/transport — behaviour, not just source pins. The
// backend half (logout nonce) is a pure module tested directly.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import {
  makeLogoutNonce,
  hashLogoutNonce,
  verifyLogoutNonce,
} from './auth/logout-nonce';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extractBlock(): string {
  const start = HTML.indexOf('/* DN-OFFLINE-QUEUE-START */');
  const end = HTML.indexOf('/* DN-OFFLINE-QUEUE-END */');
  if (start < 0 || end < 0 || end <= start) {
    throw new Error('DN-OFFLINE-QUEUE block markers missing in frontend/index.html');
  }
  return HTML.slice(start, end);
}

function makeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

type Ctx = Record<string, any>;

function boot(storage: ReturnType<typeof makeStorage>, opts: {
  token?: string;
  transport?: (path: string, method: string, body: any, attempt: number, o: any) => Promise<any>;
  fetchImpl?: (url: string, o: any) => Promise<any>;
} = {}): Ctx {
  const calls: any[] = [];
  const ctx: Ctx = {
    console,
    atob,
    btoa,
    setTimeout,
    clearTimeout,
    localStorage: storage,
    sessionStorage: makeStorage(),
    navigator: { onLine: true },
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        appendChild() {},
        addEventListener() {},
        remove() {},
      }),
      body: { appendChild() {} },
      getElementById: () => null,
    },
    toast: jest.fn(),
    API_BASE: 'https://api.example.test',
    getToken: () => opts.token ?? '',
    apiAttempt: (p: string, m: string, b: any, a: number, o: any) => {
      calls.push({ path: p, method: m, body: b, opts: o });
      return opts.transport
        ? opts.transport(p, m, b, a, o)
        : Promise.resolve({ ok: true });
    },
    fetch: opts.fetchImpl ?? (() => Promise.resolve({ ok: true, json: async () => ({}) })),
    __calls: calls,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(extractBlock(), ctx);
  return ctx;
}

const jwt = (claims: Record<string, unknown>) =>
  'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s';

describe('offline queue — idempotency keys survive reload', () => {
  it('same scope+fingerprint returns the SAME key after a reload (no duplicate financial op)', () => {
    const storage = makeStorage();
    const a = boot(storage);
    const k1 = a.dnIdemKey('checkout:v1', 'fp-1');
    // Simulate reload: fresh window, same localStorage.
    const b = boot(storage);
    expect(b.dnIdemKey('checkout:v1', 'fp-1')).toBe(k1);
    // Different intent still mints a new key; confirmed success clears.
    expect(b.dnIdemKey('checkout:v1', 'fp-2')).not.toBe(k1);
    b.dnIdemClear('checkout:v1');
    const c = boot(storage);
    expect(c.dnIdemKey('checkout:v1', 'fp-2')).not.toBe(k1);
  });

  it('persisted fingerprint is hashed, never the raw intent (phone/notes)', () => {
    const storage = makeStorage();
    const a = boot(storage);
    a.dnIdemKey('checkout:v1', '01001234567|secret-note');
    const raw = [...storage.map.values()].join(' ');
    expect(raw).not.toContain('01001234567');
    expect(raw).not.toContain('secret-note');
  });
});

describe('offline queue — enqueue / pending / resync', () => {
  it('only allowlisted idempotent POSTs queue; anything else is refused', () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    expect(ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1', items: [] })).toBe(true);
    expect(ctx.dnOfflineQueueEnqueue('/orders', { items: [] })).toBe(false); // no key -> would duplicate
    expect(ctx.dnOfflineQueueEnqueue('/auth/login', { idempotencyKey: 'k2' })).toBe(false);
    expect(ctx.dnOfflineQueueEnqueue('/subscriptions/s1/record-payment', { idempotencyKey: 'k3' })).toBe(true);
    expect(ctx.dnOfflineQueuePending().length).toBe(2);
  });

  it('enqueue dedupes by path+idempotencyKey (manual retry while queued)', () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    expect(ctx.dnOfflineQueuePending().length).toBe(1);
  });

  it('queue survives reload and resync sends the ORIGINAL key exactly once', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k-orig', items: [1] });
    const b = boot(storage, { token: jwt({ sub: 'u1' }) });
    expect(b.dnOfflineQueuePending().length).toBe(1);
    await b.dnOfflineQueueSync();
    expect(b.__calls.length).toBe(1);
    expect(b.__calls[0].body.idempotencyKey).toBe('k-orig');
    expect(b.__calls[0].opts.__dnQueueReplay).toBe(true);
    expect(b.dnOfflineQueuePending().length).toBe(0);
    await b.dnOfflineQueueSync();
    expect(b.__calls.length).toBe(1); // idempotent resync: nothing left to send
  });

  it('network failure on resync keeps the entry pending (not lost, not duplicated)', async () => {
    const storage = makeStorage();
    const netErr = Object.assign(new Error('net'), { isNetwork: true });
    const ctx = boot(storage, {
      token: jwt({ sub: 'u1' }),
      transport: () => Promise.reject(netErr),
    });
    ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync();
    const pending = ctx.dnOfflineQueuePending();
    expect(pending.length).toBe(1);
    expect(pending[0].state).toBe('pending');
    expect(pending[0].attempts).toBe(1);
  });

  it('a definitive 4xx marks the entry failed and stops auto-retry', async () => {
    const storage = makeStorage();
    const err = Object.assign(new Error('bad'), { status: 409 });
    const ctx = boot(storage, {
      token: jwt({ sub: 'u1' }),
      transport: () => Promise.reject(err),
    });
    ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync();
    expect(ctx.dnOfflineQueuePending()[0].state).toBe('failed');
    await ctx.dnOfflineQueueSync();
    expect(ctx.__calls.length).toBe(1); // no retry loop on a definitive answer
  });

  it('entries bound to another account are held, never sent under a different token', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    const b = boot(storage, { token: jwt({ sub: 'u2' }) });
    await b.dnOfflineQueueSync();
    expect(b.__calls.length).toBe(0);
    expect(b.dnOfflineQueuePending().length).toBe(1);
    // Logged out entirely: also held.
    const c = boot(storage, { token: '' });
    await c.dnOfflineQueueSync();
    expect(c.__calls.length).toBe(0);
  });
});

describe('offline logout — pending revocation completes on reconnect', () => {
  it('persists intent without storing the token, retries, clears on success', async () => {
    const storage = makeStorage();
    let online = false;
    const seen: any[] = [];
    const fetchImpl = (url: string, o: any) => {
      seen.push({ url, body: JSON.parse(o.body) });
      return online
        ? Promise.resolve({ ok: true, json: async () => ({ loggedOut: true }) })
        : Promise.reject(new Error('offline'));
    };
    const tok = jwt({ sub: 'u1', tv: 3, lo: 'nonce-abc' });
    const a = boot(storage, { token: tok, fetchImpl });
    a.dnBeginPendingLogout(tok);
    await a.dnAttemptPendingLogout();
    expect(a.dnPendingLogout()).not.toBeNull(); // still pending while offline
    expect([...storage.map.values()].join(' ')).not.toContain(tok);
    // Reload while still offline: intent survives.
    const b = boot(storage, { token: '', fetchImpl });
    expect(b.dnPendingLogout()).toMatchObject({ sub: 'u1', lo: 'nonce-abc' });
    online = true;
    await b.dnAttemptPendingLogout();
    expect(b.dnPendingLogout()).toBeNull();
    expect(seen[seen.length - 1].url).toContain('/auth/logout-pending');
    expect(seen[seen.length - 1].body).toEqual({ userId: 'u1', nonce: 'nonce-abc' });
  });

  it('a newer sign-in (different lo) supersedes the pending logout', () => {
    const storage = makeStorage();
    const a = boot(storage, {});
    a.dnBeginPendingLogout(jwt({ sub: 'u1', lo: 'old' }));
    a.dnPendingLogoutSupersedeCheck(jwt({ sub: 'u1', lo: 'new' }));
    expect(a.dnPendingLogout()).toBeNull();
  });
});

describe('logout nonce (backend pure module)', () => {
  it('nonce is long/random; only its hash is stored; verify is exact', () => {
    const n1 = makeLogoutNonce();
    const n2 = makeLogoutNonce();
    expect(n1).not.toBe(n2);
    expect(n1.length).toBeGreaterThanOrEqual(32);
    const h = hashLogoutNonce(n1);
    expect(h).not.toContain(n1);
    expect(verifyLogoutNonce(n1, h)).toBe(true);
    expect(verifyLogoutNonce(n2, h)).toBe(false);
    expect(verifyLogoutNonce('', h)).toBe(false);
    expect(verifyLogoutNonce(n1, null)).toBe(false);
    expect(verifyLogoutNonce(n1, 'garbage')).toBe(false);
  });
});

describe('wiring pins', () => {
  it('apiAttempt queues allowlisted network failures and flags err.queued', () => {
    expect(HTML).toContain('dnOfflineQueueEnqueue(path, body)');
    expect(HTML).toContain('queued');
  });
  it('revokeServerSession persists pending logout before attempting', () => {
    const i = HTML.indexOf('function revokeServerSession(){');
    expect(i).toBeGreaterThan(-1);
    expect(HTML.slice(i, i + 900)).toContain('dnBeginPendingLogout');
  });
  it('online event resyncs queue + pending logout', () => {
    expect(HTML).toContain("window.addEventListener('online'");
    const block = extractBlock();
    expect(block).toContain('dnOfflineQueueSync');
    expect(block).toContain('dnAttemptPendingLogout');
  });
  it('backend exposes POST /auth/logout-pending and embeds lo claim', () => {
    const auth = fs.readFileSync(path.join(__dirname, 'auth', 'auth.module.ts'), 'utf-8');
    expect(auth).toContain("@Post('logout-pending')");
    expect(auth).toContain('logoutNonceHash');
  });
});
