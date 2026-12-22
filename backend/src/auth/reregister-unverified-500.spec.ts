// Python FULL R35 (2026-12-22): re-registering a still-UNVERIFIED
// email with the SAME name+phone+password returned 500. Root cause:
// User.passwordHash is select:false (Adv5-sec P2-5), but registerEmail
// / register loaded `existing` with a plain findOne and then ran
// bcrypt.compare(dto.password, existing.passwordHash) for the P2-9
// same-credential check — passwordHash was undefined on a real
// repository, so bcrypt threw. Unit fakes returned the hash
// unconditionally, which is why no spec caught it. These tests use a
// select-aware fake: passwordHash is present ONLY when the caller
// explicitly selects it (findUserWithHash), exactly like TypeORM.
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.module';

jest.setTimeout(30000);

type Row = Record<string, unknown>;
let seq = 0;

function match(r: Row, where: Row): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (v && typeof v === 'object' && '_type' in (v as Row)) {
      const op = v as { _type: string; _value?: unknown };
      if (op._type === 'isNull') return r[k] == null;
      if (op._type === 'not') return r[k] !== op._value;
      if (op._type === 'lessThan')
        return Number(r[k]) < Number(op._value);
      if (op._type === 'moreThan')
        return (
          new Date(r[k] as string).getTime() >
          new Date(op._value as string).getTime()
        );
    }
    return r[k] === v;
  });
}

function memRepo(rows: Row[] = [], selectAware = false) {
  return {
    rows,
    // Real repositories carry metadata; findUserWithHash derives its
    // explicit select (incl. passwordHash) from it.
    metadata: selectAware
      ? {
          columns: [
            'id',
            'phone',
            'email',
            'passwordHash',
            'fullName',
            'role',
            'status',
            'emailVerified',
            'phoneVerified',
            'tokenVersion',
            'gender',
            'createdAt',
          ].map((propertyName) => ({ propertyName })),
        }
      : undefined,
    findOne: jest.fn(
      ({
        where,
        order,
        select,
      }: {
        where?: Row;
        order?: { createdAt?: string };
        select?: Record<string, boolean>;
      } = {}) => {
        let hits = rows.filter((r) => match(r, where ?? {}));
        if (order?.createdAt === 'DESC')
          hits = hits.sort(
            (a, b) =>
              new Date(b.createdAt as string).getTime() -
              new Date(a.createdAt as string).getTime(),
          );
        const hit = hits[0];
        if (!hit) return Promise.resolve(null);
        if (!selectAware) return Promise.resolve(hit);
        // select:false semantics: passwordHash only when named.
        const copy: Row = { ...hit };
        if (!select?.passwordHash) delete copy.passwordHash;
        return Promise.resolve(copy);
      },
    ),
    find: jest.fn(({ where }: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, where ?? {}))),
    ),
    count: jest.fn(({ where }: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, where ?? {})).length),
    ),
    create: jest.fn((x: Row) => ({
      id: `id-${++seq}`,
      createdAt: new Date(),
      attempts: 0,
      tokenVersion: 0,
      status: 'active',
      ...x,
    })),
    save: jest.fn((x: Row) => {
      if (!x.id) x.id = `id-${++seq}`;
      if (!x.createdAt) x.createdAt = new Date();
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = { ...rows[i], ...x };
      else rows.push(x);
      return Promise.resolve(x);
    }),
    update: jest.fn((where: Row, patch: Row) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, where)) {
          for (const [k, v] of Object.entries(patch))
            r[k] = typeof v === 'function' ? Number(r[k] ?? 0) + 1 : v;
          affected++;
        }
      return Promise.resolve({ affected });
    }),
    delete: jest.fn((where: Row) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--)
        if (match(rows[i], where)) rows.splice(i, 1);
      return Promise.resolve({ affected: before - rows.length });
    }),
  };
}

const NAME = 'عميل اختبار تفعيل عام';
const PW = 'SyntheticPass2026!';

function makeSvc(users: Row[] = [], otps: Row[] = []) {
  const sent: Array<{ email: string; code: string }> = [];
  const usersRepo = memRepo(users, true);
  const otpsRepo = memRepo(otps);
  const svc = new AuthService(
    usersRepo as never,
    otpsRepo as never,
    memRepo() as never,
    memRepo() as never,
    memRepo() as never,
    {
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
    } as never,
    { findOne: () => Promise.resolve(null) } as never,
    new JwtService({ secret: 'reregister-500-test-secret' }),
    {
      sendActivationCode: jest.fn((email: string, code: string) => {
        sent.push({ email, code });
        return Promise.resolve();
      }),
    } as never,
    memRepo() as never,
  );
  return { svc, usersRepo, otpsRepo, sent };
}

async function unverifiedUser(extra: Row = {}): Promise<Row> {
  return {
    id: 'u-unverified',
    email: 'rereg@example.test',
    phone: '01012345670',
    fullName: NAME,
    role: 'customer',
    status: 'active',
    emailVerified: false,
    phoneVerified: false,
    passwordHash: await bcrypt.hash(PW, 4),
    tokenVersion: 0,
    createdAt: new Date(Date.now() - 3600_000),
    ...extra,
  };
}

describe('re-register unverified (select:false passwordHash)', () => {
  it('email: same name+phone+password re-issues a code, never throws', async () => {
    const { svc, otpsRepo, sent } = makeSvc([await unverifiedUser()]);
    const r = await svc.registerEmail({
      fullName: NAME,
      email: 'rereg@example.test',
      password: PW,
      phone: '01012345670',
    });
    expect(r.sent).toBe(true);
    expect(sent).toHaveLength(1);
    // Same credential => no pending binding planted (P2-9), so verify
    // works without resending the password.
    const row = otpsRepo.rows[otpsRepo.rows.length - 1];
    expect(row.pendingPasswordHash ?? null).toBeNull();
    const res = await svc.verifyEmail('rereg@example.test', sent[0].code);
    expect(res.token).toBeTruthy();
  });

  it('email: different password still rides pending (pre-hijack intact)', async () => {
    const { svc, otpsRepo, sent } = makeSvc([await unverifiedUser()]);
    const r = await svc.registerEmail({
      fullName: NAME,
      email: 'rereg@example.test',
      password: 'OtherSynthetic2026!',
      phone: '01012345670',
    });
    expect(r.sent).toBe(true);
    const row = otpsRepo.rows[otpsRepo.rows.length - 1];
    expect(row.pendingPasswordHash).toBeTruthy();
    await expect(
      svc.verifyEmail('rereg@example.test', sent[0].code),
    ).rejects.toThrow();
  });

  it('phone: same name+password re-issues a code, never throws', async () => {
    const { svc, otpsRepo } = makeSvc([
      await unverifiedUser({ email: null }),
    ]);
    const r = await svc.register({
      fullName: NAME,
      phone: '01012345670',
      password: PW,
    } as never);
    expect(r.id).toBe('u-unverified');
    const row = otpsRepo.rows[otpsRepo.rows.length - 1];
    expect(row.pendingPasswordHash ?? null).toBeNull();
  });
});
