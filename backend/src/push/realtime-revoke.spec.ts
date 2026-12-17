// Realtime revoke-closes-open-stream (2026-12-14, local candidate).
// Auth was checked only at SSE connect: logout / password change /
// suspend bumped tokenVersion or status in the DB, but an already
// open stream kept receiving signals until the socket dropped.
// These tests pin: registry close (immediate trigger), periodic
// revalidation against live DB state (covers every invalidation
// writer, incl. ones with no trigger wiring), bus-propagated
// revoke, and isolation (closing A never touches B; no signal is
// delivered to a closed/revoked stream, incl. replayed bus frames).
import { RealtimeService } from './push.module';
import { AuthService } from '../auth/auth.module';
import { JwtService } from '@nestjs/jwt';

type Msg = { type?: string; data?: unknown };

function collect(rt: RealtimeService, userId: string, tokenVersion?: number) {
  const msgs: Msg[] = [];
  let completed = false;
  const sub = rt
    .stream(userId, tokenVersion === undefined ? undefined : { tokenVersion })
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

describe('closeUser — immediate registry close on revoke', () => {
  it('closes every open stream of the target, sends terminal revoked, others untouched, no later delivery', () => {
    const rt = new RealtimeService();
    const a1 = collect(rt, 'a', 1);
    const a2 = collect(rt, 'a', 1);
    const b = collect(rt, 'b', 1);
    expect(rt.emit('a', { kind: 'notification', tag: 'order-1', at: 1 })).toBe(
      2,
    );

    expect(rt.closeUser('a', 'logout')).toBe(2);
    expect(a1.completed).toBe(true);
    expect(a2.completed).toBe(true);
    expect(a1.revoked()).toHaveLength(1);
    expect((a1.revoked()[0].data as { reason?: string }).reason).toBe('logout');
    expect(b.completed).toBe(false);
    expect(rt.connectionCount('a')).toBe(0);
    expect(rt.connectionCount('b')).toBe(1);

    // Event emitted after invalidation reaches nobody of A's, B still live.
    expect(rt.emit('a', { kind: 'notification', tag: 'order-2', at: 2 })).toBe(
      0,
    );
    expect(a1.dn()).toHaveLength(1);
    expect(rt.emit('b', { kind: 'notification', tag: 'order-3', at: 3 })).toBe(
      1,
    );
    expect(b.dn()).toHaveLength(1);
    b.sub.unsubscribe();
  });

  it('is idempotent and unknown-user safe', () => {
    const rt = new RealtimeService();
    const a = collect(rt, 'a', 0);
    expect(rt.closeUser('nobody')).toBe(0);
    expect(rt.closeUser('a')).toBe(1);
    expect(rt.closeUser('a')).toBe(0);
    expect(a.revoked()).toHaveLength(1);
  });

  it('a fresh stream after close (new tokenVersion, guard rechecked) receives again', () => {
    const rt = new RealtimeService();
    const old = collect(rt, 'a', 1);
    rt.closeUser('a', 'password-change');
    const fresh = collect(rt, 'a', 2);
    expect(old.completed).toBe(true);
    expect(rt.emit('a', { kind: 'notification', at: 5 })).toBe(1);
    expect(fresh.dn()).toHaveLength(1);
    expect(old.dn()).toHaveLength(0);
    fresh.sub.unsubscribe();
  });

  it('customer / merchant / employee streams are isolated from each other', () => {
    const rt = new RealtimeService();
    const customer = collect(rt, 'customer-1', 0);
    const merchant = collect(rt, 'merchant-1', 0);
    const employee = collect(rt, 'employee-1', 0);
    rt.emit('merchant-1', { kind: 'notification', tag: 'order-9', at: 1 });
    expect(merchant.dn()).toHaveLength(1);
    expect(customer.dn()).toHaveLength(0);
    expect(employee.dn()).toHaveLength(0);
    rt.closeUser('employee-1', 'suspended');
    expect(employee.completed).toBe(true);
    expect(customer.completed).toBe(false);
    expect(merchant.completed).toBe(false);
    customer.sub.unsubscribe();
    merchant.sub.unsubscribe();
  });
});

describe('periodic revalidation against live auth state', () => {
  it('revalidateNow closes only users the checker reports invalid (tv bump / suspend)', async () => {
    const rt = new RealtimeService();
    const a = collect(rt, 'a', 1);
    const b = collect(rt, 'b', 1);
    const seen: unknown[] = [];
    rt.setValidityChecker((bindings) => {
      seen.push(bindings);
      return Promise.resolve(new Map([['a', 'all' as const]])); // a logged out elsewhere: tv moved
    });
    await expect(rt.revalidateNow()).resolves.toBe(1);
    expect(a.completed).toBe(true);
    expect(a.revoked()).toHaveLength(1);
    expect(b.completed).toBe(false);
    expect(seen).toEqual([
      [
        {
          userId: 'a',
          tokenVersions: [1],
          sids: [null],
          impBys: [null],
          impBindings: [null],
        },
        {
          userId: 'b',
          tokenVersions: [1],
          sids: [null],
          impBys: [null],
          impBindings: [null],
        },
      ],
    ]);
    expect(rt.emit('a', { kind: 'notification', at: 9 })).toBe(0);
    b.sub.unsubscribe();
  });

  it('default DB checker: one batched query; suspended / tv-mismatch / mustChange / deleted invalid, valid stays', async () => {
    const rows = [
      {
        id: 'ok',
        status: 'active',
        tokenVersion: 2,
        mustChangePassword: false,
      },
      {
        id: 'suspended',
        status: 'suspended',
        tokenVersion: 0,
        mustChangePassword: false,
      },
      {
        id: 'tv-moved',
        status: 'active',
        tokenVersion: 3,
        mustChangePassword: false,
      },
      {
        id: 'temp-pw',
        status: 'active',
        tokenVersion: 0,
        mustChangePassword: true,
      },
      // 'deleted' has no row at all
    ];
    const find = jest.fn(() => Promise.resolve(rows));
    const rt = new RealtimeService({
      getRepository: () => ({ find }),
    } as never);
    const ok = collect(rt, 'ok', 2);
    const suspended = collect(rt, 'suspended', 0);
    const tvMoved = collect(rt, 'tv-moved', 2);
    const tempPw = collect(rt, 'temp-pw', 0);
    const deleted = collect(rt, 'deleted', 0);
    await rt.revalidateNow();
    expect(find).toHaveBeenCalledTimes(1);
    expect(ok.completed).toBe(false);
    for (const c of [suspended, tvMoved, tempPw, deleted]) {
      expect(c.completed).toBe(true);
      expect(c.revoked()).toHaveLength(1);
    }
    ok.sub.unsubscribe();
  });

  it('checker failure: two transient failures keep streams, third consecutive fails closed; success resets', async () => {
    const rt = new RealtimeService();
    const a = collect(rt, 'a', 0);
    let fail = true;
    rt.setValidityChecker(() => {
      if (fail) return Promise.reject(new Error('db down'));
      return Promise.resolve(new Map());
    });
    await rt.revalidateNow();
    await rt.revalidateNow();
    expect(a.completed).toBe(false);
    fail = false;
    await rt.revalidateNow(); // success resets the strike count
    fail = true;
    await rt.revalidateNow();
    await rt.revalidateNow();
    expect(a.completed).toBe(false);
    await rt.revalidateNow();
    expect(a.completed).toBe(true);
    // Retryable reason: token may still be valid, client reconnects
    // with backoff and the guard decides — not a dead token.
    expect((a.revoked()[0].data as { reason?: string }).reason).toBe(
      'revalidate-failed',
    );
  });

  it('DB checker closes only stale-tv streams; a fresh stream of same user survives', async () => {
    const rows = [
      { id: 'u', status: 'active', tokenVersion: 2, mustChangePassword: false },
    ];
    const find = jest.fn(() => Promise.resolve(rows));
    const rt = new RealtimeService({
      getRepository: () => ({ find }),
    } as never);
    const stale = collect(rt, 'u', 1);
    const fresh = collect(rt, 'u', 2);
    await expect(rt.revalidateNow()).resolves.toBe(1);
    expect(stale.completed).toBe(true);
    expect(fresh.completed).toBe(false);
    expect(rt.emit('u', { kind: 'notification', at: 1 })).toBe(1);
    expect(fresh.dn()).toHaveLength(1);
    fresh.sub.unsubscribe();
  });

  it('sweep runs on the interval while bound streams exist and stops after the last unsubscribe', async () => {
    jest.useFakeTimers();
    try {
      const rt = new RealtimeService();
      let invalid = false;
      const checker = jest.fn(() =>
        Promise.resolve(invalid ? new Map([['a', 'all' as const]]) : new Map()),
      );
      rt.setValidityChecker(checker);
      const a = collect(rt, 'a', 0);
      jest.advanceTimersByTime(14_999);
      expect(checker).not.toHaveBeenCalled();
      invalid = true; // logout lands while the stream is open
      jest.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(checker).toHaveBeenCalledTimes(1);
      expect(a.completed).toBe(true);
      // No bound streams left: no further sweeps / DB load.
      jest.advanceTimersByTime(120_000);
      await Promise.resolve();
      expect(checker).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('bus-propagated revoke (multi-replica shape, fake bus)', () => {
  it('remote __revoke closes local streams of that user only and is never delivered as a signal', () => {
    const rt = new RealtimeService();
    const a = collect(rt, 'a', 0);
    const b = collect(rt, 'b', 0);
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
      userId: 'a',
      kind: '__revoke',
      tag: 'logout',
      at: 1,
      origin: 'other',
    } as never);
    expect(a.completed).toBe(true);
    expect(a.dn()).toHaveLength(0);
    expect(b.completed).toBe(false);
    // Replayed notification frame for the revoked user delivers nothing.
    handler!({
      userId: 'a',
      kind: 'notification',
      tag: 'order-1',
      at: 2,
      origin: 'other',
    } as never);
    expect(a.dn()).toHaveLength(0);
    // Local close publishes the revoke so other replicas close theirs.
    rt.closeUser('b', 'suspended');
    expect(published).toContainEqual(
      expect.objectContaining({
        userId: 'b',
        kind: '__revoke',
        tag: 'suspended',
      }),
    );

    return Promise.resolve();
  });
});

describe('auth triggers close open streams immediately', () => {
  function stubRepo(extra: Record<string, unknown> = {}) {
    return {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((x: unknown) => x),
      save: jest.fn((x: unknown) => Promise.resolve(x)),
      increment: jest.fn().mockResolvedValue(undefined),
      ...extra,
    };
  }
  function makeAuth(
    users: ReturnType<typeof stubRepo>,
    realtime: { closeUser: jest.Mock },
  ) {
    return new AuthService(
      users as never,
      stubRepo() as never,
      stubRepo() as never,
      stubRepo() as never,
      stubRepo() as never,
      {
        create: (x: unknown) => x,
        save: jest.fn((x: unknown) => Promise.resolve(x)),
      } as never,
      { findOne: () => Promise.resolve(null) } as never,
      new JwtService({ secret: 'realtime-revoke-test-secret' }),
      { sendMail: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      realtime as never,
    );
  }

  it('logout() closes the user streams after the tokenVersion bump', async () => {
    const users = stubRepo();
    const realtime = { closeUser: jest.fn() };
    const svc = makeAuth(users, realtime);
    await svc.logout('u1');
    expect(users.increment).toHaveBeenCalledWith(
      { id: 'u1' },
      'tokenVersion',
      1,
    );
    expect(realtime.closeUser).toHaveBeenCalledWith('u1', 'logout');
  });

  it('a realtime failure never fails logout itself', async () => {
    const users = stubRepo();
    const realtime = {
      closeUser: jest.fn(() => {
        throw new Error('boom');
      }),
    };
    const svc = makeAuth(users, realtime);
    await expect(svc.logout('u1')).resolves.toEqual({
      loggedOut: true,
      scope: 'all',
    });
  });
});
