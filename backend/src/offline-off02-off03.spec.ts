// OFF-02 / OFF-03 (2026-12-14) — per-session logout-nonce registry +
// queue replay through the session gate.
//
// OFF-02 repro (proven live on 9246bcf): users.logoutNonceHash is a
// single slot per user, so device-2's sign-in overwrites device-1's
// nonce hash and device-1's offline logout can never complete — its
// copied token stays valid. Completion also bumped tokenVersion,
// revoking ALL devices (no per-device semantics).
//
// Fix under test: one registry row per mint (logout_nonces, hash
// only, revokedAt stamp). logout-pending conditionally revokes
// exactly that row; the guards reject a token whose `lo` row is
// revoked/missing, so device-1 dies and device-2 stays signed in.
// Final merge (2026-12-14): auth_sessions (sid) is PRIMARY and
// logout_nonces is absorbed into it via sessionId — completing a
// pending logout stamps the nonce row AND revokes that auth
// session (refresh burned), other devices stay signed in, cap
// stays UNSET (no pruning of active rows).
//
// OFF-03 (frontend half): queue replay must go through api() — the
// path that, after the auth merge, refreshes a 10-min access token
// and gates step-up — never apiAttempt directly. A STEP_UP_REQUIRED
// answer HOLDS the entry pending (never terminally failed, never
// auto-satisfied from the background queue); only a post-refresh
// 401 is terminal (purge).
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { AuthService } from './auth/auth.module';
import { JwtAuthGuard, OptionalJwtGuard } from './common';
import { User, Employee, LogoutNonce, AuthSession } from './entities';
import { hashLogoutNonce } from './auth/logout-nonce';

type Row = Record<string, unknown> & {
  id?: string;
  userId?: string;
  nonceHash?: string;
  sessionId?: string;
  revokedAt?: Date | null;
  usedAt?: Date | null;
  expiresAt?: Date;
  createdAt?: Date;
  lastUsedAt?: Date;
};

const UID = '11111111-1111-4111-8111-111111111111';

/** In-memory fake of the registry + users repos, faithful to the
 *  conditional-update semantics the service relies on. */
function makeWorld() {
  const nonces: Row[] = [];
  const userRow: {
    id: string;
    phone: string;
    role: string;
    status: string;
    tokenVersion: number;
    mustChangePassword: boolean;
    emailVerified: boolean;
    phoneVerified: boolean;
    logoutNonceHash: string | null;
  } = {
    id: UID,
    phone: '01000000001',
    role: 'vendor',
    status: 'active',
    tokenVersion: 0,
    mustChangePassword: false,
    emailVerified: true,
    phoneVerified: true,
    logoutNonceHash: null,
  };
  const nonceRepo = {
    rows: nonces,
    create: (x: Row) => x,
    save: jest.fn((x: Row) => {
      const row = { id: `nonce-${nonces.length + 1}`, ...x };
      nonces.push(row);
      return Promise.resolve(row);
    }),
    findOne: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(
        nonces.find((r) => r.nonceHash === where.nonceHash) ?? null,
      ),
    ),
    update: jest.fn((criteria: Row, partial: Row) => {
      let affected = 0;
      for (const r of nonces) {
        const matchUser = !criteria.userId || r.userId === criteria.userId;
        const matchHash =
          !criteria.nonceHash || r.nonceHash === criteria.nonceHash;
        const matchId = !criteria.id || r.id === criteria.id;
        const matchSession =
          !criteria.sessionId || r.sessionId === criteria.sessionId;
        const matchLive = !('revokedAt' in criteria) || r.revokedAt == null;
        if (matchUser && matchHash && matchId && matchSession && matchLive) {
          Object.assign(r, partial);
          affected++;
        }
      }
      return Promise.resolve({ affected });
    }),
  };
  const usersRepo = {
    findOne: jest.fn(() => Promise.resolve(userRow)),
    find: jest.fn(() => Promise.resolve([])),
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
    increment: jest.fn(() => {
      userRow.tokenVersion++;
      return Promise.resolve();
    }),
    update: jest.fn((_c: Row, partial: Partial<typeof userRow>) => {
      Object.assign(userRow, partial);
      return Promise.resolve({ affected: 1 });
    }),
    createQueryBuilder: jest.fn(() => {
      type Qb = {
        _set: (Partial<typeof userRow> & { tokenVersion?: unknown }) | null;
        _where: { h?: string } | null;
        update: jest.MockedFunction<() => Qb>;
        set: jest.MockedFunction<(s: Partial<typeof userRow>) => Qb>;
        where: jest.MockedFunction<(w: string, params: { h?: string }) => Qb>;
        execute: jest.MockedFunction<() => Promise<{ affected: number }>>;
      };
      const qb = { _set: null, _where: null } as Qb;
      qb.update = jest.fn(() => qb);
      qb.set = jest.fn((s: Partial<typeof userRow>) => {
        qb._set = s;
        return qb;
      });
      qb.where = jest.fn((_w: string, params: { h?: string }) => {
        qb._where = params;
        return qb;
      });
      qb.execute = jest.fn(() => {
        // Conditional legacy path: WHERE id AND logoutNonceHash = :h
        if (qb._where?.h && userRow.logoutNonceHash !== qb._where.h)
          return Promise.resolve({ affected: 0 });
        if (qb._set?.tokenVersion) userRow.tokenVersion++;
        if ('logoutNonceHash' in (qb._set ?? {}))
          userRow.logoutNonceHash = qb._set?.logoutNonceHash ?? null;
        return Promise.resolve({ affected: 1 });
      });
      return qb;
    }),
  };
  const stub = () => ({
    findOne: jest.fn(() => Promise.resolve(null)),
    find: jest.fn(() => Promise.resolve([])),
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    increment: jest.fn(() => Promise.resolve(undefined)),
  });
  const sessions: Row[] = [
    {
      id: 'sid-1',
      userId: UID,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
    },
    {
      id: 'sid-2',
      userId: UID,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
    },
  ];
  const sessionRepo = {
    rows: sessions,
    findOne: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(sessions.find((s) => s.id === where.id) ?? null),
    ),
    find: jest.fn(() => Promise.resolve(sessions.filter((s) => !s.revokedAt))),
    update: jest.fn((criteria: Row, partial: Row) => {
      let affected = 0;
      for (const s of sessions) {
        if (criteria.id && s.id !== criteria.id) continue;
        if (criteria.userId && s.userId !== criteria.userId) continue;
        if ('revokedAt' in criteria && s.revokedAt != null) continue;
        Object.assign(s, partial);
        affected++;
      }
      return Promise.resolve({ affected });
    }),
  };
  const refreshRows: Row[] = [
    {
      id: 'rt-1',
      sessionId: 'sid-1',
      userId: UID,
      usedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
    },
    {
      id: 'rt-2',
      sessionId: 'sid-2',
      userId: UID,
      usedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
    },
  ];
  const refreshRepo = {
    rows: refreshRows,
    findOne: jest.fn(() => Promise.resolve(null)),
    update: jest.fn((criteria: Row, partial: Row) => {
      let affected = 0;
      for (const r of refreshRows) {
        if (criteria.sessionId && r.sessionId !== criteria.sessionId) continue;
        if ('usedAt' in criteria && r.usedAt != null) continue;
        Object.assign(r, partial);
        affected++;
      }
      return Promise.resolve({ affected });
    }),
  };
  const jwt = new JwtService({ secret: 'off02-test-secret' });
  const svc = new AuthService(
    usersRepo as never,
    stub() as never,
    stub() as never,
    stub() as never,
    stub() as never,
    {
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
    } as never,
    { findOne: () => Promise.resolve(null) } as never,
    jwt,
    { sendMail: jest.fn() } as never,
    undefined, // teamMembers (optional)
    sessionRepo as never, // auth_sessions (sid primary)
    refreshRepo as never,
    undefined, // notifications
    undefined, // realtime
    nonceRepo as never, // OFF-02 registry absorbed into sid (optional, last)
  ) as unknown as {
    token: (
      user: Record<string, unknown>,
      opts: { sid: string; fam: string },
    ) => Promise<string>;
    logoutPending: (
      userId: string,
      nonce: string,
    ) => Promise<{ loggedOut: boolean }>;
  };
  const ds = {
    getRepository: jest.fn((entity: unknown) => {
      if (entity === User)
        return { findOne: jest.fn(() => Promise.resolve(userRow)) };
      if (entity === Employee)
        return { findOne: jest.fn(() => Promise.resolve(null)) };
      if (LogoutNonce && entity === LogoutNonce) return nonceRepo;
      if (AuthSession && entity === AuthSession) return sessionRepo;
      return { findOne: jest.fn(() => Promise.resolve(null)) };
    }),
  };
  const guard = new JwtAuthGuard(jwt, new Reflector(), {
    get: () => ds,
  } as unknown as ModuleRef);
  const optGuard = new OptionalJwtGuard(jwt, {
    get: () => ds,
  } as unknown as ModuleRef);
  const ctxFor = (token: string) => {
    const req: {
      headers: Record<string, string>;
      path: string;
      method: string;
      url: string;
      user?: { id: string };
    } = {
      headers: { authorization: `Bearer ${token}` },
      path: '/auth/me',
      method: 'GET',
      url: '/auth/me',
    };
    return {
      ctx: { switchToHttp: () => ({ getRequest: () => req }) } as never,
      req,
    };
  };
  const mint = async (sid = 'sid-1') => {
    const token = await svc.token({ ...userRow }, { sid, fam: 'fam-1' });
    const claims = jwt.decode<{ lo: string; sid: string }>(token);
    return { token, lo: claims.lo, sid: claims.sid };
  };
  return {
    svc,
    jwt,
    guard,
    optGuard,
    ctxFor,
    mint,
    nonces,
    sessions,
    refreshRows,
    userRow,
    nonceRepo,
    usersRepo,
  };
}

describe('OFF-02 per-session nonce registry', () => {
  it('entity + migration exist (RLS in its own migration, unique hash)', () => {
    expect(LogoutNonce).toBeTruthy();
    const sql = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        'migrations',
        'offline-logout-nonce-registry.sql',
      ),
      'utf-8',
    );
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS logout_nonces');
    expect(sql).toContain(
      'ALTER TABLE logout_nonces ENABLE ROW LEVEL SECURITY',
    );
    expect(sql).toMatch(/UNIQUE[^;]*nonceHash|nonceHash[^;]*UNIQUE/i);
    const runAll = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf-8',
    );
    expect(runAll).toContain('offline-logout-nonce-registry.sql');
  });

  it('two devices: device-1 offline logout completes after device-2 sign-in; only device-1 dies', async () => {
    const w = makeWorld();
    const d1 = await w.mint('sid-1');
    const d2 = await w.mint('sid-2');
    expect(d1.lo).toBeTruthy();
    expect(d2.lo).toBeTruthy();
    expect(d1.lo).not.toBe(d2.lo);
    expect(w.nonces.length).toBe(2); // one row per session, no overwrite
    // Both valid before logout.
    await expect(w.guard.canActivate(w.ctxFor(d1.token).ctx)).resolves.toBe(
      true,
    );
    await expect(w.guard.canActivate(w.ctxFor(d2.token).ctx)).resolves.toBe(
      true,
    );
    // Device-1 logged out offline; completion lands after device-2 sign-in.
    await expect(w.svc.logoutPending(UID, d1.lo)).resolves.toEqual({
      loggedOut: true,
    });
    // Device-1 token rejected after reconnect; device-2 stays signed in.
    await expect(w.guard.canActivate(w.ctxFor(d1.token).ctx)).rejects.toThrow();
    await expect(w.guard.canActivate(w.ctxFor(d2.token).ctx)).resolves.toBe(
      true,
    );
    // Per-device: tokenVersion untouched (no all-device revocation),
    // bound auth session revoked + refresh burned, other session live.
    expect(w.userRow.tokenVersion).toBe(0);
    expect(w.sessions[0].revokedAt).toBeTruthy();
    expect(w.sessions[1].revokedAt).toBeFalsy();
    expect(w.refreshRows[0].usedAt).toBeTruthy();
    expect(w.refreshRows[1].usedAt).toBeFalsy();
    expect(w.nonces[0].sessionId).toBe('sid-1');
    // Replay is a no-op; wrong nonce revokes nothing.
    await expect(w.svc.logoutPending(UID, d1.lo)).resolves.toEqual({
      loggedOut: false,
    });
    await expect(
      w.svc.logoutPending(UID, 'wrong-nonce-value-123456'),
    ).resolves.toEqual({ loggedOut: false });
    await expect(w.guard.canActivate(w.ctxFor(d2.token).ctx)).resolves.toBe(
      true,
    );
  });

  it('guard rejects an lo token with no registry row and legacy no-sid tokens (sid primary)', async () => {
    const w = makeWorld();
    const forged = w.jwt.sign({
      sub: UID,
      phone: null,
      role: 'vendor',
      tv: 0,
      typ: 'access',
      sid: 'sid-1',
      lo: 'never-registered-nonce-123',
    });
    await expect(w.guard.canActivate(w.ctxFor(forged).ctx)).rejects.toThrow();
    // OFF-18 resolved by the auth merge: pre-policy no-sid tokens are
    // rejected (one fresh sign-in mints a continuous session).
    const legacy = w.jwt.sign({ sub: UID, phone: null, role: 'vendor', tv: 0 });
    await expect(w.guard.canActivate(w.ctxFor(legacy).ctx)).rejects.toThrow();
  });

  it('OptionalJwtGuard: revoked session reads as guest, live session as member', async () => {
    const w = makeWorld();
    const d1 = await w.mint();
    const live = w.ctxFor(d1.token);
    await w.optGuard.canActivate(live.ctx);
    expect(live.req.user?.id).toBe(UID);
    await w.svc.logoutPending(UID, d1.lo);
    const dead = w.ctxFor(d1.token);
    await w.optGuard.canActivate(dead.ctx);
    expect(dead.req.user).toBeUndefined();
  });

  it('registry stores hashes only, never the nonce', async () => {
    const w = makeWorld();
    const d1 = await w.mint();
    expect(JSON.stringify(w.nonces)).not.toContain(d1.lo);
    expect(w.nonces[0].nonceHash).toBe(hashLogoutNonce(d1.lo));
  });
});

// ---- OFF-03 frontend: replay through api(), step-up hold ----
const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function extractBlock(): string {
  const s = HTML.indexOf('/* DN-OFFLINE-QUEUE-START */');
  const e = HTML.indexOf('/* DN-OFFLINE-QUEUE-END */');
  if (s < 0 || e <= s) throw new Error('queue block markers missing');
  const pStart = HTML.indexOf('var DN_PENDING_LOGOUT_KEY');
  const pEnd = HTML.indexOf('function dnScheduleRefresh');
  const hStart = HTML.indexOf('function dnApiHeaders(');
  const hEnd = HTML.indexOf('function dnAppBasePath');
  const headers =
    hStart >= 0 && hEnd > hStart ? HTML.slice(hStart, hEnd) : '';
  return headers + '\n' + HTML.slice(pStart, pEnd) + '\n' + HTML.slice(s, e);
}
const jwtClaims = (c: Record<string, unknown>) =>
  'h.' + Buffer.from(JSON.stringify(c)).toString('base64url') + '.s';

// D-1: queue bodies are AES-GCM encrypted under a non-extractable
// key in IndexedDB; harness provides real WebCrypto + fake IDB
// (backing shared per storage object so "reload" boots keep keys).
import { webcrypto } from 'crypto';
const __idbBackings = new WeakMap<object, Map<string, unknown>>();
function makeFakeIdb(storage: object) {
  if (!__idbBackings.has(storage)) __idbBackings.set(storage, new Map());
  const backing = __idbBackings.get(storage)!;
  type IdbReq = {
    result: unknown;
    error: unknown;
    onsuccess: ((e: { target: IdbReq }) => void) | null;
    onerror: ((e: { target: IdbReq }) => void) | null;
    onupgradeneeded?: ((e: { target: IdbReq }) => void) | null;
    onblocked?: ((e: { target: IdbReq }) => void) | null;
  };
  const req = (produce: () => unknown): IdbReq => {
    const r: IdbReq = {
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
      const r: IdbReq = {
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

type QueueCall = {
  via: string;
  path: string;
  body?: unknown;
  opts?: { __dnQueueReplay?: boolean };
};
type QueueCtx = Record<string, unknown> & {
  __calls: QueueCall[];
  getToken: () => string;
  __stubGetToken: () => string;
  window: unknown;
  globalThis: unknown;
  api?: (p: string, m: string, b: unknown, o: unknown) => Promise<unknown>;
  dnOfflineQueueEnqueue: (
    path: string,
    body: Record<string, unknown>,
  ) => Promise<unknown>;
  dnOfflineQueueSync: (force: boolean) => Promise<unknown>;
  dnOfflineQueuePending: () => Array<{ state: string; nextRetryAt: number }>;
};
function bootQueue(
  opts: {
    apiImpl?: (
      p: string,
      m: string,
      b: unknown,
      o: unknown,
    ) => Promise<unknown>;
  } = {},
): QueueCtx {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
  const calls: QueueCall[] = [];
  const ctx: Record<string, unknown> & Partial<QueueCtx> = {
    console,
    atob,
    btoa,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    crypto: webcrypto,
    indexedDB: makeFakeIdb(storage),
    localStorage: storage,
    sessionStorage: storage,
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
    getToken: () => jwtClaims({ sub: 'u1' }),
    apiAttempt: (
      p: string,
      m: string,
      _b: unknown,
      _a: number,
      o: { __dnQueueReplay?: boolean },
    ) => {
      calls.push({ via: 'apiAttempt', path: p, opts: o });
      return Promise.resolve({ ok: true });
    },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    __calls: calls,
  };
  if (opts.apiImpl) {
    ctx.api = (p: string, m: string, b: unknown, o: unknown) => {
      calls.push({
        via: 'api',
        path: p,
        body: b,
        opts: o as { __dnQueueReplay?: boolean },
      });
      return opts.apiImpl!(p, m, b, o);
    };
  }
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
  return ctx as QueueCtx;
}

describe('OFF-03 queue replay through the session gate', () => {
  it('replay routes through api() (refresh/step-up path), not apiAttempt directly', async () => {
    const ctx = bootQueue({ apiImpl: () => Promise.resolve({ ok: true }) });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.__calls.length).toBe(1);
    expect(ctx.__calls[0].via).toBe('api');
    expect(ctx.__calls[0].opts?.__dnQueueReplay).toBe(true);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
  });

  it('STEP_UP_REQUIRED holds the entry pending — never failed, never auto-satisfied', async () => {
    const err = Object.assign(
      new Error('لازم تأكّد كلمة المرور الأول — STEP_UP_REQUIRED'),
      { status: 403 },
    );
    const ctx = bootQueue({
      apiImpl: () => {
        try {
          throw err;
        } catch (__err) {
          return Promise.reject(
            __err instanceof Error ? __err : new Error('unknown error'),
          );
        }
      },
    });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync(true);
    const pending = ctx.dnOfflineQueuePending();
    expect(pending.length).toBe(1);
    expect(pending[0].state).toBe('pending');
    expect(pending[0].nextRetryAt).toBeGreaterThan(Date.now());
  });

  it('post-gate 401 (revoked) purges the entry — never executes stale after re-login', async () => {
    const err = Object.assign(new Error('revoked'), { status: 401 });
    const ctx = bootQueue({
      apiImpl: () => {
        try {
          throw err;
        } catch (__err) {
          return Promise.reject(
            __err instanceof Error ? __err : new Error('unknown error'),
          );
        }
      },
    });
    await ctx.dnOfflineQueueEnqueue('/orders', { idempotencyKey: 'k1' });
    await ctx.dnOfflineQueueSync(true);
    expect(ctx.dnOfflineQueuePending().length).toBe(0);
  });
});
