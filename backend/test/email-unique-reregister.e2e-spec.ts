// Ahmed 2026-12-12: one email = one customer; NO self-delete button —
// a returning customer logs in with the same email and finds his data
// and activity records intact. Only owner permanent deletion frees the
// email (and phone) to register again as a brand-new account.
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  email?: string | null;
  id?: string;
  phone?: string | null;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['email', 'phone'],
  string: ['code', 'id', 'status', 'token'],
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
          if (typeof value !== 'string') throw bad('string');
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
  return {
    status: res.status,
    body: parseApiBody(await res.json().catch(() => ({}))),
  };
}
// Legacy destructive-confirm contract: DELETE /admin/users/:id
// requires {confirmText: 'احذف', previewHash} from the delete-preview
// GET with the same token (wrong phrase -> 400, stale hash -> 409).
async function deleteUserPreviewed(id: string, token?: string) {
  const pv = await req('GET', `/admin/users/${id}/delete-preview`, token);
  expect(pv.status).toBe(200);
  expect(pv.body.previewHash).toBeTruthy();
  return req('DELETE', `/admin/users/${id}`, token, {
    confirmText: 'احذف',
    previewHash: pv.body.previewHash,
  });
}
describe('email uniqueness + return restores data + owner delete frees email', () => {
  const stamp = Date.now();
  const email = `rereg-${stamp}@example.test`;
  const phone = `010${String(stamp).slice(-8)}`;
  const name = 'اختبار إعادة تسجيل عميل';
  const pw = 'TestPass2026!';
  let firstId = '';
  let token = '';

  it('registers and activates', async () => {
    const r = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email,
      password: pw,
      phone,
    });
    expect([200, 201]).toContain(r.status);
    firstId = r.body.id ?? '';
    expect(firstId).toBeTruthy();
    const c = await req(
      'GET',
      `/_test/last-code?email=${encodeURIComponent(email)}`.replace(
        '/_test',
        '/auth/_test',
      ),
    );
    expect(c.body.code).toBeTruthy();
    const v = await req('POST', '/auth/verify-email', undefined, {
      email,
      code: c.body.code,
    });
    expect([200, 201]).toContain(v.status);
    token = v.body.token ?? '';
    expect(token).toBeTruthy();
  });
  it('duplicate same email (any case) rejected; same phone opens a claim, never attaches', async () => {
    const dup = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email: email.toUpperCase(),
      password: pw,
      phone: `011${String(stamp).slice(-8)}`,
    });
    expect(dup.status).toBe(400);
    // I-cluster: the first account is email-verified but its phone
    // was never phone-verified, so it is a SOFT holder
    // (auth-extra P1-1 / adv5 P1-3): a new registration with that
    // phone is accepted WITHOUT the number — it rides the
    // activation code as pending and only opens a 7-day
    // PhoneClaim at verification; the holder keeps the number and
    // is notified. A PROVEN holder (phone-verified / vendor /
    // courier / team) still blocks with 400. The old pin expected
    // 400 for the soft case, contradicting the claim design.
    const dupPhone = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email: `other-${stamp}@example.test`,
      password: pw,
      phone,
    });
    expect([200, 201]).toContain(dupPhone.status);
    expect(dupPhone.body.id).toBeTruthy();
    expect(dupPhone.body.id).not.toBe(firstId);
    // The number did NOT move: the first account still owns it.
    const meFirst = await req('GET', '/auth/me', token);
    expect(meFirst.body.phone).toBe(phone);
  });
  it('no self-delete endpoint; returning login restores same account/data', async () => {
    expect(
      (
        await req('POST', '/admin/delete-me', token, {
          password: pw,
          confirm: 'احذف',
        })
      ).status,
    ).toBe(404);
    const back = await req('POST', '/auth/login-email', undefined, {
      email,
      password: pw,
    });
    expect([200, 201]).toContain(back.status);
    expect(back.body.token).toBeTruthy();
    const me = await req('GET', '/auth/me', back.body.token);
    expect(me.body.id).toBe(firstId);
    expect(me.body.email).toBe(email);
    expect(me.body.phone).toBe(phone);
  });
  it('owner permanent deletion frees email + phone', async () => {
    const ownerPw = process.env.OWNER_PASSWORD;
    if (!ownerPw) throw new Error('OWNER_PASSWORD env var is required');
    const owner = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPw,
    });
    expect(owner.body.token).toBeTruthy();
    const del = await deleteUserPreviewed(firstId, owner.body.token);
    expect([200, 201]).toContain(del.status);
    expect(
      (
        await req('POST', '/auth/login-email', undefined, {
          email,
          password: pw,
        })
      ).status,
    ).toBe(401);
  });
  it('same email + phone register again as a NEW account and activate', async () => {
    const r = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email,
      password: pw,
      phone,
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.id).toBeTruthy();
    expect(r.body.id).not.toBe(firstId);
    const c = await req(
      'GET',
      `/auth/_test/last-code?email=${encodeURIComponent(email)}`,
    );
    const v = await req('POST', '/auth/verify-email', undefined, {
      email,
      code: c.body.code,
    });
    expect([200, 201]).toContain(v.status);
    expect(v.body.token).toBeTruthy();
    const me = await req('GET', '/auth/me', v.body.token);
    expect(me.body.id).toBe(r.body.id);
  });
});
