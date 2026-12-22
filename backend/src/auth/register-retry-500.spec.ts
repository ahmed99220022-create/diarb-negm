// Register-retry 500 (found live 2026-12-22, pool3-503 proof):
// a registration shed with 503 after its user row committed is
// retried by the client with the SAME payload. The account is
// still unverified, so register()/registerEmail() take the
// re-registration path and compare the password against
// existing.passwordHash — but passwordHash is select:false and
// `existing` was loaded with a plain findOne, so the hash was
// undefined and bcrypt.compare threw "data and hash arguments
// required" => 500, breaking the graceful-503 retry contract.
// The stub below mimics select:false faithfully: the hash is
// present ONLY when the query's select names it (as
// findUserWithHash does). Both paths must load existing that way.
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.module';

const PW = 'Retry-Pw-123456';
const NAME = 'عميل اختبار إعادة تسجيل';

function stubRepo(extra: Record<string, unknown> = {}) {
  return {
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    ...extra,
  };
}

function makeService(
  existing: Record<string, unknown>,
  usersExtra: Record<string, unknown> = {},
) {
  const hash = bcrypt.hashSync(PW, 4);
  const users = stubRepo({
    // Real repositories carry metadata; findUserWithHash derives
    // its explicit select from it.
    metadata: {
      columns: Object.keys(existing).map((propertyName) => ({
        propertyName,
      })),
    },
    ...usersExtra,
  });
  users.findOne.mockImplementation((opts: { select?: Record<string, true> }) =>
    Promise.resolve(
      opts?.select?.passwordHash
        ? { ...existing, passwordHash: hash }
        : { ...existing },
    ),
  );
  const svc = new AuthService(
    users as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    { findOne: () => Promise.resolve(null) } as never,
    new JwtService({ secret: 'retry-test-secret' }),
    { sendActivationCode: jest.fn().mockResolvedValue(undefined) } as never,
  );
  return svc;
}

describe('register retry of an unverified account (503-retry contract)', () => {
  it('phone path: same payload re-registers, never bcrypt 500', async () => {
    const svc = makeService({
      id: 'u1',
      phone: '01000000001',
      email: null,
      fullName: NAME,
      role: 'customer',
      phoneVerified: false,
      emailVerified: false,
      passwordHash: undefined,
    });
    const r = await svc.register({
      phone: '01000000001',
      password: PW,
      fullName: NAME,
    });
    expect(r).toMatchObject({ id: 'u1', role: 'customer' });
  });

  it('email path: same payload re-registers, never bcrypt 500', async () => {
    const svc = makeService({
      id: 'u2',
      phone: '01000000001',
      email: 'retry@example.com',
      fullName: NAME,
      role: 'customer',
      phoneVerified: false,
      emailVerified: false,
      passwordHash: undefined,
    });
    const r = await svc.registerEmail({
      email: 'retry@example.com',
      phone: '01000000001',
      password: PW,
      fullName: NAME,
    });
    expect(r).toMatchObject({ id: 'u2', sent: true });
  });

  it('pool exhaustion taking the code lock rethrows (filter 503), not 429', async () => {
    const poolErr = new Error('timeout exceeded when trying to connect');
    const svc = makeService(
      {
        id: 'u3',
        phone: '01000000001',
        email: null,
        fullName: NAME,
        role: 'customer',
        phoneVerified: false,
        emailVerified: false,
        passwordHash: undefined,
      },
      {
        manager: {
          connection: {
            createQueryRunner: () => ({
              connect: () => Promise.reject(poolErr),
              query: jest.fn(),
              release: jest.fn().mockResolvedValue(undefined),
            }),
          },
        },
      },
    );
    await expect(
      svc.register({ phone: '01000000001', password: PW, fullName: NAME }),
    ).rejects.toBe(poolErr);
  });
});
