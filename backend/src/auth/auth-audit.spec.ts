// Authentication audit gaps (2026-12-20): logout, own-session
// revoke, refresh-token reuse and password change must each land in
// the hash-chained audit log exactly once per real transition, with
// no secrets. Password change is fail-closed on audit availability;
// protective revocations always kill access even if audit is down.
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.module';
import { AuditUnavailableError } from '../audit-sensitive';

const PW = 'Pass2026!x';
const NEW_PW = 'NewPass2026!y';
let seq = 0;
function isNullOp(v: unknown): boolean {
  return (
    !!v && typeof v === 'object' && (v as { type?: string }).type === 'isNull'
  );
}
class FakeRepo {
  rows: Record<string, unknown>[] = [];
  failSave = false;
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
    if (this.failSave) return Promise.reject(new Error('audit store down'));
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
  const users = new FakeRepo([user]);
  const sessions = empty();
  const refreshTokens = empty();
  const audit = empty();
  const notifications = empty();
  const otps = empty();
  const svc = new AuthService(
    users as never,
    otps as never,
    empty() as never,
    empty() as never,
    empty() as never,
    audit as never,
    { findOne: () => Promise.resolve(null) } as never,
    new JwtService({ secret: 'auth-audit-test-secret' }),
    { sendMail: jest.fn() } as never,
    empty() as never,
    sessions as never,
    refreshTokens as never,
    notifications as never,
  );
  const web = {
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
    client: 'web',
  };
  const login = async () => {
    const r = (await svc.loginEmail(
      { email: 'a@example.test', password: PW },
      web,
    )) as unknown as { refreshToken: string; sessionId: string };
    audit.rows = []; // login row is pre-existing behaviour, not under test
    return r;
  };
  const auditActions = () => audit.rows.map((r) => r.action);
  const noSecrets = () => {
    const blob = JSON.stringify(audit.rows);
    expect(blob).not.toContain(PW);
    expect(blob).not.toContain(NEW_PW);
    expect(blob).not.toContain('passwordHash');
    expect(blob).not.toContain('tokenHash');
    expect(blob).not.toContain('nonce');
  };
  return {
    user,
    users,
    sessions,
    refreshTokens,
    audit,
    notifications,
    otps,
    svc,
    web,
    login,
    auditActions,
    noSecrets,
  };
}

describe('authentication audit gaps', () => {
  it('logout (device) audits once; repeat does not duplicate', async () => {
    const w = await makeWorld();
    const s = await w.login();
    await w.svc.logout(w.user.id as string, s.sessionId, false);
    await w.svc.logout(w.user.id as string, s.sessionId, false);
    expect(w.auditActions()).toEqual(['user.logout']);
    expect(w.audit.rows[0].details).toMatchObject({
      outcome: 'succeeded',
      scope: 'device',
      sessionId: s.sessionId,
    });
    expect(w.audit.rows[0].actorId).toBe(w.user.id);
    w.noSecrets();
  });

  it('logout-all audits once with revoked count; repeat does not duplicate', async () => {
    const w = await makeWorld();
    const a = await w.login();
    await w.login();
    // logout-all is step-up gated when a sid is presented; the
    // no-sid internal path is the same central revoke.
    await w.svc.logout(w.user.id as string, null, true);
    await w.svc.logout(w.user.id as string, null, true);
    expect(w.auditActions()).toEqual(['user.logout']);
    expect(w.audit.rows[0].details).toMatchObject({
      scope: 'all',
      revokedSessions: 2,
    });
    expect(w.sessions.rows.every((r) => r.revokedAt != null)).toBe(true);
    void a;
    w.noSecrets();
  });

  it('logout still kills the session when the audit store is down', async () => {
    const w = await makeWorld();
    const s = await w.login();
    w.audit.failSave = true;
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await w.svc.logout(w.user.id as string, s.sessionId, false);
    expect(r.loggedOut).toBe(true);
    expect(w.sessions.rows[0].revokedAt).not.toBeNull();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('offline logoutDevice audits once; replay does not duplicate', async () => {
    const w = await makeWorld();
    const s = await w.login();
    const r1 = await w.svc.logoutDevice(s.refreshToken, 'cookie', s.sessionId);
    const r2 = await w.svc.logoutDevice(s.refreshToken, 'cookie', s.sessionId);
    expect(r1.revoked).toBe(true);
    expect(r2.revoked).toBe(false);
    expect(w.auditActions()).toEqual(['user.logout']);
    expect(JSON.stringify(w.audit.rows)).not.toContain(s.refreshToken);
    w.noSecrets();
  });

  it('own-session revoke audits once; repeat and foreign session do not', async () => {
    const w = await makeWorld();
    const s = await w.login();
    // Adv5 step-up: own current session is the proof.
    await w.svc.revokeOwnSession(w.user.id as string, s.sessionId, s.sessionId);
    await w.svc.revokeOwnSession(w.user.id as string, s.sessionId, s.sessionId);
    await expect(
      w.svc.revokeOwnSession(
        '22222222-2222-4222-8222-222222222222',
        s.sessionId,
        s.sessionId,
      ),
    ).rejects.toThrow();
    expect(w.auditActions()).toEqual(['user.sessions_revoked']);
    expect(w.audit.rows[0].details).toMatchObject({
      scope: 'device',
      reason: 'user-revoke',
    });
    w.noSecrets();
  });

  it('own revoke-all/others audits once per transition; repeat does not duplicate', async () => {
    const w = await makeWorld();
    const a = await w.login();
    await w.login();
    await w.svc.revokeOwnSessions(w.user.id as string, true, a.sessionId);
    await w.svc.revokeOwnSessions(w.user.id as string, true, a.sessionId);
    expect(w.auditActions()).toEqual(['user.sessions_revoked']);
    expect(w.audit.rows[0].details).toMatchObject({
      scope: 'others',
      revokedSessions: 1,
    });
    await w.svc.revokeOwnSessions(w.user.id as string, false, a.sessionId);
    await w.svc.revokeOwnSessions(w.user.id as string, false, a.sessionId);
    expect(w.auditActions()).toEqual([
      'user.sessions_revoked',
      'user.sessions_revoked',
    ]);
    expect(w.audit.rows[1].details).toMatchObject({
      scope: 'all',
      revokedSessions: 1,
    });
    w.noSecrets();
  });

  it('refresh reuse audits once, central-revokes, repeat stays one row', async () => {
    const w = await makeWorld();
    const s = await w.login();
    await w.login(); // second device must die too
    const rotated = (await w.svc.refresh(
      s.refreshToken,
      w.web,
      'cookie',
    )) as unknown as { refreshToken: string };
    expect(rotated.refreshToken).not.toBe(s.refreshToken);
    // Age the burned generation past the concurrent-tab leeway.
    const burned = w.refreshTokens.rows.find((r) => r.usedAt != null);
    expect(burned).toBeTruthy();
    burned!.usedAt = new Date(Date.now() - 60_000);
    await expect(
      w.svc.refresh(s.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow();
    await expect(
      w.svc.refresh(s.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow();
    expect(w.auditActions()).toEqual(['user.refresh_reuse_detected']);
    expect(w.audit.rows[0].details).toMatchObject({
      scope: 'all',
      sessionId: s.sessionId,
      reason: 'refresh-reuse',
    });
    expect(w.sessions.rows.every((r) => r.revokedAt != null)).toBe(true);
    expect(JSON.stringify(w.audit.rows)).not.toContain(s.refreshToken);
    w.noSecrets();
  });

  it('concurrent refresh reuse presentations audit/notify exactly once', async () => {
    const w = await makeWorld();
    const s = await w.login();
    await w.svc.refresh(s.refreshToken, w.web, 'cookie');
    const burned = w.refreshTokens.rows.find((r) => r.usedAt != null);
    burned!.usedAt = new Date(Date.now() - 60_000);
    const results = await Promise.allSettled([
      w.svc.refresh(s.refreshToken, w.web, 'cookie'),
      w.svc.refresh(s.refreshToken, w.web, 'cookie'),
    ]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(w.auditActions()).toEqual(['user.refresh_reuse_detected']);
    expect(w.notifications.rows.length).toBe(1);
    w.noSecrets();
  });

  it('password change audits started+succeeded, revokes other sessions, no secrets', async () => {
    const w = await makeWorld();
    const s = await w.login();
    await w.login(); // other device
    const before = w.user.passwordHash;
    const r = await w.svc.changePassword(
      w.user.id as string,
      { currentPassword: PW, newPassword: NEW_PW },
      s.sessionId,
      w.web,
    );
    expect(r.changed).toBe(true);
    expect(w.user.passwordHash).not.toBe(before);
    expect(w.auditActions()).toEqual([
      'user.password_changed',
      'user.password_changed',
    ]);
    expect(
      w.audit.rows.map((x) => (x.details as Record<string, unknown>).outcome),
    ).toEqual(['started', 'succeeded']);
    const live = w.sessions.rows.filter((x) => x.revokedAt == null);
    expect(live.map((x) => x.id)).toEqual([s.sessionId]);
    w.noSecrets();
  });

  it('wrong current password audits rejected and changes nothing', async () => {
    const w = await makeWorld();
    const s = await w.login();
    const before = w.user.passwordHash;
    await expect(
      w.svc.changePassword(
        w.user.id as string,
        { currentPassword: 'WrongPass1!', newPassword: NEW_PW },
        s.sessionId,
        w.web,
      ),
    ).rejects.toThrow();
    expect(w.user.passwordHash).toBe(before);
    expect(w.auditActions()).toEqual(['user.password_changed']);
    expect(w.audit.rows[0].details).toMatchObject({ outcome: 'rejected' });
    expect(JSON.stringify(w.audit.rows)).not.toContain('WrongPass1!');
    w.noSecrets();
  });

  it('password reset audits started+succeeded and revokes all; audit-down is fail-closed', async () => {
    const w = await makeWorld();
    await w.login();
    const code = '123456';
    w.otps.rows.push({
      id: 'otp-1',
      email: 'a@example.test',
      purpose: 'password_reset',
      codeHash: await bcrypt.hash(code, 4),
      usedAt: null,
      expiresAt: new Date(Date.now() + 600000),
      attempts: 0,
      createdAt: new Date(),
    });
    const before = w.user.passwordHash;
    await w.svc.resetPassword('a@example.test', code, NEW_PW);
    expect(w.user.passwordHash).not.toBe(before);
    expect(w.auditActions()).toEqual([
      'user.password_reset',
      'user.password_reset',
    ]);
    expect(w.sessions.rows.every((x) => x.revokedAt != null)).toBe(true);
    expect(JSON.stringify(w.audit.rows)).not.toContain(code);
    w.noSecrets();
    const w2 = await makeWorld();
    await w2.login();
    w2.otps.rows.push({
      id: 'otp-2',
      email: 'a@example.test',
      purpose: 'password_reset',
      codeHash: await bcrypt.hash(code, 4),
      usedAt: null,
      expiresAt: new Date(Date.now() + 600000),
      attempts: 0,
      createdAt: new Date(),
    });
    const before2 = w2.user.passwordHash;
    w2.audit.failSave = true;
    await expect(
      w2.svc.resetPassword('a@example.test', code, NEW_PW),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(w2.user.passwordHash).toBe(before2);
  });

  it('password change is fail-closed when audit is unavailable', async () => {
    const w = await makeWorld();
    const s = await w.login();
    const before = w.user.passwordHash;
    const tvBefore = w.user.tokenVersion;
    w.audit.failSave = true;
    await expect(
      w.svc.changePassword(
        w.user.id as string,
        { currentPassword: PW, newPassword: NEW_PW },
        s.sessionId,
        w.web,
      ),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(w.user.passwordHash).toBe(before);
    expect(w.user.tokenVersion).toBe(tvBefore);
    expect(w.sessions.rows.every((x) => x.revokedAt == null)).toBe(true);
  });
});
