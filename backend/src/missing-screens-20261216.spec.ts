// Missing screens 2026-12-16 — ADM-040 broadcast, ADM-042 session
// policy (display only), CUS-014 forgot/reset password, and the
// frontend wiring for VEN-031/032, ADM-008/043/045, CUS-018.
import * as fs from 'fs';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import { AdminService } from './admin/admin.module';
import { AuthService } from './auth/auth.module';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');
const PRIVACY = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'privacy.html'), 'utf-8');
const MAIN = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf-8');

function adminSvc(users: any, saved: any[], audits: any[], pushes: any[]) {
  const repo = {
    create: (x: any) => x,
    save: async (rows: any) => { saved.push(...[].concat(rows)); return rows; },
  };
  const svc: any = Object.create(AdminService.prototype);
  svc.users = users;
  svc.ds = { getRepository: () => repo };
  svc.audit = { create: (x: any) => x, save: async (x: any) => { audits.push(x); return x; } };
  svc.push = { sendToUser: async (id: string) => { pushes.push(id); } };
  return svc as AdminService;
}

describe('ADM-042 session policy (display only)', () => {
  const OLD = { ...process.env };
  afterEach(() => { process.env = { ...OLD }; });

  it('defaults to continuous login: idle + cap unset (0) for every role', () => {
    delete process.env.AUTH_IDLE_SESSION_DAYS_ADMIN;
    delete process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER;
    delete process.env.AUTH_ABSOLUTE_SESSION_DAYS_ADMIN;
    delete process.env.AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER;
    const p = adminSvc({}, [], [], []).sessionPolicy();
    expect(p.continuousLogin).toBe(true);
    expect(p.idleDaysAdmin).toBe(0);
    expect(p.idleDaysCustomer).toBe(0);
    expect(p.absoluteCapDaysAdmin).toBe(0);
    expect(p.absoluteCapDaysCustomer).toBe(0);
    expect(p.accessTokenTtlSeconds).toBe(600);
  });

  it('reports an explicitly configured env cap without enabling anything', () => {
    process.env.AUTH_ABSOLUTE_SESSION_DAYS_ADMIN = '30';
    const p = adminSvc({}, [], [], []).sessionPolicy();
    expect(p.absoluteCapDaysAdmin).toBe(30);
    expect(p.continuousLogin).toBe(false);
  });
});

describe('ADM-040 broadcast', () => {
  it('writes one bell row per active recipient in the audience + audit', async () => {
    const saved: any[] = []; const audits: any[] = []; const pushes: any[] = [];
    const users = {
      find: async (opts: any) => {
        expect(opts.where).toEqual([{ role: 'vendor', status: 'active' }]);
        return [{ id: 'u1' }, { id: 'u2' }];
      },
      count: async () => 2,
    };
    const svc = adminSvc(users, saved, audits, pushes);
    const r = await svc.broadcast(
      { titleAr: 'إعلان', bodyAr: 'نص الإعلان', audience: 'vendors' },
      { id: 'owner1' } as any);
    expect(r).toEqual({ sent: 2, audience: 'vendors' });
    expect(saved).toHaveLength(2);
    expect(saved[0].type).toBe('broadcast');
    expect(saved[0].titleAr).toContain('إعلان');
    expect(pushes).toEqual(['u1', 'u2']);
    expect(audits[0].action).toBe('admin.broadcast');
    expect(audits[0].details.recipients).toBe(2);
  });

  it('all = customers+vendors+couriers, never admin accounts', async () => {
    const users = {
      find: async (opts: any) => {
        expect(opts.where.map((w: any) => w.role)).toEqual(['customer', 'vendor', 'courier']);
        return [];
      },
      count: async (opts: any) => {
        expect(opts.where.map((w: any) => w.role)).toEqual(['customer', 'vendor', 'courier']);
        return 0;
      },
    };
    const svc = adminSvc(users, [], [], []);
    await svc.broadcast({ titleAr: 't', bodyAr: 'b', audience: 'all' }, { id: 'o' } as any);
    await expect(svc.broadcastAudienceCount('all')).resolves.toEqual({ audience: 'all', count: 0 });
    await expect(svc.broadcastAudienceCount('bogus')).rejects.toThrow();
  });

  it('rejects an empty title/body', async () => {
    const svc = adminSvc({ find: async () => [], count: async () => 0 }, [], [], []);
    await expect(svc.broadcast(
      { titleAr: ' ', bodyAr: 'b', audience: 'all' }, { id: 'o' } as any)).rejects.toThrow();
  });
});

describe('CUS-014 forgot/reset password', () => {
  function authSvc(user: any, otp: any) {
    const svc: any = Object.create(AuthService.prototype);
    svc.users = {
      findOne: async () => user,
      save: async (u: any) => u,
    };
    svc.otps = {
      findOne: async () => otp,
      update: async () => ({ affected: 1 }),
    };
    svc.issueEmailCode = jest.fn(async () => ({ sent: true }));
    svc.assertInboxFloodCap = jest.fn(async () => undefined);
    svc.reserveOtpAttempt = jest.fn(async () => undefined);
    svc.clearInboxRecencyGate = jest.fn(async () => undefined);
    svc.centralRevoke = jest.fn(async () => undefined);
    return svc;
  }

  it('forgot: generic response + code issued only for a real account', async () => {
    const real = authSvc({ email: 'a@b.com', fullName: 'أ ب ج د', status: 'active' }, null);
    await expect(real.forgotPassword('A@b.com')).resolves.toEqual(
      { email: 'a@b.com', purpose: 'password_reset', sent: true });
    expect(real.issueEmailCode).toHaveBeenCalledWith('a@b.com', 'password_reset', 'أ ب ج د');

    const ghost = authSvc(null, null);
    await expect(ghost.forgotPassword('ghost@b.com')).resolves.toEqual(
      { email: 'ghost@b.com', purpose: 'password_reset', sent: true });
    expect(ghost.issueEmailCode).not.toHaveBeenCalled();
  });

  it('reset: correct code sets the new password and revokes every session', async () => {
    const user: any = {
      id: 'u1', email: 'a@b.com', passwordHash: 'old', mustChangePassword: true,
      emailVerified: false, activationMethod: null,
    };
    const otp = {
      id: 'o1', usedAt: null, expiresAt: new Date(Date.now() + 60000),
      codeHash: await bcrypt.hash('123456', 4),
    };
    const svc = authSvc(user, otp);
    await expect(svc.resetPassword('a@b.com', '123456', 'newpass1'))
      .resolves.toEqual({ reset: true });
    expect(await bcrypt.compare('newpass1', user.passwordHash)).toBe(true);
    expect(user.mustChangePassword).toBe(false);
    expect(user.emailVerified).toBe(true);
    expect(svc.centralRevoke).toHaveBeenCalledWith('u1', 'password-reset');
  });

  it('reset: wrong/expired code is refused and nothing changes', async () => {
    const user: any = { id: 'u1', email: 'a@b.com', passwordHash: 'old' };
    const otp = {
      id: 'o1', usedAt: null, expiresAt: new Date(Date.now() + 60000),
      codeHash: await bcrypt.hash('123456', 4),
    };
    const svc = authSvc(user, otp);
    await expect(svc.resetPassword('a@b.com', '000000', 'newpass1')).rejects.toThrow();
    expect(user.passwordHash).toBe('old');
    expect(svc.centralRevoke).not.toHaveBeenCalled();

    const expired = authSvc(user, { ...otp, expiresAt: new Date(Date.now() - 1000) });
    await expect(expired.resetPassword('a@b.com', '123456', 'newpass1')).rejects.toThrow();
  });
});

describe('frontend wiring (missing screens)', () => {
  it('vendor customers/offers tabs are wired, owner-only for staff', () => {
    expect(HTML).toContain("vendorTab==='customers'");
    expect(HTML).toContain("vendorTab==='offers'");
    expect(HTML).toContain('function vendorCustomersTab(');
    expect(HTML).toContain('function vendorOffersTab(');
    expect(HTML).toContain("'/reviews?vendorId='");
    expect(HTML).toContain("apiGet('/coupons')");
    expect(HTML).toContain("'customers','offers'");
  });

  it('admin broadcast/session-policy/owner-profile tabs are wired', () => {
    expect(HTML).toContain("adminTab==='broadcast'");
    expect(HTML).toContain("adminTab==='sessionpolicy'");
    expect(HTML).toContain("adminTab==='ownerprofile'");
    expect(HTML).toContain("'/admin/broadcast'");
    expect(HTML).toContain("'/admin/session-policy'");
    expect(HTML).toContain('function adminOwnerProfile(');
  });

  it('backup status view shows the OFF state instead of hiding the tab', () => {
    expect(HTML).toContain('ADM-043 backup status view');
    expect(HTML).not.toContain('wBackupCanView() && window.__backupEnabled === true');
  });

  it('fee-change preview + forgot password + terms are present', () => {
    expect(HTML).toContain('function msFeePreview(');
    expect(HTML).toContain('w4-fee-preview-');
    expect(HTML).toContain('function openForgotPassword(');
    expect(HTML).toContain("'/auth/forgot-password'");
    expect(HTML).toContain("'/auth/reset-password'");
    expect(HTML).toContain("openPolicyPage(\\'terms\\')");
    expect(PRIVACY).toContain('id="terms"');
    expect(PRIVACY).toContain('Terms of use');
    expect(PRIVACY).toContain('id="content-en"');
  });

  it('new inline handlers cross the IIFE bridge (buttons not dead)', () => {
    for (const name of [
      'openForgotPassword', 'msForgotSend', 'msForgotReset',
      'MS_VENDOR_REVIEWS', 'MS_VENDOR_COUPONS', 'MS_SESSION_POLICY',
      'MS_BROADCAST', 'msBroadcastAudienceChanged', 'msBroadcastPreview',
      'msBroadcastAsk', 'msBroadcastSend', 'msFeePreview',
    ]) {
      expect(HTML).toContain(`__bridge('${name}'`);
    }
  });

  it('forgot/reset endpoints sit inside the auth flood caps', () => {
    const sensitive = MAIN.slice(MAIN.indexOf('AUTH_SENSITIVE'), MAIN.indexOf('CODE_SENDING'));
    const codeSending = MAIN.slice(MAIN.indexOf('CODE_SENDING'), MAIN.indexOf('authHits'));
    expect(sensitive).toContain("'/forgot-password'");
    expect(sensitive).toContain("'/reset-password'");
    expect(codeSending).toContain("'/forgot-password'");
  });
});
