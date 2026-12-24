// Security review 2026-12-21 — medium/low batch (fixE). Negative
// tests first: each assertion encodes the attack that must FAIL.
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { validate } from 'class-validator';
import { AuthService, LoginDto, RegisterEmailDto } from './auth/auth.module';
import { assertPasswordStrength } from './input-limits';
import { isSafeImageDataUrl, UploadsService } from './uploads/uploads.module';
import { sniffCvType, validateCvDataUrl } from './jobs/jobs.module';
import { zipStore } from './catalog/product-excel';
import { OpsService } from './ops/ops.module';
import { CommerceService } from './commerce/commerce.module';
import type { AuthedUser } from './common';

jest.setTimeout(30000);

const NAME = 'عميل اختبار تفعيل عام';
const PHONE = '01012345670';
// Real minimal images (uploads-extra P2-2: header-only/truncated
// bytes are now refused by the dimension + container checks).
const JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00,
  0x01, 0x00, 0x01, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
]).toString('base64');
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC';

describe('password strength (set only)', () => {
  it('rejects short, common, repeated and sequential passwords', () => {
    for (const pw of [
      'abc123',
      'password',
      'Password123!',
      '12345678',
      '87654321',
      'aaaaaaaa',
      'qwerty123',
    ]) {
      expect(() => assertPasswordStrength(pw)).toThrow();
    }
  });
  it('accepts a normal strong password', () => {
    expect(() => assertPasswordStrength('Diarb-2026!x')).not.toThrow();
  });
  it('login DTO caps password length (bcrypt CPU) but stays generous', async () => {
    const dto = Object.assign(new LoginDto(), {
      phone: PHONE,
      password: 'x'.repeat(300),
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'password')).toBe(true);
    const ok = Object.assign(new LoginDto(), {
      phone: PHONE,
      password: 'x'.repeat(100),
    });
    expect(await validate(ok)).toHaveLength(0);
  });
  it('register DTO enforces the new minimum', async () => {
    const dto = Object.assign(new RegisterEmailDto(), {
      fullName: NAME,
      email: 'a@example.test',
      password: 'abc123',
      phone: PHONE,
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'password')).toBe(true);
  });
});

describe('rx image data URL', () => {
  it('rejects SVG and type-mismatched bytes', () => {
    const svg = `data:image/svg+xml;base64,${Buffer.from(
      '<svg onload=alert(1)>',
    ).toString('base64')}`;
    expect(isSafeImageDataUrl(svg)).toBe(false);
    expect(isSafeImageDataUrl(`data:image/png;base64,${JPEG_B64}`)).toBe(false);
    expect(
      isSafeImageDataUrl(
        `data:image/jpeg;base64,${Buffer.from('<html>x').toString('base64')}`,
      ),
    ).toBe(false);
  });
  it('accepts real JPEG/PNG', () => {
    expect(isSafeImageDataUrl(`data:image/jpeg;base64,${JPEG_B64}`)).toBe(true);
    expect(isSafeImageDataUrl(`data:image/png;base64,${PNG_B64}`)).toBe(true);
  });
});

describe('CV magic bytes', () => {
  const url = (mime: string, buf: Buffer) =>
    `data:${mime};base64,${buf.toString('base64')}`;
  it('rejects HTML/SVG/executable disguised as PDF', () => {
    expect(() =>
      validateCvDataUrl(url('application/pdf', Buffer.from('<html>evil'))),
    ).toThrow();
    expect(() =>
      validateCvDataUrl(
        url('application/pdf', Buffer.from('<svg onload=alert(1)>')),
      ),
    ).toThrow();
    expect(sniffCvType(Buffer.from([0x4d, 0x5a, 0x90, 0x00]))).toBeNull();
  });
  it('rejects a plain ZIP (not a DOCX) and MIME mismatch', () => {
    const zip = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from('xl/workbook.xml'),
    ]);
    expect(sniffCvType(zip)).toBeNull();
    expect(() =>
      validateCvDataUrl(url('image/png', Buffer.from('%PDF-1.7 body'))),
    ).toThrow();
  });
  it('accepts PDF and DOCX, canonicalising the MIME', () => {
    expect(
      validateCvDataUrl(url('application/pdf', Buffer.from('%PDF-1.7 body'))),
    ).toContain('data:application/pdf;base64,');
    const docx = zipStore([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
    ]);
    expect(validateCvDataUrl(url('application/octet-stream', docx))).toContain(
      'wordprocessingml.document',
    );
  });
});

// ---------- auth fakes (same shape as auth-deep-audit.spec) ----------
type Row = Record<string, unknown>;
let seq = 0;
function memRepo(rows: Row[] = []) {
  const match = (r: Row, where: Row) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (v && typeof v === 'object' && '_type' in (v as Row)) {
        const op = v as { _type: string; _value?: unknown };
        if (op._type === 'isNull') return r[k] == null;
        if (op._type === 'not') return r[k] !== op._value;
        if (op._type === 'lessThan') return Number(r[k]) < Number(op._value);
        if (op._type === 'moreThan') return Number(r[k]) > Number(op._value);
      }
      return r[k] === v;
    });
  return {
    rows,
    findOne: jest.fn(
      ({
        where,
        order,
      }: { where?: Row; order?: { createdAt?: string } } = {}) => {
        let hits = rows.filter((r) => match(r, where ?? {}));
        if (order?.createdAt === 'DESC')
          hits = hits.sort(
            (a, b) =>
              new Date(b.createdAt as string).getTime() -
              new Date(a.createdAt as string).getTime(),
          );
        return Promise.resolve(hits[0] ?? null);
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
      if (i >= 0) rows[i] = x;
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
function makeAuth(users: Row[] = [], otps: Row[] = []) {
  const sent: Array<{ email: string; code: string }> = [];
  const usersRepo = memRepo(users);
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
    new JwtService({ secret: 'fixE-test-secret' }),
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
const baseUser = (extra: Row = {}): Row => ({
  id: 'u1',
  email: 'owner@example.test',
  phone: PHONE,
  fullName: NAME,
  role: 'customer',
  status: 'active',
  emailVerified: true,
  phoneVerified: false,
  tokenVersion: 0,
  passwordHash: bcrypt.hashSync('OwnerPass2026!', 4),
  ...extra,
});

describe('phone squatting: unverified number is not reserved', () => {
  it('email-verified squatter does not block registration; verifying opens a claim, never an instant detach (auth-extra P1-1)', async () => {
    const squatter = baseUser({ id: 'squatter', email: 'sq@example.test' });
    const { svc, usersRepo, sent } = makeAuth([squatter]);
    // Owner registers with the squatted number: allowed, and the
    // squatter keeps it until the owner proves his email.
    const r = await svc.registerEmail({
      fullName: NAME,
      email: 'victim@example.test',
      password: 'VictimPass2026!',
      phone: PHONE,
    });
    expect(r.sent).toBe(true);
    expect(squatter.phone).toBe(PHONE);
    const victim = usersRepo.rows.find(
      (u) => u.email === 'victim@example.test',
    );
    expect(victim?.phone ?? null).toBeNull();
    // Owner verifies his email (with his registration password):
    // auth-extra P1-1 — email proof is not phone proof, so the
    // email-verified holder is NOT detached instantly. A phone
    // claim with an objection period opens instead (this harness
    // has no phoneClaims repo, so no claim row persists here; the
    // full claim/object/finalise flow is covered in
    // auth/auth-extra-20261221.spec.ts).
    const res = await svc.verifyEmail(
      'victim@example.test',
      sent[sent.length - 1].code,
      'VictimPass2026!',
    );
    expect(res.phone ?? null).toBeNull();
    expect(squatter.phone).toBe(PHONE);
  });

  it('a bare claim never strips a soft holder who does not verify', async () => {
    const holder = baseUser({ id: 'holder' });
    const { svc } = makeAuth([holder]);
    await svc.registerEmail({
      fullName: NAME,
      email: 'claimer@example.test',
      password: 'ClaimerPass2026!',
      phone: PHONE,
    });
    expect(holder.phone).toBe(PHONE);
  });

  it('phone-VERIFIED holder still blocks registration', async () => {
    const holder = baseUser({ id: 'holder', phoneVerified: true });
    const { svc } = makeAuth([holder]);
    await expect(
      svc.registerEmail({
        fullName: NAME,
        email: 'victim@example.test',
        password: 'VictimPass2026!',
        phone: PHONE,
      }),
    ).rejects.toThrow('رقم الموبايل مسجّل بالفعل');
    expect(holder.phone).toBe(PHONE);
  });

  it('weak password is refused at registration (set point)', async () => {
    const { svc } = makeAuth();
    await expect(
      svc.registerEmail({
        fullName: NAME,
        email: 'weak@example.test',
        password: 'password123',
        phone: '01012345671',
      }),
    ).rejects.toThrow();
  });
});

describe('resend-phone-code enumeration', () => {
  it('unknown, verified and unactivated numbers get the identical body', async () => {
    const unactivated = baseUser({
      id: 'unact',
      emailVerified: false,
      phone: '01012345672',
    });
    const verified = baseUser({ id: 'ver', phone: '01012345673' });
    const { svc } = makeAuth([unactivated, verified]);
    const a = await svc.resendPhoneCode('01099999999');
    const b = await svc.resendPhoneCode('01012345673');
    const c = await svc.resendPhoneCode('01012345672');
    const shape = (x: object) => Object.keys(x).sort();
    expect(shape(a)).toEqual(shape(b));
    expect(shape(b)).toEqual(shape(c));
    expect(a.devOnly).toBe(false);
    expect(c.devOnly).toBe(false);
    expect((c as Row).code).toBeUndefined();
  });
  it('immediate repeat 429s identically for unknown and real numbers', async () => {
    const unactivated = baseUser({
      id: 'unact',
      emailVerified: false,
      phone: '01012345674',
    });
    const { svc } = makeAuth([unactivated]);
    await svc.resendPhoneCode('01012345674');
    await svc.resendPhoneCode('01099999998');
    await expect(svc.resendPhoneCode('01012345674')).rejects.toMatchObject({
      status: 429,
    });
    await expect(svc.resendPhoneCode('01099999998')).rejects.toMatchObject({
      status: 429,
    });
  });
});

describe('verify/reset account-status checks', () => {
  it('suspended account cannot verify-email into a token', async () => {
    const u = baseUser({
      id: 'susp',
      email: 'susp@example.test',
      emailVerified: false,
      status: 'suspended',
      phone: '01012345675',
    });
    const { svc, sent } = makeAuth([u]);
    // Seed a code directly (register would be refused for other reasons).
    await (
      svc as unknown as {
        issueEmailCode: (e: string, p: string, n: string) => Promise<unknown>;
      }
    ).issueEmailCode('susp@example.test', 'activation', NAME);
    await expect(
      svc.verifyEmail('susp@example.test', sent[sent.length - 1].code),
    ).rejects.toThrow();
    expect(u.emailVerified).toBe(false);
  });
  it('banned account cannot reset its password; hash unchanged', async () => {
    const u = baseUser({
      id: 'banned',
      email: 'banned@example.test',
      status: 'banned',
      phone: '01012345676',
    });
    const before = u.passwordHash;
    const { svc, sent } = makeAuth([u]);
    // forgot: no code is issued for a non-active account, uniform body.
    const r = await svc.forgotPassword('banned@example.test');
    expect(r.sent).toBe(true);
    expect(sent).toHaveLength(0);
    // Even with a code planted directly, reset refuses. (Clear the
    // inbox recency gate the forgot call just claimed — seeding a
    // code directly simulates one issued before the ban.)
    await (
      svc as unknown as {
        clearInboxRecencyGate: (e: string) => Promise<void>;
      }
    ).clearInboxRecencyGate('banned@example.test');
    await (
      svc as unknown as {
        issueEmailCode: (e: string, p: string, n: string) => Promise<unknown>;
      }
    ).issueEmailCode('banned@example.test', 'password_reset', NAME);
    await expect(
      svc.resetPassword(
        'banned@example.test',
        sent[sent.length - 1].code,
        'NewPass2026!x',
      ),
    ).rejects.toThrow();
    expect(u.passwordHash).toBe(before);
  });
});

// ---------- ops: badges self-dealing + getAd ----------
const VENDOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const user = (id: string, role = 'customer'): AuthedUser =>
  ({ id, role }) as unknown as AuthedUser;

function makeOps(opts: { adStatus?: string; teamRow?: Row | null } = {}) {
  const svc = Object.create(OpsService.prototype) as unknown as Row & {
    grantBadge: OpsService['grantBadge'];
    reviewDocument: OpsService['reviewDocument'];
    getAd: OpsService['getAd'];
  };
  svc.vendors = {
    findOne: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === VENDOR
          ? { id: VENDOR, ownerId: OWNER, status: 'approved' }
          : null,
      ),
    ),
  };
  svc.categories = {
    find: jest.fn(() =>
      Promise.resolve([{ id: 'cat-1', slug: 'restaurants', isActive: true }]),
    ),
  };
  svc.team = {
    findOne: jest.fn(() => Promise.resolve(opts.teamRow ?? null)),
  };
  svc.ds = {
    getRepository: () => ({
      findOne: ({ where }: { where: { id: string } }) =>
        Promise.resolve({ id: where.id, role: 'customer' }),
    }),
  };
  svc.docs = { findOne: jest.fn(() => Promise.resolve(null)) };
  svc.ads = {
    findOne: jest.fn(() =>
      Promise.resolve({
        id: VENDOR,
        vendorId: VENDOR,
        createdById: OWNER,
        status: opts.adStatus ?? 'pending',
        titleAr: 'إعلان سري',
        contactPhone: '01000000000',
        price: 0,
        kind: 'listing',
        startsAt: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
        endsAt: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      }),
    ),
  };
  svc.users = {
    findOne: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve({ id: where.id, role: 'customer' }),
    ),
  };
  return svc;
}

describe('badges.manage self-dealing', () => {
  it('activity owner holding badges.manage cannot grant his own badge', async () => {
    const svc = makeOps();
    await expect(
      svc.grantBadge(VENDOR, user(OWNER, 'vendor'), {
        status: 'verified',
      } as never),
    ).rejects.toThrow(/مفوَّضة|صلاحية/);
  });
  it('team member cannot review his own activity documents', async () => {
    const svc = makeOps({
      teamRow: { vendorId: VENDOR, userId: OTHER, status: 'active' },
    });
    await expect(
      svc.reviewDocument(
        VENDOR,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        user(OTHER),
        'approved',
      ),
    ).rejects.toThrow(/مفوَّضة|صلاحية/);
  });
});

describe('getAd unpublished', () => {
  it('pending ad is 404 for a stranger and for a guest', async () => {
    const svc = makeOps({ adStatus: 'pending' });
    await expect(svc.getAd(VENDOR, user(OTHER))).rejects.toThrow(
      'الإعلان غير موجود',
    );
    await expect(svc.getAd(VENDOR, undefined)).rejects.toThrow(
      'الإعلان غير موجود',
    );
  });
  it('creator still reads his pending ad; approved ad is public', async () => {
    const svc = makeOps({ adStatus: 'pending' });
    const mine = await svc.getAd(VENDOR, user(OWNER));
    expect((mine as Row).titleAr).toBe('إعلان سري');
    const pub = makeOps({ adStatus: 'approved' });
    const seen = await pub.getAd(VENDOR, user(OTHER));
    expect((seen as Row).titleAr).toBe('إعلان سري');
    expect((seen as Row).contactPhone).toBe('01000000000');
  });
});

// ---------- uploads kind restriction ----------
function fakeDs(dbUser: Row, owned: boolean, teamRows: Row[] = []) {
  const repo = (name: string) => ({
    findOne: jest.fn(() => {
      if (name === 'User') return Promise.resolve(dbUser);
      if (name === 'Vendor')
        return Promise.resolve(
          owned ? { id: VENDOR, ownerId: dbUser.id } : null,
        );
      return Promise.resolve(null);
    }),
    find: jest.fn(() =>
      Promise.resolve(name === 'VendorTeamMember' ? teamRows : []),
    ),
    count: jest.fn(() => Promise.resolve(0)),
  });
  return {
    getRepository: (e: { name: string }) => repo(e.name),
  } as never;
}

describe('upload kind bound to role/purpose', () => {
  const customer: Row = { id: OTHER, role: 'customer', status: 'active' };
  it('plain customer cannot upload product/document kinds', async () => {
    const svc = new UploadsService(undefined, fakeDs(customer, false));
    await expect(
      svc.assertKindAllowed(user(OTHER), 'product'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      svc.assertKindAllowed(user(OTHER), 'document'),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('customer may upload ad/receipt/vendor-onboarding kinds', async () => {
    const svc = new UploadsService(undefined, fakeDs(customer, false));
    await expect(
      svc.assertKindAllowed(user(OTHER), 'ad'),
    ).resolves.toBeUndefined();
    await expect(
      svc.assertKindAllowed(user(OTHER), 'receipt'),
    ).resolves.toBeUndefined();
    await expect(
      svc.assertKindAllowed(user(OTHER), 'vendor'),
    ).resolves.toBeUndefined();
  });
  it('activity owner (customer role column) may upload product/document', async () => {
    const svc = new UploadsService(undefined, fakeDs(customer, true));
    await expect(
      svc.assertKindAllowed(user(OTHER), 'product'),
    ).resolves.toBeUndefined();
    await expect(
      svc.assertKindAllowed(user(OTHER), 'document'),
    ).resolves.toBeUndefined();
  });
});

// ---------- clinic settlement narrowing ----------
describe('clinic scope: vendorRefundSettlement narrowing', () => {
  it('named-doctor secretary sees only in-scope booking refunds in totals', async () => {
    const svc = Object.create(CommerceService.prototype) as unknown as Row & {
      vendorRefundSettlement: CommerceService['vendorRefundSettlement'];
    };
    const inScope = {
      id: 'r-in',
      vendorId: VENDOR,
      userId: OTHER,
      bookingId: 'b-in',
      orderId: null,
      status: 'approved',
      amount: 100,
    };
    const otherDoctor = {
      id: 'r-out',
      vendorId: VENDOR,
      userId: OTHER,
      bookingId: 'b-out',
      orderId: null,
      status: 'approved',
      amount: 900,
    };
    const orderRefund = {
      id: 'r-ord',
      vendorId: VENDOR,
      userId: OTHER,
      bookingId: null,
      orderId: 'o-1',
      status: 'approved',
      amount: 500,
    };
    svc.vendors = {
      findOne: jest.fn(() =>
        Promise.resolve({ id: VENDOR, ownerId: OWNER, nameAr: 'عيادة' }),
      ),
      find: jest.fn(() =>
        Promise.resolve([{ id: VENDOR, ownerId: OWNER, nameAr: 'عيادة' }]),
      ),
    };
    svc.refunds = {
      find: jest.fn(() => Promise.resolve([inScope, otherDoctor, orderRefund])),
    };
    svc.ledger = {
      find: jest.fn(() =>
        Promise.resolve([
          { refundRequestId: 'r-in', userId: OTHER, amount: 100 },
          { refundRequestId: 'r-out', userId: OTHER, amount: 900 },
          { refundRequestId: 'r-ord', userId: OTHER, amount: 500 },
        ]),
      ),
    };
    svc.bookings = {
      find: jest.fn(() =>
        Promise.resolve([
          { id: 'b-in', resourceId: 'doctor-a' },
          { id: 'b-out', resourceId: 'doctor-b' },
        ]),
      ),
    };
    svc.users = { find: jest.fn(() => Promise.resolve([])) };
    svc.employeeMayReadVendor = jest.fn(() => Promise.resolve(true));
    svc.teamScopeNarrows = jest.fn(() =>
      Promise.resolve({ 'refunds.view': ['doctor-a'] }),
    );
    svc.presentRefund = jest.fn((r: Row) => Promise.resolve({ ...r }));
    svc.alarmNegativeLedger = jest.fn(() => Promise.resolve());
    const out = await svc.vendorRefundSettlement(VENDOR, user(OTHER));
    expect(out.totals.approvedTotal).toBe(100);
    expect(out.pendingRefundDeductions.count).toBe(1);
    expect(out.pendingRefundDeductions.total).toBe(100);
    expect(JSON.stringify(out)).not.toContain('r-out');
    expect(JSON.stringify(out)).not.toContain('r-ord');
  });
});
