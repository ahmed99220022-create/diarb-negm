// Combined Auth + Realtime integration proof (2026-12-14, throwaway
// integration branch: realtime 9c8fd91 + auth 44d053a). Pins the
// seam the two tracks could not prove alone: per-device revoke
// (sid) does not move tokenVersion, so open SSE streams are bound
// to (userId, tokenVersion, sid) and closed immediately by the
// auth writers, with the 15s DB sweep (users + auth_sessions) as
// backstop. Reconnect always re-runs JwtAuthGuard.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { RealtimeService } from './push.module';
import { AuthService } from '../auth/auth.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession } from '../entities';

const PW = 'Pass2026!x';
let seq = 0;
function isNullOp(v: unknown): boolean {
  return (
    !!v && typeof v === 'object' && (v as { type?: string }).type === 'isNull'
  );
}
class FakeRepo {
  rows: Record<string, unknown>[] = [];
  constructor(seed: Record<string, unknown>[] = []) {
    this.rows = seed;
  }
  private match(
    row: Record<string, unknown>,
    where: Record<string, unknown> = {},
  ) {
    return Object.entries(where).every(([k, v]) => {
      if (isNullOp(v)) return row[k] == null;
      const t = (v as { type?: string })?.type;
      if (t === 'lessThan')
        return Number(row[k] ?? 0) < Number((v as { value: unknown }).value);
      if (t === 'in') return (v as { value: unknown[] }).value.includes(row[k]);
      return row[k] === v;
    });
  }
  findOne(opts: { where: Record<string, unknown> }) {
    return Promise.resolve(
      this.rows.find((r) => this.match(r, opts.where)) ?? null,
    );
  }
  find(opts: { where?: Record<string, unknown> } = {}) {
    return Promise.resolve(
      this.rows.filter((r) => this.match(r, opts.where ?? {})),
    );
  }
  create(x: Record<string, unknown>) {
    return { ...x };
  }
  save(x: Record<string, unknown>) {
    if (!x.id)
      x.id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
    if (!x.createdAt) x.createdAt = new Date();
    const i = this.rows.findIndex((r) => r.id === x.id);
    if (i >= 0) this.rows[i] = x;
    else this.rows.push(x);
    return Promise.resolve(x);
  }
  update(criteria: Record<string, unknown>, partial: Record<string, unknown>) {
    let affected = 0;
    for (const r of this.rows)
      if (this.match(r, criteria)) {
        Object.assign(r, partial);
        affected++;
      }
    return Promise.resolve({ affected });
  }
  increment(criteria: Record<string, unknown>, field: string, by: number) {
    let affected = 0;
    for (const r of this.rows)
      if (this.match(r, criteria)) {
        r[field] = (Number(r[field]) || 0) + by;
        affected++;
      }
    return Promise.resolve({ affected });
  }
}
const empty = () => new FakeRepo();

type Msg = { type?: string; data?: unknown };
function collect(
  rt: RealtimeService,
  userId: string,
  tv: number,
  sid?: string | null,
) {
  const msgs: Msg[] = [];
  let completed = false;
  const sub = rt
    .stream(userId, { tokenVersion: tv, sid: sid ?? null })
    .subscribe({
      next: (m) => msgs.push(m),
      complete: () => {
        completed = true;
      },
    });
  return {
    msgs,
    sub,
    get completed() {
      return completed;
    },
    dn: () => msgs.filter((m) => m.type === 'dn'),
    revoked: () => msgs.filter((m) => m.type === 'revoked'),
  };
}

async function makeWorld() {
  const user: Record<string, unknown> = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'a@example.test',
    phone: '01000000001',
    fullName: 'Test User',
    role: 'customer',
    status: 'active',
    emailVerified: true,
    phoneVerified: true,
    tokenVersion: 0,
    mustChangePassword: false,
    passwordHash: await bcrypt.hash(PW, 4),
  };
  const other: Record<string, unknown> = {
    ...user,
    id: '22222222-2222-4222-8222-222222222222',
    email: 'b@example.test',
    phone: '01000000002',
  };
  const users = new FakeRepo([user, other]);
  const sessions = empty();
  const refreshTokens = empty();
  const notifications = empty();
  const jwt = new JwtService({ secret: 'realtime-auth-integration-secret' });
  // RealtimeService with a DB checker over the same fake tables the
  // auth writers mutate — the combined seam under test.
  const ds = {
    getRepository: (e: unknown) =>
      e === User ? users : e === AuthSession ? sessions : empty(),
  };
  const rt = new RealtimeService(ds as never);
  const svc = new AuthService(
    users as never,
    empty() as never,
    empty() as never,
    empty() as never,
    empty() as never,
    empty() as never,
    { findOne: () => Promise.resolve(null) } as never,
    jwt,
    { sendMail: jest.fn() } as never,
    empty() as never,
    sessions as never,
    refreshTokens as never,
    notifications as never,
    rt,
  );
  const guard = new JwtAuthGuard(jwt, new Reflector(), {
    get: () => ds,
  } as unknown as ModuleRef);
  const ctxFor = (token?: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: token ? { authorization: `Bearer ${token}` } : {},
          path: '/push/events',
          method: 'GET',
          url: '/push/events',
        }),
      }),
    }) as never;
  const web = {
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
    client: 'web',
  };
  const login = (email = 'a@example.test') =>
    svc.loginEmail({ email, password: PW }, web) as Promise<{
      token: string;
      sessionId: string;
    }>;
  return {
    user,
    other,
    users,
    sessions,
    refreshTokens,
    rt,
    svc,
    guard,
    ctxFor,
    login,
  };
}

describe('combined auth+realtime: per-device revoke closes only that device stream', () => {
  it('device logout: that sid stream dies now, other device + other user live, reconnect with dead token 401', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login(); // same user, second device/session
    const c = await w.login('b@example.test');
    const sA = collect(w.rt, w.user.id as string, 0, a.sessionId);
    const sB = collect(w.rt, w.user.id as string, 0, b.sessionId);
    const sC = collect(w.rt, w.other.id as string, 0, c.sessionId);
    expect(
      w.rt.emit(w.user.id as string, {
        kind: 'notification',
        tag: 'o1',
        at: 1,
      }),
    ).toBe(2);

    await w.svc.logout(w.user.id as string, a.sessionId, false);
    expect(sA.completed).toBe(true);
    expect(sA.revoked()).toHaveLength(1);
    expect(sB.completed).toBe(false);
    expect(sC.completed).toBe(false);
    // No event after invalidation reaches the dead stream; live ones still get theirs.
    expect(
      w.rt.emit(w.user.id as string, {
        kind: 'notification',
        tag: 'o2',
        at: 2,
      }),
    ).toBe(1);
    expect(sA.dn()).toHaveLength(1);
    expect(sB.dn()).toHaveLength(2);
    // Reconnect (guard revalidation): dead device token rejected, live accepted.
    await expect(w.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.guard.canActivate(w.ctxFor(b.token))).resolves.toBe(true);
    sB.sub.unsubscribe();
    sC.sub.unsubscribe();
  });

  it('user per-device revoke (sessions/:id) and revoke-others close exactly the revoked sids', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    const c = await w.login();
    const sA = collect(w.rt, w.user.id as string, 0, a.sessionId);
    const sB = collect(w.rt, w.user.id as string, 0, b.sessionId);
    const sC = collect(w.rt, w.user.id as string, 0, c.sessionId);
    // Adv5 step-up: fresh current session (b) revokes device a.
    await w.svc.revokeOwnSession(w.user.id as string, a.sessionId, b.sessionId);
    expect(sA.completed).toBe(true);
    expect(sB.completed).toBe(false);
    await w.svc.revokeSessions(
      w.user.id as string,
      'user-revoke-all',
      c.sessionId,
    );
    expect(sB.completed).toBe(true);
    expect(sC.completed).toBe(false);
    await expect(w.guard.canActivate(w.ctxFor(b.token))).rejects.toThrow();
    await expect(w.guard.canActivate(w.ctxFor(c.token))).resolves.toBe(true);
    sC.sub.unsubscribe();
  });

  it('global logout / central revoke closes every stream incl. unbound, tv moves, old tokens 401', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    const sA = collect(w.rt, w.user.id as string, 0, a.sessionId);
    const sB = collect(w.rt, w.user.id as string, 0, b.sessionId);
    const sUnbound = collect(w.rt, w.user.id as string, 0, null);
    await w.svc.logout(w.user.id as string, a.sessionId, true);
    for (const s of [sA, sB, sUnbound]) {
      expect(s.completed).toBe(true);
      expect(s.revoked()).toHaveLength(1);
    }
    expect(w.user.tokenVersion).toBe(1);
    await expect(w.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.guard.canActivate(w.ctxFor(b.token))).rejects.toThrow();
    // Fresh sign-in works and its stream receives again.
    const fresh = await w.login();
    const sF = collect(w.rt, w.user.id as string, 1, fresh.sessionId);
    expect(
      w.rt.emit(w.user.id as string, { kind: 'notification', at: 3 }),
    ).toBe(1);
    expect(sF.dn()).toHaveLength(1);
    sF.sub.unsubscribe();
  });

  it('sweep backstop: DB-only sid revoke / suspend (no trigger) closes streams within one revalidate', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    const c = await w.login('b@example.test');
    const sA = collect(w.rt, w.user.id as string, 0, a.sessionId);
    const sB = collect(w.rt, w.user.id as string, 0, b.sessionId);
    const sC = collect(w.rt, w.other.id as string, 0, c.sessionId);
    // Writer with no realtime wiring (direct DB / future track):
    const rowA = w.sessions.rows.find((r) => r.id === a.sessionId)!;
    rowA.revokedAt = new Date();
    await expect(w.rt.revalidateNow()).resolves.toBe(1);
    expect(sA.completed).toBe(true);
    expect(sB.completed).toBe(false);
    // Admin suspension flips status only: sweep closes the rest of that user.
    w.user.status = 'suspended';
    await w.rt.revalidateNow();
    expect(sB.completed).toBe(true);
    expect(sC.completed).toBe(false);
    await expect(w.guard.canActivate(w.ctxFor(b.token))).rejects.toThrow();
    sC.sub.unsubscribe();
  });
});

describe('combined auth+realtime: subscription authorisation + isolation + replay', () => {
  it('unauthorized subscription rejected by the SSE guard: no token, garbage token, legacy no-sid token', async () => {
    const w = await makeWorld();
    await expect(w.guard.canActivate(w.ctxFor())).rejects.toThrow();
    await expect(w.guard.canActivate(w.ctxFor('not-a-jwt'))).rejects.toThrow();
    const jwt = new JwtService({ secret: 'realtime-auth-integration-secret' });
    const legacy = jwt.sign({ sub: w.user.id, tv: 0 });
    await expect(w.guard.canActivate(w.ctxFor(legacy))).rejects.toThrow();
  });

  it('merchant/employee/customer isolation; permission-removed employee gets no merchant events', async () => {
    const w = await makeWorld();
    const merchant = collect(w.rt, 'merchant-user', 0, 'sid-m');
    const employee = collect(w.rt, 'employee-user', 0, 'sid-e');
    const customer = collect(w.rt, 'customer-user', 0, 'sid-c');
    // Events are addressed to exactly one userId; payload is signal-only.
    w.rt.emit('merchant-user', { kind: 'notification', tag: 'order-1', at: 1 });
    expect(merchant.dn()).toHaveLength(1);
    expect(employee.dn()).toHaveLength(0);
    expect(customer.dn()).toHaveLength(0);
    expect(Object.keys(merchant.dn()[0].data as object).sort()).toEqual([
      'at',
      'kind',
      'tag',
    ]);
    // Permission removal ends the employee subscription; later
    // merchant events still never reach the employee stream.
    w.rt.closeUser('employee-user', 'permission-removed');
    w.rt.emit('merchant-user', { kind: 'notification', tag: 'order-2', at: 2 });
    w.rt.emit('employee-user', { kind: 'notification', tag: 'order-2', at: 2 });
    expect(employee.dn()).toHaveLength(0);
    expect(employee.completed).toBe(true);
    merchant.sub.unsubscribe();
    customer.sub.unsubscribe();
  });

  it('duplicate/replayed signals are inert: signal-only payload, no state, nothing after revoke', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const s = collect(w.rt, w.user.id as string, 0, a.sessionId);
    const ev = { kind: 'notification', tag: 'order-7', at: 10 };
    w.rt.emit(w.user.id as string, ev);
    w.rt.emit(w.user.id as string, ev); // replay/duplicate delivery
    // Two identical wake-up signals; the client refetches state over
    // HTTP — the signal itself carries no amount/balance/order data
    // that a replay could apply twice.
    expect(s.dn()).toHaveLength(2);
    for (const m of s.dn()) {
      expect(Object.keys(m.data as object).sort()).toEqual([
        'at',
        'kind',
        'tag',
      ]);
    }
    await w.svc.logout(w.user.id as string, a.sessionId, false);
    expect(w.rt.emit(w.user.id as string, ev)).toBe(0);
    expect(s.dn()).toHaveLength(2);
  });

  it('initial ping immediately, then heartbeat ping every 25s keeps the stream alive', () => {
    jest.useFakeTimers();
    try {
      const rt = new RealtimeService();
      const s = collect(rt, 'u', 0, 'sid-1');
      // Depths P2-5: initial ping queued first on subscribe, so a
      // proxy with a short idle timeout sees bytes before 25s.
      expect(s.msgs.filter((m) => m.type === 'ping')).toHaveLength(1);
      jest.advanceTimersByTime(24_999);
      expect(s.msgs.filter((m) => m.type === 'ping')).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(s.msgs.filter((m) => m.type === 'ping')).toHaveLength(2);
      jest.advanceTimersByTime(25_000);
      expect(s.msgs.filter((m) => m.type === 'ping')).toHaveLength(3);
      expect(s.completed).toBe(false);
      s.sub.unsubscribe();
    } finally {
      jest.useRealTimers();
    }
  });

  it('bus: remote per-device revoke closes only that sid locally, never delivered as signal', () => {
    const rt = new RealtimeService();
    const s1 = collect(rt, 'u', 0, 'sid-1');
    const s2 = collect(rt, 'u', 0, 'sid-2');
    let handler: ((e: never) => void) | null = null;
    const published: unknown[] = [];
    rt.attachBus({
      publish: (e: unknown) => {
        published.push(e);
        return Promise.resolve();
      },
      subscribe: (h: never) => {
        handler = h;
        return Promise.resolve();
      },
      close: () => {},
    });
    handler!({
      userId: 'u',
      kind: '__revoke-session',
      tag: 'sid-1',
      at: 1,
      origin: 'other',
    } as never);
    expect(s1.completed).toBe(true);
    expect(s1.dn()).toHaveLength(0);
    expect(s2.completed).toBe(false);
    rt.closeSession('u', 'sid-2', 'logout');
    expect(published).toContainEqual(
      expect.objectContaining({
        userId: 'u',
        kind: '__revoke-session',
        tag: 'sid-2',
      }),
    );
    return Promise.resolve();
  });
});
