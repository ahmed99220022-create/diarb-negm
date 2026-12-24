// Dynamic synthetic probe: auth/session/OTP/step-up (in-memory repos only).
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { AuthService, AuthController, hashOtpCode } from './auth.module';
import { mintRefreshToken, hashRefreshToken } from './session-policy';

jest.setTimeout(60000);
const PW = 'SyntheticPass2026!x';
const HASH = bcrypt.hashSync(PW, 10);
let seq = 0;
const uniq = () =>
  `${Date.now().toString(36)}${(seq++).toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const uuid = () => crypto.randomUUID();

type Row = {
  [key: string]: unknown;
  id?: string;
  createdAt?: Date | string;
  lastUsedAt?: Date | string;
};
interface UserRow extends Row {
  id: string;
  email: string;
  phone: string;
  passwordHash: string;
  tokenVersion: number;
  emailVerified: boolean;
}
interface SessionRow extends Row {
  id: string;
  familyId: string;
  authTimeAt: Date;
  revokedAt: Date | null;
}
interface OtpRow extends Row {
  id: string;
  attempts: number;
}
function matchVal(actual: unknown, cond: unknown): boolean {
  if (cond && typeof cond === 'object' && '_type' in cond) {
    const c = cond as { _type?: unknown; _value?: unknown };
    const t = c._type;
    const v = c._value;
    if (t === 'isNull') return actual == null;
    if (t === 'lessThan')
      return (
        (typeof actual === 'number' || actual instanceof Date) &&
        (typeof v === 'number' || v instanceof Date) &&
        actual < v
      );
    if (t === 'moreThan')
      return (
        (typeof actual === 'number' || actual instanceof Date) &&
        (typeof v === 'number' || v instanceof Date) &&
        actual > v
      );
    if (t === 'not') return actual !== v;
    if (t === 'in') return Array.isArray(v) && v.includes(actual);
    if (t === 'equal') return actual === v;
    return false;
  }
  return actual === cond;
}
type FindOpts = {
  where?: Row;
  order?: { createdAt?: string; lastUsedAt?: string };
};
const matches = (row: Row, where: Row = {}) =>
  Object.entries(where).every(([k, v]) => matchVal(row[k], v));

class Repo {
  rows: Row[] = [];
  constructor(seed: Row[] = []) {
    this.rows = seed;
  }
  findOne(opts: FindOpts = {}) {
    const where = opts.where ?? {};
    let found = this.rows.filter((r) => matches(r, where));
    if (opts.order?.createdAt === 'DESC')
      found = [...found].sort(
        (a, b) => +new Date(b.createdAt ?? 0) - +new Date(a.createdAt ?? 0),
      );
    return Promise.resolve(found[0] ?? null);
  }
  find(opts: FindOpts = {}) {
    let found = this.rows.filter((r) => matches(r, opts.where ?? {}));
    if (opts.order?.lastUsedAt === 'DESC')
      found = [...found].sort(
        (a, b) => +new Date(b.lastUsedAt ?? 0) - +new Date(a.lastUsedAt ?? 0),
      );
    if (opts.order?.createdAt === 'DESC')
      found = [...found].sort(
        (a, b) => +new Date(b.createdAt ?? 0) - +new Date(a.createdAt ?? 0),
      );
    return Promise.resolve(found);
  }
  create(x: Row) {
    return {
      id: uuid(),
      createdAt: new Date(),
      attempts: 0,
      usedAt: null,
      ...x,
    };
  }
  save(x: Row) {
    if (!x.id) x.id = uuid();
    const i = this.rows.findIndex((r) => r.id === x.id);
    if (i >= 0) this.rows[i] = x;
    else this.rows.push(x);
    return Promise.resolve(x);
  }
  update(criteria: Row, partial: Row) {
    let affected = 0;
    for (const r of this.rows) {
      if (!matches(r, criteria)) continue;
      for (const [k, v] of Object.entries(partial)) {
        r[k] =
          typeof v === 'function'
            ? (typeof r[k] === 'number' ? r[k] : 0) + 1
            : v;
      }
      affected++;
    }
    return Promise.resolve({ affected });
  }
  increment(criteria: Row, field: string, by: number) {
    let affected = 0;
    for (const r of this.rows)
      if (matches(r, criteria)) {
        r[field] = (typeof r[field] === 'number' ? r[field] : 0) + by;
        affected++;
      }
    return Promise.resolve({ affected });
  }
  count(opts: FindOpts = {}) {
    return Promise.resolve(
      this.rows.filter((r) => matches(r, opts.where ?? {})).length,
    );
  }
  delete(criteria: Row) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !matches(r, criteria));
    return Promise.resolve({ affected: before - this.rows.length });
  }
}

function makeUser(over: Partial<UserRow> = {}): UserRow {
  const u = uniq();
  return {
    id: uuid(),
    role: 'customer',
    email: `syn-${u}@example.invalid`,
    phone: `010${String(10000000 + ((seq * 7919) % 89999999))}`,
    passwordHash: HASH,
    fullName: 'Synthetic Test User Person',
    emailVerified: true,
    phoneVerified: true,
    status: 'active',
    tokenVersion: 0,
    mustChangePassword: false,
    gender: null,
    activationMethod: 'code',
    logoutNonceHash: null,
    ...over,
  };
}
function makeSession(
  userId: string,
  over: Partial<SessionRow> = {},
): SessionRow {
  const now = new Date();
  return {
    id: uuid(),
    userId,
    familyId: uuid(),
    client: 'web',
    deviceLabel: 'probe',
    createdAt: now,
    lastUsedAt: now,
    authTimeAt: now,
    expiresAt: new Date(Date.now() + 86400000),
    revokedAt: null,
    revokeReason: null,
    stepUpRequired: false,
    riskReason: null,
    tokenVersion: 0,
    fingerprintHash: null,
    ipHash: null,
    ...over,
  };
}
function makeOtp(
  ident: { email?: string; phone?: string },
  purpose: string,
  code = '123456',
  over: Partial<OtpRow> = {},
): OtpRow {
  const idv = (ident.email ?? ident.phone) as string;
  return {
    id: uuid(),
    ...ident,
    purpose,
    codeHash: hashOtpCode(code, purpose, idv),
    expiresAt: new Date(Date.now() + 600000),
    usedAt: null,
    attempts: 0,
    createdAt: new Date(),
    pendingPasswordHash: null,
    ...over,
  };
}
function world(
  seed: {
    users?: UserRow[];
    otps?: OtpRow[];
    sessions?: SessionRow[];
    refresh?: Row[];
  } = {},
) {
  const users = new Repo(seed.users ?? []);
  const otps = new Repo(seed.otps ?? []);
  const sessions = new Repo(seed.sessions ?? []);
  const refreshTokens = new Repo(seed.refresh ?? []);
  const audit = new Repo();
  const notifications = new Repo();
  const mailer = {
    sent: [] as unknown[][],
    sendActivationCode(this: { sent: unknown[][] }, ...a: unknown[]) {
      this.sent.push(a);
      return Promise.resolve();
    },
    lastFileCode: () => null,
  };
  const svc = new AuthService(
    users as never,
    otps as never,
    { findOne: () => Promise.resolve(null) } as never,
    { find: () => Promise.resolve([]) } as never,
    { findOne: () => Promise.resolve(null) } as never,
    audit as never,
    { findOne: () => Promise.resolve(null) } as never,
    { sign: () => 'synthetic-access-token' } as never,
    mailer as never,
    { find: () => Promise.resolve([]) } as never,
    sessions as never,
    refreshTokens as never,
    notifications as never,
    undefined,
    new Repo() as never,
    undefined,
    undefined,
    undefined,
    new Repo() as never,
  );
  return { svc, users, otps, sessions, refreshTokens, audit, mailer };
}
async function errOf(
  p: Promise<unknown>,
): Promise<{ status: number; message: string }> {
  try {
    await p;
    return { status: 200, message: 'OK' };
  } catch (e: unknown) {
    const err = e as {
      status?: unknown;
      getStatus?: () => unknown;
      message?: unknown;
    } | null;
    const status = err?.status ?? err?.getStatus?.() ?? 500;
    return {
      status: typeof status === 'number' ? status : 500,
      message: typeof err?.message === 'string' ? err.message : String(e),
    };
  }
}

describe('enumeration: OTP verify/reset must not reveal live-code/account existence', () => {
  it('resetPassword wrong code: ghost == real live code == exhausted code', async () => {
    const ghost = world();
    const g = await errOf(
      ghost.svc.resetPassword(
        `ghost-${uniq()}@example.invalid`,
        '000000',
        'NewSynthetic2026!y',
      ),
    );
    const u = makeUser();
    const otp = makeOtp({ email: u.email }, 'password_reset');
    const real = world({ users: [u], otps: [otp] });
    const r = await errOf(
      real.svc.resetPassword(u.email, '000000', 'NewSynthetic2026!y'),
    );
    expect(r).toEqual(g);
    // exhaust attempts then probe again: still identical to ghost
    for (let i = 0; i < 5; i++)
      await errOf(
        real.svc.resetPassword(u.email, '000000', 'NewSynthetic2026!y'),
      );
    const exhausted = await errOf(
      real.svc.resetPassword(u.email, '123456', 'NewSynthetic2026!y'),
    );
    expect(exhausted).toEqual(g);
    expect(otp.attempts).toBe(5);
  });
  it('verifyEmail wrong code: ghost == real unverified == exhausted', async () => {
    const ghost = world();
    const g = await errOf(
      ghost.svc.verifyEmail(`ghost-${uniq()}@example.invalid`, '000000'),
    );
    const u = makeUser({ emailVerified: false });
    const otp = makeOtp({ email: u.email }, 'activation');
    const real = world({ users: [u], otps: [otp] });
    expect(await errOf(real.svc.verifyEmail(u.email, '000000'))).toEqual(g);
    for (let i = 0; i < 5; i++)
      await errOf(real.svc.verifyEmail(u.email, '000000'));
    expect(await errOf(real.svc.verifyEmail(u.email, '123456'))).toEqual(g);
  });
  it('verifyPhoneOtp wrong code: ghost == real unverified == exhausted', async () => {
    const ghost = world();
    const g = await errOf(ghost.svc.verifyPhoneOtp('01099998888', '000000'));
    const u = makeUser({ phoneVerified: false, emailVerified: false });
    const otp = makeOtp({ phone: u.phone }, 'activation');
    const real = world({ users: [u], otps: [otp] });
    expect(await errOf(real.svc.verifyPhoneOtp(u.phone, '000000'))).toEqual(g);
    for (let i = 0; i < 5; i++)
      await errOf(real.svc.verifyPhoneOtp(u.phone, '000000'));
    expect(await errOf(real.svc.verifyPhoneOtp(u.phone, '123456'))).toEqual(g);
  });
  it('forgot/resend issuance: ghost == real == verified shape', async () => {
    const u = makeUser();
    const uv = makeUser({ emailVerified: false });
    const uVerifiedFresh = makeUser();
    const w = world({ users: [u, uv, uVerifiedFresh] });
    const g1 = await w.svc.forgotPassword(`ghost-${uniq()}@example.invalid`);
    const r1 = await w.svc.forgotPassword(u.email);
    expect({ ...r1, email: 'x' }).toEqual({ ...g1, email: 'x' });
    expect(w.mailer.sent.length).toBe(1); // only real got mail
    const g2 = await w.svc.resendEmailCode(`ghost-${uniq()}@example.invalid`);
    const r2 = await w.svc.resendEmailCode(uv.email);
    const v2 = await w.svc.resendEmailCode(uVerifiedFresh.email);
    expect({ ...r2, email: 'x' }).toEqual({ ...g2, email: 'x' });
    expect({ ...v2, email: 'x' }).toEqual({ ...g2, email: 'x' });
  });
  it('login wrong password: ghost == real (email + phone)', async () => {
    const u = makeUser();
    const w = world({ users: [u] });
    const g = await errOf(
      w.svc.loginEmail(
        {
          email: `ghost-${uniq()}@example.invalid`,
          password: 'WrongPass2026!z',
        },
        { ip: `10.0.0.${(seq % 200) + 1}` },
      ),
    );
    const r = await errOf(
      w.svc.loginEmail(
        { email: u.email, password: 'WrongPass2026!z' },
        { ip: `10.0.1.${(seq % 200) + 1}` },
      ),
    );
    expect(r).toEqual(g);
    const gp = await errOf(
      w.svc.login(
        { phone: '01099997777', password: 'WrongPass2026!z' },
        { ip: `10.0.2.${(seq % 200) + 1}` },
      ),
    );
    const rp = await errOf(
      w.svc.login(
        { phone: u.phone, password: 'WrongPass2026!z' },
        {
          ip: `10.0.3.${(seq % 200) + 1}`,
        },
      ),
    );
    expect(rp).toEqual(gp);
  });
});

describe('OTP lifecycle', () => {
  it('reset correct code once; reuse fails; all sessions revoked; tv bumped', async () => {
    const u = makeUser();
    const s1 = makeSession(u.id);
    const s2 = makeSession(u.id);
    const otp = makeOtp({ email: u.email }, 'password_reset');
    const w = world({ users: [u], otps: [otp], sessions: [s1, s2] });
    await expect(
      w.svc.resetPassword(u.email, '123456', 'NewSynthetic2026!y'),
    ).resolves.toEqual({ reset: true });
    expect(s1.revokedAt).toBeTruthy();
    expect(s2.revokedAt).toBeTruthy();
    expect(u.tokenVersion).toBe(1);
    expect(
      (
        await errOf(
          w.svc.resetPassword(u.email, '123456', 'AnotherSynthetic2026!y'),
        )
      ).status,
    ).toBe(400);
    expect(await bcrypt.compare('NewSynthetic2026!y', u.passwordHash)).toBe(
      true,
    );
  });
  it('expired OTP correct code fails; verifyEmail correct once then reuse fails', async () => {
    const u = makeUser({ emailVerified: false });
    const expired = makeOtp({ email: u.email }, 'activation', '123456', {
      expiresAt: new Date(Date.now() - 1000),
    });
    const w1 = world({ users: [u], otps: [expired] });
    expect((await errOf(w1.svc.verifyEmail(u.email, '123456'))).status).toBe(
      400,
    );
    const u2 = makeUser({ emailVerified: false });
    const otp = makeOtp({ email: u2.email }, 'activation');
    const w2 = world({ users: [u2], otps: [otp] });
    const ok = (await w2.svc.verifyEmail(u2.email, '123456', PW)) as {
      token: string;
    };
    expect(ok.token).toBeTruthy();
    expect(u2.emailVerified).toBe(true);
    expect(
      (await errOf(w2.svc.verifyEmail(u2.email, '123456', PW))).status,
    ).toBe(400);
  });
  it('concurrent double-verify same code: exactly one succeeds', async () => {
    const u = makeUser({ emailVerified: false });
    const otp = makeOtp({ email: u.email }, 'activation');
    const w = world({ users: [u], otps: [otp] });
    const res = await Promise.allSettled([
      w.svc.verifyEmail(u.email, '123456', PW),
      w.svc.verifyEmail(u.email, '123456', PW),
    ]);
    expect(res.filter((r) => r.status === 'fulfilled').length).toBe(1);
  });
});

describe('session expiry/revocation + refresh', () => {
  function refreshWorld(over: Row = {}, sessOver: Partial<SessionRow> = {}) {
    const u = makeUser();
    const s = makeSession(u.id, sessOver);
    const tok = mintRefreshToken(s.id);
    const row = {
      id: uuid(),
      sessionId: s.id,
      familyId: s.familyId,
      userId: u.id,
      tokenHash: hashRefreshToken(tok),
      generation: 0,
      expiresAt: new Date(Date.now() + 86400000),
      usedAt: null,
      replacedById: null,
      graceRedemptions: 0,
      createdAt: new Date(),
      ...over,
    };
    const w = world({ users: [u], sessions: [s], refresh: [row] });
    return { ...w, u, s, tok, row };
  }
  it('valid refresh rotates; new token differs; old marked used', async () => {
    const { svc, tok, row } = refreshWorld();
    const r = (await svc.refresh(
      tok,
      { ip: '10.1.0.1', client: 'web' },
      'cookie',
    )) as { refreshToken: string };
    expect(r.refreshToken).toBeTruthy();
    expect(r.refreshToken).not.toBe(tok);
    expect(row.usedAt).toBeTruthy();
  });
  it('reuse after leeway central-revokes every session', async () => {
    const { svc, u, s, tok, sessions } = refreshWorld({
      usedAt: new Date(Date.now() - 3600000),
    });
    const other = makeSession(u.id);
    sessions.rows.push(other);
    expect(
      (
        await errOf(
          svc.refresh(tok, { ip: '10.1.0.2', client: 'web' }, 'cookie'),
        )
      ).status,
    ).toBe(401);
    expect(s.revokedAt).toBeTruthy();
    expect(other.revokedAt).toBeTruthy();
    expect(u.tokenVersion).toBe(1);
  });
  it('revoked session refresh fails; burned token fails; wrong channel fails without burning', async () => {
    const a = refreshWorld({}, { revokedAt: new Date() });
    expect(
      (
        await errOf(
          a.svc.refresh(a.tok, { ip: '10.1.0.3', client: 'web' }, 'cookie'),
        )
      ).status,
    ).toBe(401);
    const now = new Date();
    const b = refreshWorld({ usedAt: now, expiresAt: now });
    expect(
      (
        await errOf(
          b.svc.refresh(b.tok, { ip: '10.1.0.4', client: 'web' }, 'cookie'),
        )
      ).status,
    ).toBe(401);
    const c = refreshWorld();
    expect(
      (
        await errOf(
          c.svc.refresh(c.tok, { ip: '10.1.0.5', client: 'mobile' }, 'body'),
        )
      ).status,
    ).toBe(401);
    expect(c.row.usedAt).toBeNull();
    const ok = (await c.svc.refresh(
      c.tok,
      { ip: '10.1.0.5', client: 'web' },
      'cookie',
    )) as { refreshToken: string };
    expect(ok.refreshToken).toBeTruthy();
  });
  it('logout device revokes only it; logout-all stale step-up blocked, fresh works', async () => {
    const u = makeUser();
    const s1 = makeSession(u.id);
    const s2 = makeSession(u.id);
    const w = world({ users: [u], sessions: [s1, s2] });
    await w.svc.logout(u.id, s1.id, false);
    expect(s1.revokedAt).toBeTruthy();
    expect(s2.revokedAt).toBeNull();
    s2.authTimeAt = new Date(Date.now() - 3600000);
    expect((await errOf(w.svc.logout(u.id, s2.id, true))).status).toBe(403);
    expect(s2.revokedAt).toBeNull();
    s2.authTimeAt = new Date();
    await w.svc.logout(u.id, s2.id, true);
    expect(s2.revokedAt).toBeTruthy();
  });
  it('listSessions hides revoked + other users sessions', async () => {
    const u = makeUser();
    const other = makeUser();
    const s1 = makeSession(u.id);
    const s2 = makeSession(u.id, { revokedAt: new Date() });
    const s3 = makeSession(other.id);
    const w = world({ users: [u, other], sessions: [s1, s2, s3] });
    const r = await w.svc.listSessions(u.id, s1.id);
    expect(r.sessions.map((x) => x.id)).toEqual([s1.id]);
  });
});

describe('step-up', () => {
  it('assertStepUp: fresh passes; stale/revoked/foreign/no-sid/risky fail 403', async () => {
    const u = makeUser();
    const other = makeUser();
    const fresh = makeSession(u.id);
    const stale = makeSession(u.id, {
      authTimeAt: new Date(Date.now() - 16 * 60000),
    });
    const revoked = makeSession(u.id, { revokedAt: new Date() });
    const risky = makeSession(u.id, { stepUpRequired: true });
    const w = world({
      users: [u, other],
      sessions: [fresh, stale, revoked, risky],
    });
    await expect(w.svc.assertStepUp(u.id, fresh.id)).resolves.toBeUndefined();
    for (const sid of [stale.id, revoked.id, risky.id, null, undefined, uuid()])
      expect((await errOf(w.svc.assertStepUp(u.id, sid as never))).status).toBe(
        403,
      );
    expect((await errOf(w.svc.assertStepUp(other.id, fresh.id))).status).toBe(
      403,
    );
  });
  it('stepUp success re-arms; wrong pw limited; revoked session cannot step up', async () => {
    const u = makeUser();
    const stale = makeSession(u.id, {
      authTimeAt: new Date(Date.now() - 3600000),
      stepUpRequired: true,
    });
    const w = world({ users: [u], sessions: [stale] });
    const r = (await w.svc.stepUp(u.id, stale.id, PW)) as {
      steppedUp: boolean;
    };
    expect(r.steppedUp).toBe(true);
    await expect(w.svc.assertStepUp(u.id, stale.id)).resolves.toBeUndefined();
    const u2 = makeUser();
    const s2 = makeSession(u2.id);
    const w2 = world({ users: [u2], sessions: [s2] });
    for (let i = 0; i < 5; i++)
      expect(
        (await errOf(w2.svc.stepUp(u2.id, s2.id, 'WrongPass2026!z'))).status,
      ).toBe(401);
    expect((await errOf(w2.svc.stepUp(u2.id, s2.id, PW))).status).toBe(429);
    const u3 = makeUser();
    const s3 = makeSession(u3.id, { revokedAt: new Date() });
    const w3 = world({ users: [u3], sessions: [s3] });
    expect((await errOf(w3.svc.stepUp(u3.id, s3.id, PW))).status).toBe(401);
    expect((await errOf(w3.svc.stepUp(u3.id, null, PW))).status).toBe(401);
  });
  it('revokeOwnSession: other device needs step-up first; current is logout; foreign 404', async () => {
    const u = makeUser();
    const other = makeUser();
    const cur = makeSession(u.id, {
      authTimeAt: new Date(Date.now() - 3600000),
    });
    const dev = makeSession(u.id);
    const foreign = makeSession(other.id);
    const w = world({ users: [u, other], sessions: [cur, dev, foreign] });
    // step-up gate fires even for malformed/foreign ids (before validation/lookup)
    expect(
      (await errOf(w.svc.revokeOwnSession(u.id, 'not-a-uuid', cur.id))).status,
    ).toBe(403);
    expect(
      (await errOf(w.svc.revokeOwnSession(u.id, dev.id, cur.id))).status,
    ).toBe(403);
    expect(dev.revokedAt).toBeNull();
    cur.authTimeAt = new Date();
    expect(
      (await errOf(w.svc.revokeOwnSession(u.id, foreign.id, cur.id))).status,
    ).toBe(404);
    expect(foreign.revokedAt).toBeNull();
    await w.svc.revokeOwnSession(u.id, dev.id, cur.id);
    expect(dev.revokedAt).toBeTruthy();
    await expect(
      w.svc.revokeOwnSession(u.id, dev.id, cur.id),
    ).resolves.toMatchObject({ revoked: true });
    cur.authTimeAt = new Date(Date.now() - 3600000);
    await w.svc.revokeOwnSession(u.id, cur.id, cur.id); // own current = logout, no step-up
    expect(cur.revokedAt).toBeTruthy();
  });
  it('controller revoke-all + impersonate: step-up before body/target validation', async () => {
    const u = makeUser();
    const stale = makeSession(u.id, {
      authTimeAt: new Date(Date.now() - 3600000),
    });
    const dev = makeSession(u.id);
    const w = world({ users: [u], sessions: [stale, dev] });
    const ctl = new AuthController(
      w.svc,
      {} as never,
      w.mailer as never,
      {} as never,
    );
    const me = { id: u.id, sid: stale.id, role: 'customer' } as never;
    expect(
      (
        await errOf(
          ctl.revokeAllSessions(me, { exceptCurrent: 'garbage' } as never),
        )
      ).status,
    ).toBe(403);
    expect(dev.revokedAt).toBeNull();
    expect(
      (await errOf(ctl.impersonate(me, { employeeId: 'not-a-uuid' }))).status,
    ).toBe(403);
    stale.authTimeAt = new Date();
    const r = (await ctl.revokeAllSessions(me, {
      exceptCurrent: true,
    })) as { revoked: boolean };
    expect(r.revoked).toBe(true);
    expect(dev.revokedAt).toBeTruthy();
    expect(stale.revokedAt).toBeNull();
  });
});
