// D-1 (phase4): offline queue bodies were plaintext in localStorage
// for up to 7 days. Fix: AES-GCM encryption at rest with a
// non-extractable per-account WebCrypto key held in IndexedDB
// (CryptoKey objects cannot live in localStorage), ciphertext +
// minimal metadata in localStorage, legacy plaintext migrated or
// purged, fail-closed (never plaintext) when crypto/IDB is absent.
//
// The queue block is extracted from frontend/index.html and executed
// in a vm with stubbed localStorage, a fake IndexedDB (shared Map
// across "reloads", storing real CryptoKey objects) and Node's real
// WebCrypto — behaviour, not source pins.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { webcrypto } from 'crypto';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extractBlock(): string {
  const start = HTML.indexOf('/* DN-OFFLINE-QUEUE-START */');
  const end = HTML.indexOf('/* DN-OFFLINE-QUEUE-END */');
  if (start < 0 || end <= start) throw new Error('queue block markers missing');
  const pStart = HTML.indexOf('var DN_PENDING_LOGOUT_KEY');
  const pEnd = HTML.indexOf('function dnScheduleRefresh');
  if (pStart < 0 || pEnd <= pStart)
    throw new Error('pending-logout slice missing');
  return HTML.slice(pStart, pEnd) + '\n' + HTML.slice(start, end);
}

function makeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}

// Minimal IndexedDB subset the frontend wrapper is allowed to use:
// open(name,ver) + onupgradeneeded/createObjectStore +
// transaction(store,mode).objectStore(store).{get,put,delete}.
// Backing Map is shared across boots to simulate reload persistence.
type IdbRequest = {
  result: unknown;
  error: unknown;
  onsuccess: ((e: { target: IdbRequest }) => void) | null;
  onerror: ((e: { target: IdbRequest }) => void) | null;
  onupgradeneeded: ((e: { target: IdbRequest }) => void) | null;
  onblocked?: ((e: { target: IdbRequest }) => void) | null;
};
function makeIndexedDB(backing = new Map<string, unknown>()) {
  const req = (produce: () => unknown): IdbRequest => {
    const r: IdbRequest = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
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
            return undefined;
          }),
      }),
      oncomplete: null,
      onerror: null,
      onabort: null,
    }),
    close: () => {},
  };
  return {
    backing,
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
        try {
          if (!db.objectStoreNames.contains('keys') && r.onupgradeneeded) {
            r.onupgradeneeded({ target: r });
          }
          if (r.onsuccess) r.onsuccess({ target: r });
        } catch (e) {
          r.error = e;
          if (r.onerror) r.onerror({ target: r });
        }
      }, 0);
      return r;
    },
  };
}

type QueueBody = Record<string, unknown> & {
  notes?: string;
  idempotencyKey?: string;
};
type PendingEntry = {
  body: QueueBody | null;
  state?: string;
  lastError?: string;
  [key: string]: unknown;
};
type ApiCall = {
  path: string;
  method: string;
  body: QueueBody;
  opts: { __dnQueueReplay?: boolean };
};
type Ctx = {
  console: Console;
  atob: typeof atob;
  btoa: typeof btoa;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  TextEncoder: typeof TextEncoder;
  TextDecoder: typeof TextDecoder;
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
  fetch: () => Promise<unknown>;
  __calls: ApiCall[];
  crypto?: typeof webcrypto;
  indexedDB?: ReturnType<typeof makeIndexedDB>;
  window?: Ctx;
  globalThis?: Ctx;
  __stubGetToken?: () => string;
  dnOfflineQueueInit?: () => Promise<unknown>;
  dnOfflineQueueFlushCrypto?: () => Promise<unknown>;
  dnOfflineQueueEnqueue: (path: string, body: QueueBody) => Promise<boolean>;
  dnOfflineQueuePending: () => PendingEntry[];
  dnOfflineQueueSync: (force?: boolean) => Promise<unknown>;
  dnOfflineQueueLastRefusal: () => unknown;
  dnOfflineQueuePurgeAccount: (sub: string) => number;
  dnOfflineQueuePurgeOnSwitch: (a: string, b: string) => number;
  [key: string]: unknown;
};

function boot(
  storage: ReturnType<typeof makeStorage>,
  opts: {
    token?: string;
    tokenFn?: () => string;
    idb?: ReturnType<typeof makeIndexedDB> | null; // null = unavailable
    noCrypto?: boolean;
    transport?: (
      path: string,
      method: string,
      body: QueueBody,
      o: ApiCall['opts'],
    ) => Promise<unknown>;
  } = {},
): Ctx {
  const calls: ApiCall[] = [];
  const ctx = {
    console,
    atob,
    btoa,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    localStorage: storage,
    sessionStorage: makeStorage(),
    navigator: { onLine: true },
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        appendChild() {},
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
      void a;
      calls.push({ path: p, method: m, body: b, opts: o });
      return opts.transport
        ? opts.transport(p, m, b, o)
        : Promise.resolve({ ok: true });
    },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    __calls: calls,
  } as unknown as Ctx;
  if (!opts.noCrypto) ctx.crypto = webcrypto;
  if (opts.idb !== null) ctx.indexedDB = opts.idb ?? makeIndexedDB();
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.__stubGetToken = ctx.getToken;
  vm.createContext(ctx);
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
const rawQueue = (s: ReturnType<typeof makeStorage>) =>
  s.getItem('dn-offline-queue-v1') || '';
const init = async (ctx: Ctx) => {
  if (ctx.dnOfflineQueueInit) await ctx.dnOfflineQueueInit();
};
const flush = async (ctx: Ctx) => {
  if (ctx.dnOfflineQueueFlushCrypto) await ctx.dnOfflineQueueFlushCrypto();
};

describe('D-1 offline queue encryption at rest', () => {
  it('enqueue stores ciphertext only: no body/path/sub/idempotencyKey plaintext in localStorage', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(ctx);
    const ok = await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k-secret-1',
      notes: 'عنوان سري 01001234567',
      amount: 777,
    });
    expect(ok).toBe(true);
    const raw = rawQueue(storage);
    expect(raw).not.toContain('عنوان سري');
    expect(raw).not.toContain('01001234567');
    expect(raw).not.toContain('k-secret-1');
    expect(raw).not.toContain('/orders');
    const recs = JSON.parse(raw) as Array<{
      v: number;
      body?: unknown;
      path?: unknown;
      sub?: unknown;
      ct: unknown;
      iv: unknown;
    }>;
    expect(recs.length).toBe(1);
    expect(recs[0].v).toBe(2);
    expect(recs[0].body).toBeUndefined();
    expect(recs[0].path).toBeUndefined();
    expect(recs[0].sub).toBeUndefined();
    expect(typeof recs[0].ct).toBe('string');
    expect(typeof recs[0].iv).toBe('string');
    // in-memory view for the owning account still exposes the body
    expect(ctx.dnOfflineQueuePending()[0].body?.notes).toContain('عنوان سري');
    // key: present in IDB, non-extractable, export must reject
    const keys = [...idb.backing.entries()].filter(([k]) =>
      k.startsWith('keys:'),
    );
    expect(keys.length).toBe(1);
    const key = keys[0][1] as CryptoKey;
    expect(key.extractable).toBe(false);
    await expect(webcrypto.subtle.exportKey('raw', key)).rejects.toThrow();
    // the raw key material is nowhere in localStorage (only ct/iv/meta)
    expect([...storage.map.keys()]).toEqual(['dn-offline-queue-v1']);
  });

  it('survives reload: decrypts with the IDB key and replays the ORIGINAL body exactly once', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const a = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(a);
    await a.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k-orig',
      notes: 'سر',
    });
    const b = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(b);
    expect(b.dnOfflineQueuePending().length).toBe(1);
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(1);
    expect(b.__calls[0].path).toBe('/orders');
    expect(b.__calls[0].body).toEqual({
      idempotencyKey: 'k-orig',
      notes: 'سر',
    });
    expect(b.__calls[0].opts.__dnQueueReplay).toBe(true);
    expect(b.dnOfflineQueuePending().length).toBe(0);
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(1);
  });

  it('dedupe still works after reload (same path+key never double-queues)', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const a = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(a);
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    const b = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(b);
    expect(
      await b.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' }),
    ).toBe(true);
    expect(b.dnOfflineQueuePending().length).toBe(1);
  });

  it('legacy plaintext queue is migrated to ciphertext on boot and still replays', async () => {
    const storage = makeStorage();
    storage.setItem(
      'dn-offline-queue-v1',
      JSON.stringify([
        {
          id: 'q-legacy',
          path: '/orders',
          body: { idempotencyKey: 'k-legacy', notes: 'legacy-secret' },
          sub: 'u1',
          state: 'pending',
          attempts: 0,
          createdAt: Date.now(),
          nextRetryAt: 0,
          lastError: null,
        },
      ]),
    );
    const idb = makeIndexedDB();
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(ctx);
    const raw = rawQueue(storage);
    expect(raw).not.toContain('legacy-secret');
    expect(raw).not.toContain('k-legacy');
    expect((JSON.parse(raw) as Array<{ v: number }>)[0].v).toBe(2);
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(1);
    expect(ctx.__calls[0].body.idempotencyKey).toBe('k-legacy');
  });

  it('legacy plaintext is PURGED (not kept) when crypto is unavailable — fail closed', async () => {
    const storage = makeStorage();
    storage.setItem(
      'dn-offline-queue-v1',
      JSON.stringify([
        {
          id: 'q-legacy',
          path: '/orders',
          body: { idempotencyKey: 'k-legacy', notes: 'legacy-secret' },
          sub: 'u1',
          state: 'pending',
          attempts: 0,
          createdAt: Date.now(),
        },
      ]),
    );
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }), noCrypto: true });
    await init(ctx);
    expect(rawQueue(storage)).not.toContain('legacy-secret');
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
  });

  it('enqueue fails closed with honest not-saved UX when WebCrypto is unavailable', async () => {
    const storage = makeStorage();
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }), noCrypto: true });
    await init(ctx);
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', {
        idempotencyKey: 'k1',
        notes: 'x-secret',
      }),
    ).toBe(false);
    expect(ctx.dnOfflineQueueLastRefusal()).toMatchObject({
      reason: 'crypto-unavailable',
    });
    expect(rawQueue(storage)).not.toContain('x-secret');
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
    const toasts = ctx.toast.mock.calls
      .map((c: unknown[]) => (typeof c[0] === 'string' ? c[0] : ''))
      .join(' ');
    expect(toasts).toContain('ماتحفظتش');
  });

  it('enqueue fails closed when IndexedDB is unavailable (key has nowhere safe to live)', async () => {
    const storage = makeStorage();
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }), idb: null });
    await init(ctx);
    expect(
      await ctx.dnOfflineQueueEnqueue('/orders', {
        idempotencyKey: 'k1',
        notes: 'x-secret',
      }),
    ).toBe(false);
    expect(ctx.dnOfflineQueueLastRefusal()).toMatchObject({
      reason: 'crypto-unavailable',
    });
    expect(rawQueue(storage)).not.toContain('x-secret');
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
  });

  it('account-bound: another account neither decrypts nor sends the entry; switch purge removes entry + key', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const a = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(a);
    await a.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      notes: 'u1-secret',
    });
    const b = boot(storage, { token: jwt({ sub: 'u2' }), idb });
    await init(b);
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(0);
    const held = b.dnOfflineQueuePending();
    expect(held.length).toBe(1);
    expect(held[0].body == null).toBe(true); // never decrypted under u2
    // account switch purge: entry gone from storage, u1 key deleted
    expect(
      b.dnOfflineQueuePurgeOnSwitch(jwt({ sub: 'u1' }), jwt({ sub: 'u2' })),
    ).toBe(1);
    await flush(b);
    expect(b.dnOfflineQueuePending().length).toBe(0);
    expect(
      [...idb.backing.keys()].filter((k) => k.startsWith('keys:')).length,
    ).toBe(0);
  });

  it('logout purge removes the account entries AND deletes its key, keeps other account encrypted', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    let tok = jwt({ sub: 'u1' });
    const ctx = boot(storage, { tokenFn: () => tok, idb });
    await init(ctx);
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      notes: 'u1-secret',
    });
    tok = jwt({ sub: 'u2' });
    await ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k2',
      notes: 'u2-secret',
    });
    expect(
      [...idb.backing.keys()].filter((k) => k.startsWith('keys:')).length,
    ).toBe(2);
    expect(ctx.dnOfflineQueuePurgeAccount('u1')).toBe(1);
    await flush(ctx);
    const raw = rawQueue(storage);
    expect(raw).not.toContain('u1-secret');
    expect(raw).not.toContain('u2-secret'); // kept, but encrypted
    expect((JSON.parse(raw) as unknown[]).length).toBe(1);
    expect(
      [...idb.backing.keys()].filter((k) => k.startsWith('keys:')).length,
    ).toBe(1);
  });

  it('tampered ciphertext is never sent: entry marked failed, no plaintext fallback', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const a = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(a);
    await a.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      notes: 'secret',
    });
    const recs = JSON.parse(rawQueue(storage)) as Array<{ ct: string }>;
    recs[0].ct = (recs[0].ct[0] === 'A' ? 'B' : 'A') + recs[0].ct.slice(1);
    storage.setItem('dn-offline-queue-v1', JSON.stringify(recs));
    const b = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(b);
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(0);
    const q = b.dnOfflineQueuePending();
    expect(q.length).toBe(1);
    expect(q[0].state).toBe('failed');
    expect(String(q[0].lastError)).toContain('decrypt');
  });

  it('missing key (IDB cleared) is never sent and does not mint a replacement that pretends to work', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const a = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(a);
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    const b = boot(storage, {
      token: jwt({ sub: 'u1' }),
      idb: makeIndexedDB(),
    }); // fresh IDB
    await init(b);
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(0);
    expect(b.dnOfflineQueuePending()[0].state).toBe('failed');
  });

  it('step-up hold still works on encrypted entries (pending, then replays after foreground step-up)', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    let stepUp = true;
    const ctx = boot(storage, {
      token: jwt({ sub: 'u1' }),
      idb,
      transport: () =>
        stepUp
          ? Promise.reject(
              Object.assign(new Error('STEP_UP_REQUIRED'), { status: 403 }),
            )
          : Promise.resolve({ ok: true }),
    });
    await init(ctx);
    await ctx.dnOfflineQueueEnqueue('/subscriptions/s1/record-payment', {
      idempotencyKey: 'k1',
      amount: 5,
    });
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.dnOfflineQueuePending()[0].state).toBe('pending');
    expect(ctx.dnOfflineQueuePending()[0].lastError).toBe('step-up-required');
    stepUp = false;
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(2);
    expect(ctx.__calls[1].body).toEqual({ idempotencyKey: 'k1', amount: 5 });
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
  });

  it('logout purge during in-flight encryption aborts the commit (no resurrection)', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const ctx = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(ctx);
    const pendingEnqueue = ctx.dnOfflineQueueEnqueue('/orders', {
      idempotencyKey: 'k1',
      notes: 'secret',
    });
    ctx.dnOfflineQueuePurgeAccount('u1'); // logout lands before encrypt commits
    expect(await pendingEnqueue).toBe(false);
    await flush(ctx);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
    expect(rawQueue(storage)).not.toContain('secret');
    expect(
      [...idb.backing.keys()].filter((k) => k.startsWith('keys:')).length,
    ).toBe(0);
  });

  it('interrupted-migration placeholder: fresh one holds, stale one fails honestly, neither is sent', async () => {
    const storage = makeStorage();
    const idb = makeIndexedDB();
    const a = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(a);
    await a.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    const rec = (
      JSON.parse(rawQueue(storage)) as Array<Record<string, unknown>>
    )[0];
    // Simulate crash mid-migration: ciphertext never landed.
    storage.setItem(
      'dn-offline-queue-v1',
      JSON.stringify([{ ...rec, ct: null, iv: null, migAt: Date.now() }]),
    );
    const b = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(b);
    await b.dnOfflineQueueSync(true);
    expect(b.__calls.length).toBe(0);
    expect(b.dnOfflineQueuePending()[0].state).toBe('pending'); // grace for other tab
    storage.setItem(
      'dn-offline-queue-v1',
      JSON.stringify([
        { ...rec, ct: null, iv: null, migAt: Date.now() - 120000 },
      ]),
    );
    const c = boot(storage, { token: jwt({ sub: 'u1' }), idb });
    await init(c);
    expect(c.dnOfflineQueuePending()[0].state).toBe('failed');
    await c.dnOfflineQueueSync(true);
    expect(c.__calls.length).toBe(0);
  });

  it('wiring: apiAttempt awaits the (async) enqueue; key generation is non-extractable AES-GCM', () => {
    expect(HTML).toMatch(/await dnOfflineQueueEnqueue\(path, body\)/);
    const block = extractBlock();
    expect(block).toContain('AES-GCM');
    expect(block).toMatch(/generateKey\([^)]*false/);
    expect(block).not.toMatch(/extractable\s*:\s*true/);
  });
});
