// فريق 14 (أمان) جولة 1/3 — عيب مؤكد: تغيير كلمة السر لم يكن يُبطل
// الجلسات الأخرى، فتوكن مسروق يفضل شغال بعد ما صاحب الحساب يغيّر
// كلمته. الإصلاح: رفع tokenVersion (زي logout وإعادة تعيين المالك)
// وإرجاع توكن جديد للجلسة الحالية عشان الواجهة تكمل بلا خروج قسري.
// Real HTTP against $API_BASE; seeded DB like the other e2e specs.
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  string: ['code', 'status', 'token'],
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
describe('team14 r1: change-password revokes other sessions', () => {
  it('old token dies, fresh token in response works, new password logs in', async () => {
    const phone = `012${20000000 + Math.floor(Math.random() * 7000000)}`;
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: 'عميل أمان عام ابن البلد',
    });
    expect(reg.status).toBe(201);
    const ver = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(ver.status);
    const oldToken = ver.body.token as string;
    expect((await req('GET', '/auth/me', oldToken)).status).toBe(200);
    const ch = await req('POST', '/auth/change-password', oldToken, {
      currentPassword: 'TestPass2026!',
      newPassword: 'NewPass2026!x',
    });
    expect([200, 201]).toContain(ch.status);
    expect(typeof ch.body.token).toBe('string');
    expect(ch.body.token).not.toBe(oldToken);
    // stolen/old session revoked
    expect((await req('GET', '/auth/me', oldToken)).status).toBe(401);
    // current session continues with the fresh token
    expect((await req('GET', '/auth/me', ch.body.token)).status).toBe(200);
    // old password dead, new password works
    expect(
      (
        await req('POST', '/auth/login', undefined, {
          phone,
          password: 'TestPass2026!',
        })
      ).status,
    ).toBe(401);
    expect([200, 201]).toContain(
      (
        await req('POST', '/auth/login', undefined, {
          phone,
          password: 'NewPass2026!x',
        })
      ).status,
    );
  });
});
