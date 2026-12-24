// Missing screens 2026-12-16 — ADM-040 broadcast, ADM-042 session
// policy (display only), CUS-014 forgot/reset password, and the
// frontend wiring for VEN-031/032, ADM-008/043/045, CUS-018.
import * as fs from 'fs';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import { AdminService } from './admin/admin.module';
import { AuthService } from './auth/auth.module';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const PRIVACY = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'privacy.html'),
  'utf-8',
);
const MAIN = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf-8');

type Row = Record<string, unknown> & {
  type?: string;
  titleAr?: string;
  action?: string;
  details?: { recipients: number };
};
function adminSvc(
  users: unknown,
  saved: Row[],
  audits: Row[],
  pushes: string[],
): AdminService {
  const repo = {
    create: (x: Row) => x,
    save: (rows: Row | Row[]) => {
      saved.push(...([] as Row[]).concat(rows));
      return Promise.resolve(rows);
    },
  };
  type AdminInternals = {
    users: unknown;
    ds: {
      getRepository: () => typeof repo;
      // V12 (2026-12-23): broadcast fails closed without ds.query,
      // so the fake must model the production DataSource surface:
      // no prior broadcast rows, rate-limit counters at zero.
      query: (sql: string) => Promise<unknown[]>;
    };
    audit: {
      create: (x: Row) => Row;
      save: (x: Row) => Promise<Row>;
    };
    push: { sendToUser: (id: string) => Promise<void> };
  };
  const svc = Object.create(AdminService.prototype) as AdminInternals;
  svc.users = users;
  svc.ds = {
    getRepository: () => repo,
    query: (sql: string) =>
      Promise.resolve(sql.includes('audit_log') ? [{ h: '0', d: '0' }] : []),
  };
  svc.audit = {
    create: (x: Row) => x,
    save: (x: Row) => {
      audits.push(x);
      return Promise.resolve(x);
    },
  };
  svc.push = {
    sendToUser: (id: string) => {
      pushes.push(id);
      return Promise.resolve();
    },
  };
  return svc as unknown as AdminService;
}

describe('ADM-042 session policy (display only)', () => {
  const OLD = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD };
  });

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
    const saved: Row[] = [];
    const audits: Row[] = [];
    const pushes: string[] = [];
    const users = {
      find: (opts: { where: unknown }) => {
        expect(opts.where).toEqual([{ role: 'vendor', status: 'active' }]);
        return Promise.resolve([{ id: 'u1' }, { id: 'u2' }]);
      },
      count: () => Promise.resolve(2),
    };
    const svc = adminSvc(users, saved, audits, pushes);
    const r = await svc.broadcast(
      { titleAr: 'إعلان', bodyAr: 'نص الإعلان', audience: 'vendors' },
      { id: 'owner1' } as never,
    );
    expect(r).toMatchObject({ sent: 2, audience: 'vendors' });
    expect(saved).toHaveLength(2);
    expect(saved[0].type).toBe('broadcast');
    expect(saved[0].titleAr).toContain('إعلان');
    expect(pushes).toEqual(['u1', 'u2']);
    expect(audits[0].action).toBe('admin.broadcast');
    expect(audits[0].details?.recipients).toBe(2);
  });

  it('all = customers+vendors+couriers, never admin accounts', async () => {
    const users = {
      find: (opts: { where: Array<{ role: string }> }) => {
        expect(opts.where.map((w) => w.role)).toEqual([
          'customer',
          'vendor',
          'courier',
        ]);
        return Promise.resolve([]);
      },
      count: (opts: { where: Array<{ role: string }> }) => {
        expect(opts.where.map((w) => w.role)).toEqual([
          'customer',
          'vendor',
          'courier',
        ]);
        return Promise.resolve(0);
      },
    };
    const svc = adminSvc(users, [], [], []);
    await svc.broadcast({ titleAr: 't', bodyAr: 'b', audience: 'all' }, {
      id: 'o',
    } as never);
    await expect(svc.broadcastAudienceCount('all')).resolves.toEqual({
      audience: 'all',
      count: 0,
    });
    await expect(svc.broadcastAudienceCount('bogus')).rejects.toThrow();
  });

  it('D24-01: prototype-key audiences -> 400, nothing queried/sent', async () => {
    for (const audience of ['__proto__', 'constructor', 'toString']) {
      const saved: Row[] = [];
      const pushes: string[] = [];
      let queried = false;
      const svc = adminSvc(
        {
          find: () => {
            queried = true;
            return Promise.resolve([{ id: 'u1' }]);
          },
          count: () => {
            queried = true;
            return Promise.resolve(1);
          },
        },
        saved,
        [],
        pushes,
      );
      await expect(
        svc.broadcast(
          { titleAr: 't', bodyAr: 'b', audience: audience as never },
          { id: 'o' } as never,
        ),
      ).rejects.toMatchObject({ status: 400 });
      await expect(svc.broadcastAudienceCount(audience)).rejects.toMatchObject(
        { status: 400 },
      );
      expect(queried).toBe(false);
      expect(saved).toEqual([]);
      expect(pushes).toEqual([]);
    }
  });

  it('rejects an empty title/body', async () => {
    const svc = adminSvc(
      { find: () => Promise.resolve([]), count: () => Promise.resolve(0) },
      [],
      [],
      [],
    );
    await expect(
      svc.broadcast({ titleAr: ' ', bodyAr: 'b', audience: 'all' }, {
        id: 'o',
      } as never),
    ).rejects.toThrow();
  });
});

describe('CUS-014 forgot/reset password', () => {
  type AuthUser = {
    id?: string;
    email: string;
    fullName?: string;
    status?: string;
    passwordHash?: string;
    mustChangePassword?: boolean;
    emailVerified?: boolean;
    activationMethod?: null;
  };
  type AuthOtp = {
    id: string;
    usedAt: null;
    expiresAt: Date;
    codeHash: string;
  };
  function authSvc(user: AuthUser | null, otp: AuthOtp | null) {
    type AuthInternals = {
      users: {
        findOne: () => Promise<AuthUser | null>;
        save: (u: AuthUser) => Promise<AuthUser>;
        update: (
          w: { id: string },
          patch: Partial<AuthUser>,
        ) => Promise<{ affected: number }>;
      };
      otps: {
        findOne: () => Promise<AuthOtp | null>;
        update: () => Promise<{ affected: number }>;
      };
      issueEmailCode: jest.Mock<Promise<{ sent: boolean }>, never[]>;
      assertInboxFloodCap: jest.Mock<Promise<undefined>, never[]>;
      reserveOtpAttempt: jest.Mock<Promise<undefined>, never[]>;
      clearInboxRecencyGate: jest.Mock<Promise<undefined>, never[]>;
      centralRevoke: jest.Mock<Promise<undefined>, never[]>;
      limiter: {
        reserve: jest.Mock<Promise<boolean>, never[]>;
        release: jest.Mock<Promise<undefined>, never[]>;
      };
      audit: {
        create: (x: Record<string, unknown>) => Record<string, unknown>;
        save: (x: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
    };
    const svc = Object.create(AuthService.prototype) as AuthInternals;
    svc.users = {
      findOne: () => Promise.resolve(user),
      save: (u: AuthUser) => Promise.resolve(u),
      update: (_w: { id: string }, patch: Partial<AuthUser>) => {
        if (user) Object.assign(user, patch);
        return Promise.resolve({ affected: user ? 1 : 0 });
      },
    };
    svc.otps = {
      findOne: () => Promise.resolve(otp),
      update: () => Promise.resolve({ affected: 1 }),
    };
    svc.issueEmailCode = jest.fn(() => Promise.resolve({ sent: true }));
    svc.assertInboxFloodCap = jest.fn(() => Promise.resolve(undefined));
    svc.reserveOtpAttempt = jest.fn(() => Promise.resolve(undefined));
    svc.clearInboxRecencyGate = jest.fn(() => Promise.resolve(undefined));
    svc.centralRevoke = jest.fn(() => Promise.resolve(undefined));
    // NF-03: forgotPassword now reserves the reset-day cap on the
    // shared limiter before the enumeration pad.
    svc.limiter = {
      reserve: jest.fn(() => Promise.resolve(true)),
      release: jest.fn(() => Promise.resolve(undefined)),
    };
    svc.audit = {
      create: (x) => x,
      save: (x) => Promise.resolve(x),
    };
    type AuthSvcView = {
      forgotPassword: (email: string) => Promise<unknown>;
      resetPassword: (
        email: string,
        code: string,
        newPassword: string,
      ) => Promise<unknown>;
      issueEmailCode: AuthInternals['issueEmailCode'];
      centralRevoke: AuthInternals['centralRevoke'];
    };
    return svc as unknown as AuthSvcView;
  }

  it('forgot: generic response + code issued only for a real account', async () => {
    const real = authSvc(
      { email: 'a@b.com', fullName: 'أ ب ج د', status: 'active' },
      null,
    );
    await expect(real.forgotPassword('A@b.com')).resolves.toEqual({
      email: 'a@b.com',
      purpose: 'password_reset',
      sent: true,
    });
    expect(real.issueEmailCode).toHaveBeenCalledWith(
      'a@b.com',
      'password_reset',
      'أ ب ج د',
      undefined,
      { skipInboxCap: true },
    );

    const ghost = authSvc(null, null);
    await expect(ghost.forgotPassword('ghost@b.com')).resolves.toEqual({
      email: 'ghost@b.com',
      purpose: 'password_reset',
      sent: true,
    });
    expect(ghost.issueEmailCode).not.toHaveBeenCalled();
  });

  it('reset: correct code sets the new password and revokes every session', async () => {
    const user: AuthUser = {
      id: 'u1',
      email: 'a@b.com',
      fullName: 'أ ب ج د',
      status: 'active',
      passwordHash: 'old',
      mustChangePassword: true,
      emailVerified: false,
      activationMethod: null,
    };
    const otp = {
      id: 'o1',
      usedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      codeHash: await bcrypt.hash('123456', 4),
    };
    const svc = authSvc(user, otp);
    await expect(
      svc.resetPassword('a@b.com', '123456', 'newpass1'),
    ).resolves.toEqual({ reset: true });
    expect(await bcrypt.compare('newpass1', user.passwordHash ?? '')).toBe(
      true,
    );
    expect(user.mustChangePassword).toBe(false);
    expect(user.emailVerified).toBe(true);
    expect(svc.centralRevoke).toHaveBeenCalledWith('u1', 'password-reset');
  });

  it('reset: wrong/expired code is refused and nothing changes', async () => {
    const user: AuthUser = { id: 'u1', email: 'a@b.com', passwordHash: 'old' };
    const otp = {
      id: 'o1',
      usedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      codeHash: await bcrypt.hash('123456', 4),
    };
    const svc = authSvc(user, otp);
    await expect(
      svc.resetPassword('a@b.com', '000000', 'newpass1'),
    ).rejects.toThrow();
    expect(user.passwordHash).toBe('old');
    expect(svc.centralRevoke).not.toHaveBeenCalled();

    const expired = authSvc(user, {
      ...otp,
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(
      expired.resetPassword('a@b.com', '123456', 'newpass1'),
    ).rejects.toThrow();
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
    expect(HTML).not.toContain(
      'wBackupCanView() && window.__backupEnabled === true',
    );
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
      'openForgotPassword',
      'msForgotSend',
      'msForgotReset',
      'MS_VENDOR_REVIEWS',
      'MS_VENDOR_COUPONS',
      'MS_SESSION_POLICY',
      'MS_BROADCAST',
      'msBroadcastAudienceChanged',
      'msBroadcastPreview',
      'msBroadcastAsk',
      'msBroadcastSend',
      'msFeePreview',
    ]) {
      expect(HTML).toContain(`__bridge('${name}'`);
    }
  });

  it('forgot/reset endpoints sit inside the auth flood caps', () => {
    const sensitive = MAIN.slice(
      MAIN.indexOf('AUTH_SENSITIVE'),
      MAIN.indexOf('CODE_SENDING'),
    );
    const codeSending = MAIN.slice(
      MAIN.indexOf('CODE_SENDING'),
      MAIN.indexOf('authHits'),
    );
    expect(sensitive).toContain("'/forgot-password'");
    expect(sensitive).toContain("'/reset-password'");
    expect(codeSending).toContain("'/forgot-password'");
  });
});
