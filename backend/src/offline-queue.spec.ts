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
    throw new Error(
      'DN-OFFLINE-QUEUE block markers missing in frontend/index.html',
    );
  }
  // Final merge: the pending-logout implementation is single-sourced
  // with the session code (sid primary + absorbed nonce); prepend
  // that real slice so the queue block executes as in the browser.
  const pStart = HTML.indexOf('var DN_PENDING_LOGOUT_KEY');
  const pEnd = HTML.indexOf('function dnScheduleRefresh');
  if (pStart < 0 || pEnd <= pStart)
    throw new Error('pending-logout slice missing');
  const hStart = HTML.indexOf('function dnApiHeaders(');
  const hEnd = HTML.indexOf('function dnAppBasePath');
  const headers = hStart >= 0 && hEnd > hStart ? HTML.slice(hStart, hEnd) : '';
  return (
    headers + '\n' + HTML.slice(pStart, pEnd) + '\n' + HTML.slice(start, end)
  );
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

// D-1: queue bodies are AES-GCM encrypted under a non-extractable
// key in IndexedDB; harness provides real WebCrypto + fake IDB
// (backing shared per storage object so "reload" boots keep keys).
import { webcrypto } from 'crypto';
type IdbRequest = {
  result: unknown;
  error: unknown;
  onsuccess: ((e: { target: IdbRequest }) => void) | null;
  onerror: ((e: { target: IdbRequest }) => void) | null;
  onupgradeneeded?: ((e: { target: IdbRequest }) => void) | null;
  onblocked?: ((e: { target: IdbRequest }) => void) | null;
};
const __idbBackings = new WeakMap<object, Map<string, unknown>>();
function makeFakeIdb(storage: object) {
  if (!__idbBackings.has(storage)) __idbBackings.set(storage, new Map());
  const backing = __idbBackings.get(storage)!;
  const req = (produce: () => unknown): IdbRequest => {
    const r: IdbRequest = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    setTimeout(() => {
      try {
        r.result = produce();
        if (r.onsuccess) r.onsuccess({ target: r });
      } catch (e) {
        r.error = e;
        if (r.onerror) r.onerror({ target: r });
      }
    }, 0);
    return r;
  };
  const db = {
    objectStoreNames: { contains: (n: string) => backing.has('__store__' + n) },
    createObjectStore: (n: string) => {
      backing.set('__store__' + n, true);
      return {};
    },
    transaction: (store: string) => ({
      objectStore: () => ({
        get: (k: string) => req(() => backing.get(store + ':' + k)),
        put: (v: unknown, k: string) =>
          req(() => {
            backing.set(store + ':' + k, v);
            return k;
          }),
        add: (v: unknown, k: string) =>
          req(() => {
            if (backing.has(store + ':' + k))
              throw new Error('ConstraintError');
            backing.set(store + ':' + k, v);
            return k;
          }),
        delete: (k: string) =>
          req(() => {
            backing.delete(store + ':' + k);
          }),
      }),
    }),
    close: () => {},
  };
  return {
    open: () => {
      const r: IdbRequest = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      setTimeout(() => {
        if (!db.objectStoreNames.contains('keys') && r.onupgradeneeded)
          r.onupgradeneeded({ target: r });
        if (r.onsuccess) r.onsuccess({ target: r });
      }, 0);
      return r;
    },
  };
}

type QueueBody = Record<string, unknown> & {
  idempotencyKey?: string;
  notes?: string;
  items?: unknown[];
};
type PendingEntry = {
  body: QueueBody;
  state?: string;
  attempts?: number;
  subH?: string;
  [key: string]: unknown;
};
type ApiCall = {
  path: string;
  method: string;
  body: QueueBody;
  opts: { __dnQueueReplay?: boolean };
};
type FetchResult = {
  ok: boolean;
  json?: () => Promise<unknown>;
};
type Ctx = {
  console: Console;
  atob: typeof atob;
  btoa: typeof btoa;
  TextEncoder: typeof TextEncoder;
  TextDecoder: typeof TextDecoder;
  crypto: typeof webcrypto;
  indexedDB: ReturnType<typeof makeFakeIdb>;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  localStorage: ReturnType<typeof makeStorage>;
  sessionStorage: ReturnType<typeof makeStorage>;
  navigator: { onLine: boolean };
  document: Record<string, unknown>;
  toast: jest.Mock;
  API_BASE: string;
  getToken: () => string;
  apiAttempt: (
    p: string,
    m: string,
    b: QueueBody,
    a: number,
    o: ApiCall['opts'],
  ) => Promise<unknown>;
  fetch: (url: string, o?: { body: string }) => Promise<FetchResult>;
  __calls: ApiCall[];
  window?: Ctx;
  globalThis?: Ctx;
  __stubGetToken?: () => string;
  render?: jest.Mock;
  dnIdemKey: (scope: string, fp: string) => string;
  dnIdemClear: (scope: string) => unknown;
  dnIdemHash: (s: string) => string;
  dnIdemSave: (v: unknown) => boolean;
  dnIdemPersistFailed: () => boolean;
  dnOfflineQueueInit: () => Promise<unknown>;
  dnOfflineQueueEnqueue: (path: string, body: QueueBody) => Promise<boolean>;
  dnOfflineQueuePending: () => PendingEntry[];
  dnOfflineQueueSync: (force?: boolean) => Promise<unknown>;
  dnOfflineQueueLastRefusal: () => unknown;
  dnOfflineQueueDiscardAll: () => unknown;
  dnOfflineQueuePurgeAccount: (sub: string) => number;
  dnOfflineQueuePurgeOnSwitch: (a: string, b: string) => number;
  dnBeginPendingLogout: (tok: string) => unknown;
  dnAttemptPendingLogout: () => Promise<unknown>;
  dnPendingLogout: () => unknown;
  dnPendingLogoutSupersedeCheck: (tok: string) => unknown;
  [key: string]: unknown;
};

function boot(
  storage: ReturnType<typeof makeStorage>,
  opts: {
    token?: string;
    tokenFn?: () => string;
    transport?: (
      path: string,
      method: string,
      body: QueueBody,
      attempt: number,
      o: ApiCall['opts'],
    ) => Promise<unknown>;
    fetchImpl?: (url: string, o: { body: string }) => Promise<FetchResult>;
  } = {},
): Ctx {
  const calls: ApiCall[] = [];
  const ctx = {
    console,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    crypto: webcrypto,
    indexedDB: makeFakeIdb(storage),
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
    getToken: () => (opts.tokenFn ? opts.tokenFn() : (opts.token ?? '')),
    apiAttempt: (
      p: string,
      m: string,
      b: QueueBody,
      a: number,
      o: ApiCall['opts'],
    ) => {
      calls.push({ path: p, method: m, body: b, opts: o });
      return opts.transport
        ? opts.transport(p, m, b, a, o)
        : Promise.resolve({ ok: true });
    },
    fetch:
      opts.fetchImpl ??
      (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    __calls: calls,
  } as unknown as Ctx;
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.__stubGetToken = ctx.getToken;
  vm.createContext(ctx);
  // The prepended session slice defines the real getToken (memory
  // token); restore the harness stub so queue tests control claims.
  vm.runInContext(
    'var __dnAccessToken = "";\n' +
      extractBlock() +
      '\ngetToken = __stubGetToken;',
    ctx,
  );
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
    return Promise.resolve();
  });

  it('persisted fingerprint is hashed, never the raw intent (phone/notes)', () => {
    const storage = makeStorage();
    const a = boot(storage);
    a.dnIdemKey('checkout:v1', '01001234567|secret-note');
    const raw = [...storage.map.values()].join(' ');
    expect(raw).not.toContain('01001234567');
    expect(raw).not.toContain('secret-note');
    return Promise.resolve();
  });
});

describe('offline queue — enqueue / pending / resync', () => {
  it('only allowlisted idempotent POSTs queue; anything else is refused', async () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', {
        idempotencyKey: 'k1',
        items: [],
      }),
    ).toBe(true);
    expect(await ctx.dnOfflineQueueEnqueue('/orders', { items: [] })).toBe(
      false,
    ); // no key -> would duplicate
    expect(
      await ctx.dnOfflineQueueEnqueue('/auth/login', { idempotencyKey: 'k2' }),
    ).toBe(false);
    expect(
      await ctx.dnOfflineQueueEnqueue('/subscriptions/s1/record-payment', {
        idempotencyKey: 'k3',
      }),
    ).toBe(true);
    expect(ctx.dnOfflineQueuePending().length).toBe(2);
  });

  it('enqueue dedupes by path+idempotencyKey (manual retry while queued)', async () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    expect(ctx.dnOfflineQueuePending().length).toBe(1);
  });

  it('queue survives reload and resync sends the ORIGINAL key exactly once', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    await a.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k-orig',
      items: [1],
    });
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
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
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
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync();
    expect(ctx.dnOfflineQueuePending()[0].state).toBe('failed');
    await ctx.dnOfflineQueueSync();
    expect(ctx.__calls.length).toBe(1); // no retry loop on a definitive answer
  });

  it('entries bound to another account are held, never sent under a different token', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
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
    const seen: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (url: string, o: { body: string }) => {
      seen.push({ url, body: JSON.parse(o.body) as unknown });
      return online
        ? Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ loggedOut: true }),
          })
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
    expect(seen[seen.length - 1].body).toEqual({
      userId: 'u1',
      nonce: 'nonce-abc',
    });
  });

  it('a newer sign-in does NOT discard the pending logout (old token is not revoked by re-login)', () => {
    const storage = makeStorage();
    const a = boot(storage, {});
    a.dnBeginPendingLogout(jwt({ sub: 'u1', lo: 'old' }));
    a.dnPendingLogoutSupersedeCheck(jwt({ sub: 'u1', lo: 'new' }));
    expect(a.dnPendingLogout()).toMatchObject({ sub: 'u1', lo: 'old' });
    // Account switch likewise: the nonce still revokes u1 server-side.
    a.dnPendingLogoutSupersedeCheck(jwt({ sub: 'u2', lo: 'other' }));
    expect(a.dnPendingLogout()).toMatchObject({ sub: 'u1', lo: 'old' });
    return Promise.resolve();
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
    return Promise.resolve();
  });
});

describe('offline 0168760 integration defects', () => {
  it('guest (no sub) ops are never queued — they could replay unauthenticated or be held forever', async () => {
    const ctx = boot(makeStorage(), { token: '' });
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' }),
    ).toBe(false);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
  });

  it('dedupe is account-scoped: same key under another account is its own entry', async () => {
    const storage = makeStorage();
    let tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, { tokenFn: () => tok });
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' }),
    ).toBe(true);
    tok = jwt({ sub: 'u2' });
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' }),
    ).toBe(true);
    const q = ctx.dnOfflineQueuePending();
    expect(q.length).toBe(2);
    expect(new Set(q.map((e) => e.subH)).size).toBe(2); // D-1: sub itself never stored/exposed for other account
  });

  it('persisted idem keys are account-bound on a shared device', () => {
    const storage = makeStorage();
    let tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, { tokenFn: () => tok });
    const k1 = ctx.dnIdemKey('checkout:v1', 'fp-1');
    tok = jwt({ sub: 'u2' });
    expect(ctx.dnIdemKey('checkout:v1', 'fp-1')).not.toBe(k1);
    tok = jwt({ sub: 'u1' });
    expect(ctx.dnIdemKey('checkout:v1', 'fp-1')).toBe(k1);
    return Promise.resolve();
  });

  it('account switch mid-sync never sends the old account entries under the new token', async () => {
    const storage = makeStorage();
    let tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, {
      tokenFn: () => tok,
      transport: () => {
        tok = jwt({ sub: 'u2' });
        return Promise.resolve({ ok: true });
      },
    });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k2' });
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(1);
    expect(ctx.dnOfflineQueuePending().length).toBe(1);
    tok = jwt({ sub: 'u1' }); // body view is account-bound (D-1)
    expect(ctx.dnOfflineQueuePending()[0].body.idempotencyKey).toBe('k2');
  });

  it('401 (revoked/suspended) purges the entry — no stale execution after a later re-login', async () => {
    const storage = makeStorage();
    const err = Object.assign(new Error('revoked'), { status: 401 });
    const ctx = boot(storage, {
      token: jwt({ sub: 'u1' }),
      transport: () => Promise.reject(err),
    });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
    expect([...storage.map.values()].join(' ')).not.toContain('k1');
  });

  it('queue sync is held while a pending logout for the same account stands', async () => {
    const storage = makeStorage();
    const tok = jwt({ sub: 'u1', lo: 'nonce-1' });
    const ctx = boot(storage, { token: tok });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    ctx.dnBeginPendingLogout(tok);
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(0);
    expect(ctx.dnOfflineQueuePending().length).toBe(1);
  });

  it('cancel discards only the current account entries, never another account held ops', async () => {
    const storage = makeStorage();
    let tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, { tokenFn: () => tok });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    tok = jwt({ sub: 'u2' });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k2' });
    ctx.dnOfflineQueueDiscardAll();
    const q = ctx.dnOfflineQueuePending();
    expect(q.length).toBe(1);
    tok = jwt({ sub: 'u1' });
    await ctx.dnOfflineQueueInit();
    expect(ctx.dnOfflineQueuePending()[0].body.idempotencyKey).toBe('k1');
  });

  it('enqueue reports failure when persistence fails (quota) instead of claiming queued', async () => {
    const storage = makeStorage();
    const orig = storage.setItem;
    storage.setItem = (k: string, v: string) => {
      if (k === 'dn-offline-queue-v1') throw new Error('QuotaExceeded');
      return orig(k, v);
    };
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }) });
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' }),
    ).toBe(false);
  });

  it('expired entries are purged from storage, not merely filtered from view', () => {
    const storage = makeStorage();
    storage.setItem(
      'dn-offline-queue-v1',
      JSON.stringify([
        {
          id: 'q-old',
          path: '/orders',
          body: { idempotencyKey: 'k-old', notes: 'secret' },
          sub: 'u1',
          state: 'pending',
          attempts: 0,
          createdAt: Date.now() - 8 * 24 * 3600 * 1000,
        },
      ]),
    );
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }) });
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
    expect(storage.getItem('dn-offline-queue-v1')).not.toContain('secret');
    return Promise.resolve();
  });
});

describe('wiring pins', () => {
  it('apiAttempt queues allowlisted network failures and flags err.queued', () => {
    expect(HTML).toContain('dnOfflineQueueEnqueue(path, body)');
    expect(HTML).toContain('queued');
    return Promise.resolve();
  });
  it('revokeServerSession persists pending logout before attempting', () => {
    const i = HTML.indexOf('function revokeServerSession(){');
    expect(i).toBeGreaterThan(-1);
    expect(HTML.slice(i, i + 900)).toContain('dnBeginPendingLogout');
    return Promise.resolve();
  });
  it('online event resyncs queue + pending logout', () => {
    expect(HTML).toContain("window.addEventListener('online'");
    const block = extractBlock();
    expect(block).toContain('dnOfflineQueueSync');
    expect(block).toContain('dnAttemptPendingLogout');
    return Promise.resolve();
  });
  it('backend exposes POST /auth/logout-pending and embeds lo claim', () => {
    const auth = fs.readFileSync(
      path.join(__dirname, 'auth', 'auth.module.ts'),
      'utf-8',
    );
    expect(auth).toContain("@Post('logout-pending')");
    expect(auth).toContain('logoutNonceHash');
    return Promise.resolve();
  });
});

describe('offline blockers closure 2026-12-14 (OFF-09/10/13/15/16/17/20)', () => {
  it('OFF-09: logout purge removes that account queue bodies (incl. failed) from storage, keeps other account', async () => {
    const storage = makeStorage();
    let tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, { tokenFn: () => tok });
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      notes: 'secret-u1',
    });
    tok = jwt({ sub: 'u2' });
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k2',
      notes: 'keep-u2',
    });
    expect(typeof ctx.dnOfflineQueuePurgeAccount).toBe('function');
    expect(ctx.dnOfflineQueuePurgeAccount('u1')).toBe(1);
    const raw = storage.getItem('dn-offline-queue-v1') || '';
    expect(raw).not.toContain('secret-u1');
    expect(raw).not.toContain('keep-u2'); // D-1: kept entry is ciphertext, not plaintext
    expect((JSON.parse(raw) as unknown[]).length).toBe(1);
  });

  it('OFF-09: account switch purges previous account queue; same-account re-login does not', async () => {
    const storage = makeStorage();
    const tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, { tokenFn: () => tok });
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      notes: 'secret-u1',
    });
    expect(
      ctx.dnOfflineQueuePurgeOnSwitch(
        jwt({ sub: 'u1' }),
        jwt({ sub: 'u1', tv: 2 }),
      ),
    ).toBe(0);
    expect(ctx.dnOfflineQueuePending().length).toBe(1);
    expect(
      ctx.dnOfflineQueuePurgeOnSwitch(jwt({ sub: 'u1' }), jwt({ sub: 'u2' })),
    ).toBe(1);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
    expect(storage.getItem('dn-offline-queue-v1') || '').not.toContain(
      'secret-u1',
    );
    // wiring: setToken + revokeServerSession actually call the purge
    expect(HTML).toContain('dnOfflineQueuePurgeOnSwitch');
    const i = HTML.indexOf('function revokeServerSession(){');
    expect(HTML.slice(i, i + 1400)).toContain('dnOfflineQueuePurgeAccount');
  });

  it('OFF-15: >256KB by BYTES (Arabic) is refused with a distinct not-saved reason + toast, never claimed queued', async () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    const body = { idempotencyKey: 'k-big', notes: 'ع'.repeat(140000) }; // 140k chars < 262144, ~280KB bytes
    expect(JSON.stringify(body).length).toBeLessThan(262144);
    expect(await ctx.dnOfflineQueueEnqueue('/orders', body)).toBe(false);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
    expect(ctx.dnOfflineQueueLastRefusal()).toMatchObject({
      reason: 'too-large',
    });
    const toasts = ctx.toast.mock.calls
      .map((c: unknown[]) => (typeof c[0] === 'string' ? c[0] : ''))
      .join(' ');
    expect(toasts).toContain('ماتحفظتش');
    expect(HTML).toContain('queueRefusal');
  });

  it('OFF-15: 21st entry refused with reason full + distinct toast', async () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    for (let i = 0; i < 20; i++) {
      expect(
        await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k' + i }),
      ).toBe(true);
    }
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k21' }),
    ).toBe(false);
    expect(ctx.dnOfflineQueueLastRefusal()).toMatchObject({ reason: 'full' });
  });

  it('OFF-17: fingerprint hash is wider than 32-bit and legacy persisted keys still resolve (no duplicate on upgrade)', () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    const h = a.dnIdemHash('some-intent');
    expect(h.split(':')[0].length).toBeGreaterThan(8); // > FNV-1a 32-bit hex
    // legacy entry written by the old FNV hash
    let lh = 0x811c9dc5;
    const s = 'legacy-intent';
    for (let i = 0; i < s.length; i++) {
      lh ^= s.charCodeAt(i);
      lh = (lh * 0x01000193) >>> 0;
    }
    storage.setItem(
      'dn-idem-keys-v1',
      JSON.stringify({
        'u1|checkout:v1': {
          h: lh.toString(16) + ':' + s.length,
          key: 'idem-legacy',
          at: Date.now(),
        },
      }),
    );
    const b = boot(storage, { token: jwt({ sub: 'u1' }) });
    expect(b.dnIdemKey('checkout:v1', 'legacy-intent')).toBe('idem-legacy');
    return Promise.resolve();
  });

  it('OFF-10: idem save failure is signalled, not swallowed', () => {
    const storage = makeStorage();
    const orig = storage.setItem;
    storage.setItem = (k: string, v: string) => {
      if (k === 'dn-idem-keys-v1') throw new Error('QuotaExceeded');
      return orig(k, v);
    };
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }) });
    expect(ctx.dnIdemSave({})).toBe(false);
    const k = ctx.dnIdemKey('checkout:v1', 'fp-1');
    expect(k).toBeTruthy();
    expect(ctx.dnIdemPersistFailed()).toBe(true);
    // revoke path warns when pending-logout persist fails
    const i = HTML.indexOf('function revokeServerSession(){');
    expect(HTML.slice(i, i + 1600)).toContain('dnBeginPendingLogout(tok)');
    expect(HTML.slice(i, i + 1600)).toMatch(/pendingOk|persisted/);
    return Promise.resolve();
  });

  it('OFF-20: cancel during sync stops not-yet-dispatched entries; in-flight success is reported honestly', async () => {
    const storage = makeStorage();
    const ctx: Ctx = boot(storage, {
      token: jwt({ sub: 'u1' }),
      transport: () => {
        ctx.dnOfflineQueueDiscardAll();
        return Promise.resolve({ ok: true });
      },
    });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k2' });
    ctx.toast.mockClear();
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(1); // k2 never dispatched after cancel
    const toasts = ctx.toast.mock.calls
      .map((c: unknown[]) => (typeof c[0] === 'string' ? c[0] : ''))
      .join(' ');
    expect(toasts).toContain('اتبعتت فعلًا'); // in-flight one: honest, not "cancelled"
  });

  it('OFF-16: successful resync refreshes the UI instead of only a generic toast', async () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    ctx.render = jest.fn();
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.render).toHaveBeenCalled();
  });

  it('OFF-13: finance idem fingerprints include amount/method/period intent, not just resource id', () => {
    // commission: amount + method
    expect(HTML).toMatch(
      /dnIdemKey\('comm-' \+ vendorId, \[vendorId, amount, method\]/,
    );
    // delivery-company payment: kind + amount + method + month
    expect(HTML).toMatch(
      /dnIdemKey\('dcp-' \+ id, \[id, kind, amount, method, month\]/,
    );
    // record-payment: method + calendar month
    expect(HTML).toMatch(/dnIdemKey\('recpay-' \+ subId, \[subId, method,/);
    // cash-paid: months + calendar month
    expect(HTML).toMatch(/dnIdemKey\('cashpaid-' \+ subId, \[subId,/);
    expect(HTML).not.toContain(
      "dnIdemKey('comm-' + vendorId, 'comm-' + vendorId)",
    );
    expect(HTML).not.toContain("dnIdemKey('dcp-' + id, 'dcp-' + id)");
    return Promise.resolve();
  });
});

describe('PWA extra queue fixes (2026-12-21)', () => {
  type Extra = {
    dnOfflineQueueSaveRecords: (r: unknown[]) => boolean;
    dnOfflineQueueRecords: () => Array<Record<string, unknown>>;
    dnOfflineQueueConfirm: (id: string) => void;
    dnQueueScheduleRetry: () => void;
  };
  const extra = (ctx: Ctx) => ctx as unknown as Extra;

  it('P1-2 cross-tab merge-write: stale tab delete does not wipe a concurrent add', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    const b = boot(storage, { token: jwt({ sub: 'u1' }) });
    // Tab A snapshots [k1]; tab B then adds k2.
    expect(a.dnOfflineQueuePending().length).toBe(1);
    await b.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k2' });
    // Tab A writes its stale deletion of k1 (empty list).
    extra(a).dnOfflineQueueSaveRecords([]);
    const left = extra(b).dnOfflineQueueRecords();
    expect(left.length).toBe(1); // k2 survived
  });

  it('O1 same intent edited offline keeps BOTH entries (first may have landed)', async () => {
    const ctx = boot(makeStorage(), { token: jwt({ sub: 'u1' }) });
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      vendorId: 'v1',
      items: [{ productId: 'p1', quantity: 1 }],
    });
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k2',
      vendorId: 'v1',
      items: [{ productId: 'p1', quantity: 3 }],
    });
    expect(ctx.dnOfflineQueuePending().length).toBe(2);
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(2);
    expect(
      ctx.__calls.map(
        (c: { body: { idempotencyKey: string } }) => c.body.idempotencyKey,
      ),
    ).toEqual(['k1', 'k2']);
  });

  it('P1-7 entry older than 24h is held until re-confirmed', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k-old' });
    const raw = JSON.parse(storage.map.get('dn-offline-queue-v1')!) as Array<{
      id: string;
      createdAt: number;
      nextRetryAt?: number;
      attempts?: number;
    }>;
    raw[0].createdAt = Date.now() - 25 * 3600 * 1000;
    storage.map.set('dn-offline-queue-v1', JSON.stringify(raw));
    const b = boot(storage, { token: jwt({ sub: 'u1' }) });
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(0); // held, not executed stale
    extra(b).dnOfflineQueueConfirm(raw[0].id);
    await new Promise((r) => setTimeout(r, 50));
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(1);
  });

  it('P1-3 retry timer wakes at nextRetryAt without reload/online', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k-retry' });
    const raw = JSON.parse(storage.map.get('dn-offline-queue-v1')!) as Array<{
      id: string;
      createdAt: number;
      nextRetryAt?: number;
      attempts?: number;
    }>;
    raw[0].nextRetryAt = Date.now() + 60;
    raw[0].attempts = 1;
    storage.map.set('dn-offline-queue-v1', JSON.stringify(raw));
    const b = boot(storage, { token: jwt({ sub: 'u1' }) });
    extra(b).dnQueueScheduleRetry();
    await new Promise((r) => setTimeout(r, 600));
    expect(b.__calls.length).toBe(1);
  });

  it('P2-6 expired pending entry is announced, not silently dropped', async () => {
    const storage = makeStorage();
    const a = boot(storage, { token: jwt({ sub: 'u1' }) });
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k-exp' });
    const raw = JSON.parse(storage.map.get('dn-offline-queue-v1')!) as Array<{
      id: string;
      createdAt: number;
      nextRetryAt?: number;
      attempts?: number;
    }>;
    raw[0].createdAt = Date.now() - 8 * 24 * 3600 * 1000;
    storage.map.set('dn-offline-queue-v1', JSON.stringify(raw));
    const b = boot(storage, { token: jwt({ sub: 'u1' }) });
    b.dnOfflineQueuePending();
    const msgs = b.toast.mock.calls.map((c: unknown[]) =>
      typeof c[0] === 'string' ? c[0] : '',
    );
    expect(msgs.some((m) => m.includes('انتهت مهلتها'))).toBe(true);
  });
});
