// Phase4 security adversarial audit (candidate 872c6a3) — negative
// authorization matrix over HTTP ($API_BASE, fresh seeded DB, same
// pattern as rbac-escalation.e2e-spec.ts). Every non-owner role
// (guest/customer/vendor/employee/courier/delivery-company) must be
// refused on owner/admin surfaces; push SSRF/steal, private-photo
// signer forgery, disguised uploads, forged JWTs and mass-assignment
// must fail closed; the 10-device push cap must hold under
// concurrency (live race on 872c6a3 landed 11 rows — fixed with
// advisory xact locks in PushService.subscribe).
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiNested {
  [key: string]: unknown;
  all?: ApiNested | null;
  from?: string | null;
}
interface ApiRow {
  [key: string]: unknown;
  byVendor?: ApiRow[];
  courier?: ApiNested | null;
  id?: string;
  phone?: string | null;
  role?: string;
  scope?: string;
  slug?: string;
  status?: string;
  tempPassword?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['phone'],
  record: ['all', 'courier'],
  rows: ['byVendor'],
  string: [
    'code',
    'from',
    'id',
    'role',
    'scope',
    'slug',
    'status',
    'tempPassword',
    'token',
  ],
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function checkApiRecord(record: Record<string, unknown>, top: boolean): void {
  for (const [kind, names] of Object.entries(API_FIELD_KINDS)) {
    for (const name of names) {
      if (!top && (name === 'token' || name === 'code')) continue;
      const value = record[name];
      if (value === undefined || kind === 'unknown') continue;
      const bad = (want: string): TypeError =>
        new TypeError(`API field ${name}: expected ${want}`);
      switch (kind) {
        case 'string':
          // finance report range: from is null when no date filter
          // was given; nested from fields must still be strings.
          if (
            typeof value !== 'string' &&
            !(value === null && top && name === 'from')
          )
            throw bad('string');
          break;
        case 'nullableString':
          if (value !== null && typeof value !== 'string')
            throw bad('string | null');
          break;
        case 'number':
          if (typeof value !== 'number') throw bad('number');
          break;
        case 'numeric':
          if (typeof value !== 'number' && typeof value !== 'string')
            throw bad('number | string');
          break;
        case 'nullableNumeric':
          if (
            value !== null &&
            typeof value !== 'number' &&
            typeof value !== 'string'
          )
            throw bad('number | string | null');
          break;
        case 'nullableNumber':
          if (value !== null && typeof value !== 'number')
            throw bad('number | null');
          break;
        case 'boolean':
          if (typeof value !== 'boolean') throw bad('boolean');
          break;
        case 'message':
          if (
            typeof value !== 'string' &&
            !(Array.isArray(value) && value.every((v) => typeof v === 'string'))
          )
            throw bad('string | string[]');
          break;
        case 'strings':
          if (
            !Array.isArray(value) ||
            !value.every((v) => typeof v === 'string')
          )
            throw bad('string[]');
          break;
        case 'rows':
          if (!Array.isArray(value)) throw bad('array');
          for (const row of value) {
            if (!isRecord(row)) throw bad('array of objects');
            checkApiRecord(row, false);
          }
          break;
        case 'record':
          if (value !== null) {
            if (!isRecord(value)) throw bad('object | null');
            checkApiRecord(value, false);
          }
          break;
        case 'sections':
          if (!isRecord(value)) throw bad('object');
          for (const v of Object.values(value))
            if (typeof v !== 'number') throw bad('Record<string, number>');
          break;
      }
    }
  }
}
function parseApiBody(value: unknown): ApiBody {
  if (Array.isArray(value)) {
    for (const row of value) {
      if (!isRecord(row)) throw new TypeError('API list row: expected object');
      checkApiRecord(row, false);
    }
    return value as ApiBody;
  }
  if (isRecord(value)) {
    checkApiRecord(value, true);
    return value as ApiBody;
  }
  return parseApiBody({});
}
function rowsOf(value: unknown): ApiRow[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
}
let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
const PW = 'SecPhase4Pass2026!';

async function login(phone: string, password?: string) {
  const r = await req('POST', '/auth/login', undefined, { phone, password });
  expect([200, 201]).toContain(r.status);
  return r.body.token as string;
}
const ownerToken = () => login('01000000000', process.env.OWNER_PASSWORD);
const seedToken = (phone: string) =>
  login(phone, process.env.SEED_DEFAULT_PASSWORD);
async function freshCustomer(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: PW,
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id as string, phone, token: v.body.token as string };
}

describe('sec-phase4: negative authorization every role', () => {
  const roles: Record<string, string | undefined> = {};
  let companyVendorId = '';

  beforeAll(async () => {
    const owner = await ownerToken();
    roles.owner = owner;
    roles.guest = undefined;
    roles.customer = (await freshCustomer('عميل فحص أمني مرحلة رابعة')).token;
    roles.vendor = await seedToken('01000000001');
    roles.courier = await seedToken('01000000004');
    // Employee with no granted permissions.
    const phone = freshPhone();
    const created = await req('POST', '/admin/employees/with-user', owner, {
      phone,
      fullName: 'موظف فحص أمني مرحلة',
      jobTitle: 'موظف',
    });
    expect(created.status).toBe(201);
    const temp = created.body.tempPassword as string;
    const t1 = await login(phone, temp);
    expect([200, 201]).toContain(
      (
        await req('POST', '/auth/change-password', t1, {
          currentPassword: temp,
          newPassword: PW,
        })
      ).status,
    );
    roles.employee = await login(phone, PW);
    // Delivery-company owner (transport vendor, owner-approved).
    const comp = await freshCustomer('صاحب شركة فحص أمني مرحلة');
    const cats = await req('GET', '/categories', owner);
    const transport = rowsOf(cats.body).find((c) => c.slug === 'transport')?.id;
    const join = await req('POST', '/vendors', comp.token, {
      nameAr: `شركة توصيل فحص أمني ${Date.now()}`,
      categoryId: transport,
      phone: comp.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(join.status);
    companyVendorId = join.body.id ?? '';
    const ap = await req('POST', `/vendors/${companyVendorId}/approve`, owner, {
      categoryId: transport,
      revenueModel: 'subscription',
      amountMonthly: 300,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    roles['delivery-company'] = comp.token;
  });

  it('owner/admin surfaces refuse every non-owner role', async () => {
    const surfaces: Array<[string, string]> = [
      ['GET', '/admin/users'],
      ['GET', '/admin/roles'],
      ['GET', '/admin/audit-log'],
      ['GET', '/admin/backups'],
      ['POST', '/admin/backups'],
      ['POST', '/admin/reset'],
      ['GET', '/admin/hosting/status'],
      ['GET', '/admin/whatsapp/status'],
      ['GET', '/admin/delivery-companies'],
      ['GET', '/subscriptions/owner-wallet'],
      ['GET', '/tickets/kpis'],
      ['GET', '/finance/costs'],
      ['GET', '/finance/export/costs.csv'],
    ];
    for (const [method, path] of surfaces) {
      for (const [role, token] of Object.entries(roles)) {
        if (role === 'owner') continue;
        const r = await req(
          method,
          path,
          token,
          method === 'POST' ? {} : undefined,
        );
        expect([401, 403]).toContain(r.status);
      }
    }
  });

  it('other vendor/company panels refuse customer, courier, employee', async () => {
    for (const role of ['customer', 'courier', 'employee']) {
      expect([400, 401, 403]).toContain(
        (
          await req(
            'GET',
            `/vendors/${companyVendorId}/delivery-company`,
            roles[role],
          )
        ).status,
      );
      expect([400, 401, 403, 404]).toContain(
        (await req('GET', `/vendors/${companyVendorId}/team`, roles[role]))
          .status,
      );
    }
  });

  it('finance report/ledger scope cannot be widened by query params', async () => {
    for (const role of ['customer', 'employee']) {
      const r = await req(
        'GET',
        '/finance/report?scope=all&person=all',
        roles[role],
      );
      expect(r.status).toBe(200);
      expect(r.body.scope).toBe('customer');
      expect(r.body.byVendor).toEqual([]);
    }
  });

  it('push: SSRF endpoints rejected, steal refused, cap holds under concurrency', async () => {
    // Real on-curve P-256 point (generator) + 16-byte auth: since run5
    // (41e588c9) subscribe() 400s off-curve keys before the SSRF/steal/
    // cap behaviour under test here.
    const keys = {
      p256dh:
        'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    };
    for (const endpoint of [
      'https://169.254.169.254/latest',
      'https://localhost/x',
      'http://fcm.googleapis.com/x',
      'https://fcm.googleapis.com.evil.com/x',
      'https://user:pass@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
    ]) {
      expect(
        (
          await req('POST', '/push/subscriptions', roles.customer, {
            endpoint,
            keys,
          })
        ).status,
      ).toBe(400);
    }
    const ep = `https://fcm.googleapis.com/fcm/send/sec4-${Date.now()}`;
    expect([200, 201]).toContain(
      (
        await req('POST', '/push/subscriptions', roles.customer, {
          endpoint: ep,
          keys,
        })
      ).status,
    );
    const thief = await freshCustomer('سارق اشتراك فحص أمني');
    expect(
      (
        await req('POST', '/push/subscriptions', thief.token, {
          endpoint: ep,
          keys: {
            // Valid-but-different point (2G) + auth: must hit D-5 403,
            // not the 400 key gate.
            p256dh:
              'BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E',
            auth: 'BwcHBwcHBwcHBwcHBwcHBw',
          },
        })
      ).status,
    ).toBe(403);
    // Cap race: 20 concurrent distinct endpoints, at most 10 land.
    const racer = await freshCustomer('متسابق اشتراكات فحص أمني');
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        req('POST', '/push/subscriptions', racer.token, {
          endpoint: `https://fcm.googleapis.com/fcm/send/sec4cap-${Date.now()}-${i}`,
          keys,
        }),
      ),
    );
    const mine = await req('GET', '/push/subscriptions', racer.token);
    expect(mine.status).toBe(200);
    expect(mine.body.length).toBeLessThanOrEqual(10);
  });

  it('private-photo signer, forged JWT and mass-assignment fail closed', async () => {
    const forged =
      `/uploads/private/receipt/${'0'.repeat(8)}-0000-4000-8000-000000000000/x.jpg` +
      `?b=photos-private&exp=9999999999999&sig=${'0'.repeat(64)}`;
    expect([403, 404]).toContain((await req('GET', forged)).status);
    expect((await req('GET', '/admin/users', 'aaa.bbb.ccc')).status).toBe(401);
    const phone = freshPhone();
    const r = await req('POST', '/auth/register', undefined, {
      phone,
      password: PW,
      fullName: 'فحص تعيين جماعي أمني',
      role: 'admin',
      isAdmin: true,
    });
    expect(r.status).toBe(201);
    expect(r.body.role).not.toBe('admin');
    await req('PATCH', '/auth/me', roles.customer, { role: 'admin' });
    const me = await req('GET', '/auth/me', roles.customer);
    expect(me.body.role).not.toBe('admin');
    expect([401, 403]).toContain(
      (await req('GET', '/admin/users', roles.customer)).status,
    );
  });
});
