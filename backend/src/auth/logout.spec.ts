// R56 (NEW-3) — logout revokes the JWT server-side via a per-user token
// version: the token carries `tv` at sign time, POST /auth/logout bumps
// User.tokenVersion, and JwtAuthGuard rejects a token whose `tv` no longer
// matches. Unit-level: no DB, no HTTP — the service is built with stub
// repositories and a real JwtService, the guard with a stub DataSource.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import { AuthService, isPreMigrationLogoutError } from './auth.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession } from '../entities';
import { hashLogoutNonce } from './logout-nonce';
import * as fs from 'fs';
import * as path from 'path';

type StubExtra = {
  __qbCalls?: unknown[][];
  __affected?: number;
};
type StubQb = {
  update: (...a: unknown[]) => StubQb;
  set: (...a: unknown[]) => StubQb;
  where: (...a: unknown[]) => StubQb;
  execute: () => Promise<{ affected: number }>;
};
function stubRepo(extra: StubExtra = {}) {
  return {
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x?: unknown) => Promise.resolve(x)),
    increment: jest.fn().mockResolvedValue(undefined),
    update: jest.fn((): Promise<{ affected: number }> =>
      Promise.resolve({ affected: 1 }),
    ),
    __qbCalls: [] as unknown[][],
    createQueryBuilder: jest.fn((): StubQb => {
      const calls = extra.__qbCalls ?? [];
      const qb: StubQb = {
        update: jest.fn((...a: unknown[]) => {
          calls.push(['update', ...a]);
          return qb;
        }),
        set: jest.fn((...a: unknown[]) => {
          calls.push(['set', ...a]);
          return qb;
        }),
        where: jest.fn((...a: unknown[]) => {
          calls.push(['where', ...a]);
          return qb;
        }),
        execute: jest.fn(() =>
          Promise.resolve({
            affected: extra.__affected ?? 1,
          }),
        ),
      };
      return qb;
    }),
    ...extra,
  };
}

function makeService(
  usersRepo: ReturnType<typeof stubRepo>,
  nonceRepo: ReturnType<typeof stubRepo> = stubRepo(),
) {
  const jwt = new JwtService({ secret: 'r56-new3-test-secret' });
  const svc = new AuthService(
    usersRepo as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    {
      create: (x: unknown) => x,
      save: jest.fn((x?: unknown) => Promise.resolve(x)),
    } as never,
    { findOne: () => Promise.resolve(null) } as never,
    jwt,
    { sendMail: jest.fn() } as never,
    undefined, // teamMembers
    undefined, // sessions
    undefined, // refreshTokens
    undefined, // notifications
    undefined, // realtime
    // logout_nonces registry: `lo` is only minted when wired; its
    // save is the authoritative persist OFF-18 retries.
    nonceRepo as never,
  );
  return { svc, jwt };
}

function makeGuard(userRow: Record<string, unknown> | null) {
  const jwt = new JwtService({ secret: 'r56-new3-test-secret' });
  const ds = {
    // The guard looks up the User row, then (non-admin) the Employee row:
    // the employee lookup must answer null here, or the guard reads the
    // user row as an employee and rejects on its missing accountStatus.
    getRepository: jest.fn((entity: unknown) => ({
      findOne: jest.fn().mockResolvedValue(
        entity === User
          ? userRow
          : entity === AuthSession
            ? {
                id: 's1',
                userId: 'u1',
                revokedAt: null,
                expiresAt: new Date(Date.now() + 86400000),
              }
            : null,
      ),
    })),
  };
  const guard = new JwtAuthGuard(jwt, new Reflector(), {
    get: () => ds,
  } as unknown as ModuleRef);
  return { guard, jwt };
}

function ctxFor(token: string | undefined, path = '/auth/me', method = 'GET') {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: token ? { authorization: `Bearer ${token}` } : {},
        path,
        method,
        url: path,
      }),
    }),
  } as never;
}

describe('R56 NEW-3 logout revocation', () => {
  it('token() embeds the user tokenVersion as `tv`', async () => {
    const users = stubRepo();
    const { svc, jwt } = makeService(users);
    const user = {
      id: 'u1',
      phone: '01000000001',
      role: 'vendor',
      tokenVersion: 3,
    };
    const token = await (
      svc as unknown as { token(u: unknown): Promise<string> }
    ).token(user);
    expect(jwt.decode(token)).toMatchObject({ sub: 'u1', tv: 3 });
  });

  it('token() defaults a missing tokenVersion to 0', async () => {
    const users = stubRepo();
    const { svc, jwt } = makeService(users);
    const token = await (
      svc as unknown as { token(u: unknown): Promise<string> }
    ).token({ id: 'u1', phone: '01000000001', role: 'vendor' });
    expect(jwt.decode(token)).toMatchObject({ tv: 0 });
  });

  it('logout() with no sid central-revokes: tokenVersion bump + legacy nonce slot cleared', async () => {
    const qbCalls: unknown[][] = [];
    const users = stubRepo({ __qbCalls: qbCalls });
    const { svc } = makeService(users);
    await expect(svc.logout('u1')).resolves.toEqual({
      loggedOut: true,
      scope: 'all',
    });
    expect(users.increment).toHaveBeenCalledTimes(1);
    expect(users.increment).toHaveBeenCalledWith(
      { id: 'u1' },
      'tokenVersion',
      1,
    );
    // Final merge: central revoke also clears the legacy nonce slot
    // so no stale nonce can claim a later sign-in.
    expect(users.update).toHaveBeenCalledWith(
      { id: 'u1' },
      { logoutNonceHash: null },
    );
  });

  it('logoutPending is a conditional atomic update on the nonce hash (no verify-then-bump race)', async () => {
    const qbCalls: unknown[][] = [];
    const users = stubRepo({ __qbCalls: qbCalls, __affected: 1 });
    const { svc } = makeService(users);
    const uid = '11111111-1111-4111-8111-111111111111';
    await expect(svc.logoutPending(uid, 'nonce-value-123456')).resolves.toEqual(
      { loggedOut: true },
    );
    const whereCall = qbCalls.find((c) => c[0] === 'where');
    expect(whereCall).toBeTruthy();
    expect(JSON.stringify(whereCall)).toContain(
      hashLogoutNonce('nonce-value-123456'),
    );
    expect(users.findOne).not.toHaveBeenCalled();
  });

  it('logoutPending with a superseded/wrong nonce affects 0 rows and reports false', async () => {
    const users = stubRepo({ __qbCalls: [], __affected: 0 });
    const { svc } = makeService(users);
    const uid = '11111111-1111-4111-8111-111111111111';
    await expect(svc.logoutPending(uid, 'nonce-value-123456')).resolves.toEqual(
      { loggedOut: false },
    );
  });

  it('logoutPending registry lookup error (non-migration) fails closed: no legacy all-device bump', async () => {
    const users = stubRepo({ __qbCalls: [], __affected: 1 });
    const nonces = stubRepo();
    nonces.findOne = jest.fn(() =>
      Promise.reject(
        Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
      ),
    );
    const { svc } = makeService(users, nonces);
    const uid = '11111111-1111-4111-8111-111111111111';
    await expect(
      svc.logoutPending(uid, 'nonce-value-123456'),
    ).rejects.toThrow('connection reset');
    // The legacy slot (tokenVersion bump = all devices) never ran.
    expect(users.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('logoutPending proven pre-migration lookup error (42P01) may use the legacy slot', async () => {
    const users = stubRepo({ __qbCalls: [], __affected: 1 });
    const nonces = stubRepo();
    nonces.findOne = jest.fn(() =>
      Promise.reject(
        Object.assign(new Error('relation does not exist'), {
          driverError: { code: '42P01' },
        }),
      ),
    );
    const { svc } = makeService(users, nonces);
    const uid = '11111111-1111-4111-8111-111111111111';
    await expect(svc.logoutPending(uid, 'nonce-value-123456')).resolves.toEqual(
      { loggedOut: true },
    );
    expect(users.createQueryBuilder).toHaveBeenCalled();
  });

  it('isPreMigrationLogoutError: only 42P01/42703 prove the old shape', () => {
    expect(isPreMigrationLogoutError({ code: '42P01' })).toBe(true);
    expect(isPreMigrationLogoutError({ driverError: { code: '42703' } })).toBe(
      true,
    );
    expect(isPreMigrationLogoutError({ code: '42501' })).toBe(false);
    expect(isPreMigrationLogoutError(new Error('boom'))).toBe(false);
    expect(isPreMigrationLogoutError(null)).toBe(false);
  });

  it('logout-pending is in the auth-sensitive rate-limit set', () => {
    const main = fs.readFileSync(
      path.join(__dirname, '..', 'main.ts'),
      'utf-8',
    );
    const i = main.indexOf('AUTH_SENSITIVE');
    expect(main.slice(i, i + 400)).toContain("'/logout-pending'");
  });

  it('guard accepts a token whose tv matches the live version', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1',
      status: 'active',
      role: 'vendor',
      tokenVersion: 2,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
    });
    const token = jwt.sign({
      sub: 'u1',
      phone: '01000000001',
      role: 'vendor',
      tv: 2,
      typ: 'access',
      sid: 's1',
    });
    await expect(guard.canActivate(ctxFor(token))).resolves.toBe(true);
  });

  it('guard rejects a pre-logout token after the version bump (401)', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1',
      status: 'active',
      role: 'vendor',
      tokenVersion: 3,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
    });
    const oldToken = jwt.sign({
      sub: 'u1',
      phone: '01000000001',
      role: 'vendor',
      tv: 2,
    });
    await expect(guard.canActivate(ctxFor(oldToken))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('guard rejects a legacy token without sid (continuous-session policy: one fresh sign-in)', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1',
      status: 'active',
      role: 'vendor',
      tokenVersion: 0,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
    });
    const legacy = jwt.sign({
      sub: 'u1',
      phone: '01000000001',
      role: 'vendor',
    });
    await expect(guard.canActivate(ctxFor(legacy))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('guard rejects a legacy (no-tv) token after that user logs out once', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1',
      status: 'active',
      role: 'vendor',
      tokenVersion: 1,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
    });
    const legacy = jwt.sign({
      sub: 'u1',
      phone: '01000000001',
      role: 'vendor',
    });
    await expect(guard.canActivate(ctxFor(legacy))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('guard rejects a logged-out token on the logout endpoint itself (already logged out)', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1',
      status: 'active',
      role: 'vendor',
      tokenVersion: 1,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
    });
    const dead = jwt.sign({
      sub: 'u1',
      phone: '01000000001',
      role: 'vendor',
      tv: 0,
    });
    await expect(
      guard.canActivate(ctxFor(dead, '/auth/logout', 'POST')),
    ).rejects.toThrow('انتهت جلستك');
  });
});

describe('OFF-18 nonce persist failure is retried and never silently embeds an unverifiable lo', () => {
  it('transient persist failure retries once and token carries lo', async () => {
    const users = stubRepo();
    // Registry save is the authoritative persist; a transient
    // failure retries the whole mint-persist once.
    users.update = jest.fn((): Promise<{ affected: number }> =>
      Promise.resolve({ affected: 1 }),
    );
    const nonces = stubRepo();
    nonces.save = jest
      .fn((x?: unknown): Promise<unknown> => Promise.resolve(x))
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({});
    const { svc, jwt } = makeService(users, nonces);
    const token = await (
      svc as unknown as { token(u: unknown): Promise<string> }
    ).token({
      id: 'u1',
      phone: '01000000001',
      role: 'vendor',
      tokenVersion: 1,
    });
    expect(nonces.save).toHaveBeenCalledTimes(2);
    expect(jwt.decode<{ lo?: unknown }>(token)?.lo).toBeTruthy();
  });

  it('persistent persist failure issues token WITHOUT lo (client warns at logout, OFF-10)', async () => {
    const users = stubRepo();
    users.update = jest.fn((): Promise<{ affected: number }> =>
      Promise.reject(new Error('column missing')),
    );
    const nonces = stubRepo();
    nonces.save = jest.fn((): Promise<unknown> =>
      Promise.reject(new Error('table missing')),
    );
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { svc, jwt } = makeService(users, nonces);
    const token = await (
      svc as unknown as { token(u: unknown): Promise<string> }
    ).token({
      id: 'u1',
      phone: '01000000001',
      role: 'vendor',
      tokenVersion: 1,
    });
    expect(nonces.save).toHaveBeenCalledTimes(2);
    expect(jwt.decode<{ lo?: unknown }>(token)?.lo).toBeUndefined();
    expect(err.mock.calls.flat().join(' ')).toContain('OFF-18');
    err.mockRestore();
  });
});
