// R56 (NEW-3) — logout revokes the JWT server-side via a per-user token
// version: the token carries `tv` at sign time, POST /auth/logout bumps
// User.tokenVersion, and JwtAuthGuard rejects a token whose `tv` no longer
// matches. Unit-level: no DB, no HTTP — the service is built with stub
// repositories and a real JwtService, the guard with a stub DataSource.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import { AuthService } from './auth.module';
import { JwtAuthGuard } from '../common';
import { User, Employee, AuthSession } from '../entities';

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

function makeService(usersRepo: ReturnType<typeof stubRepo>) {
  const jwt = new JwtService({ secret: 'r56-new3-test-secret' });
  const svc = new AuthService(
    usersRepo as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    { create: (x: unknown) => x, save: jest.fn(async (x: unknown) => x) } as never,
    { findOne: async () => null } as never,
    jwt,
    { sendMail: jest.fn() } as never,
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
        entity === User ? userRow
        : entity === AuthSession ? { id: 's1', userId: 'u1', revokedAt: null, expiresAt: new Date(Date.now() + 86400000) }
        : null),
    })),
  };
  const guard = new JwtAuthGuard(jwt, new Reflector(), { get: () => ds } as unknown as ModuleRef);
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
    const user = { id: 'u1', phone: '01000000001', role: 'vendor', tokenVersion: 3 };
    const token = await (svc as unknown as { token(u: unknown): Promise<string> }).token(user);
    expect(jwt.decode(token)).toMatchObject({ sub: 'u1', tv: 3 });
  });

  it('token() defaults a missing tokenVersion to 0', async () => {
    const users = stubRepo();
    const { svc, jwt } = makeService(users);
    const token = await (svc as unknown as { token(u: unknown): Promise<string> }).token(
      { id: 'u1', phone: '01000000001', role: 'vendor' },
    );
    expect(jwt.decode(token)).toMatchObject({ tv: 0 });
  });

  it('logout() bumps tokenVersion by exactly 1 (atomic increment)', async () => {
    const users = stubRepo();
    const { svc } = makeService(users);
    await expect(svc.logout('u1')).resolves.toEqual({ loggedOut: true, scope: 'all' });
    expect(users.increment).toHaveBeenCalledTimes(1);
    expect(users.increment).toHaveBeenCalledWith({ id: 'u1' }, 'tokenVersion', 1);
  });

  it('guard accepts a token whose tv matches the live version', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1', status: 'active', role: 'vendor',
      tokenVersion: 2, mustChangePassword: false,
      emailVerified: true, phoneVerified: true,
    });
    const token = jwt.sign({ sub: 'u1', phone: '01000000001', role: 'vendor', tv: 2, typ: 'access', sid: 's1' });
    await expect(guard.canActivate(ctxFor(token))).resolves.toBe(true);
  });

  it('guard rejects a pre-logout token after the version bump (401)', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1', status: 'active', role: 'vendor',
      tokenVersion: 3, mustChangePassword: false,
      emailVerified: true, phoneVerified: true,
    });
    const oldToken = jwt.sign({ sub: 'u1', phone: '01000000001', role: 'vendor', tv: 2 });
    await expect(guard.canActivate(ctxFor(oldToken))).rejects.toThrow('انتهت جلستك');
  });

  it('guard rejects a legacy token without sid (continuous-session policy: one fresh sign-in)', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1', status: 'active', role: 'vendor',
      tokenVersion: 0, mustChangePassword: false,
      emailVerified: true, phoneVerified: true,
    });
    const legacy = jwt.sign({ sub: 'u1', phone: '01000000001', role: 'vendor' });
    await expect(guard.canActivate(ctxFor(legacy))).rejects.toThrow('انتهت جلستك');
  });

  it('guard rejects a legacy (no-tv) token after that user logs out once', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1', status: 'active', role: 'vendor',
      tokenVersion: 1, mustChangePassword: false,
      emailVerified: true, phoneVerified: true,
    });
    const legacy = jwt.sign({ sub: 'u1', phone: '01000000001', role: 'vendor' });
    await expect(guard.canActivate(ctxFor(legacy))).rejects.toThrow('انتهت جلستك');
  });

  it('guard rejects a logged-out token on the logout endpoint itself (already logged out)', async () => {
    const { guard, jwt } = makeGuard({
      id: 'u1', status: 'active', role: 'vendor',
      tokenVersion: 1, mustChangePassword: false,
      emailVerified: true, phoneVerified: true,
    });
    const dead = jwt.sign({ sub: 'u1', phone: '01000000001', role: 'vendor', tv: 0 });
    await expect(guard.canActivate(ctxFor(dead, '/auth/logout', 'POST'))).rejects.toThrow('انتهت جلستك');
  });
});
