// «فاتح دلوقتي» e2e (better-features فكرة 5) — HTTP حقيقي على
// $API_BASE (API محلي على DB جديدة متسيدة).
// بيغطي: حفظ مواعيد العمل/الإجازة من PATCH /vendors/:id، شارة
// closedStatus على قراءة التاجر، فلتر GET /vendors?openNow=1
// (الفاتحين بس — المقفول/في إجازة برّه)، والتحقق 400 على المدخلات
// الغلط. حدود الدقيقة بالظبط متغطية في وحدة open-now.spec.ts
// (الـ e2e هنا بنوافذ ±ساعة عشان مفيش سباق على حدود الدقائق).
// في الآخر بيرجع التاجرين المختبرين لحالتهم الأصلية (مواعيد ممسوحة)
// عشان الـ DB المتسيدة تفضل نضيفة للي بعده.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiNested {
  [key: string]: unknown;
  closed?: boolean;
  messageAr?: string | null;
  reason?: string | null;
}
interface ApiRow {
  [key: string]: unknown;
  closedStatus?: ApiNested | null;
  id?: string;
  status?: string;
  workingHours?: ApiNested | null;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['closed'],
  nullableString: ['reason'],
  record: ['closedStatus', 'workingHours'],
  string: ['id', 'messageAr', 'status', 'token'],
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
          // closedStatus.messageAr is null while the vendor is open;
          // a top-level error messageAr must still be a string.
          if (
            typeof value !== 'string' &&
            !(value === null && !top && name === 'messageAr')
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
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}

/** وقت القاهرة دلوقتي: التاريخ + دقائق اليوم (Intl، مش إزاحة ثابتة). */
function cairoNow(): { date: string; minutes: number } {
  const now = new Date();
  const d = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const t = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  const [hh, mm] = t.split(':').map(Number);
  return { date: d, minutes: hh * 60 + mm };
}
function hhmm(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

describe('open-now e2e: فلتر الفاتحين + شارة closedStatus', () => {
  let token: string;
  let a!: ApiRow; // تاجر هنخليه فاتح
  let b!: ApiRow; // تاجر هنقفله (ساعات، وبعدين إجازة)

  beforeAll(async () => {
    const h = await get('/health');
    expect(h.status).toBe(200);
    token = await ownerToken();
    const { status, body } = await get('/vendors?status=approved', token);
    expect(status).toBe(200);
    const approved = rowsOf(body).filter((v) => v.status === 'approved');
    expect(approved.length).toBeGreaterThanOrEqual(2);
    [a, b] = approved.slice(0, 2);
  });

  afterAll(async () => {
    // نضافة: رجّع التاجرين لحالتهم الأصلية (بلا مواعيد/إجازة).
    for (const v of [a, b]) {
      if (!v) continue;
      await req('PATCH', `/vendors/${v.id}`, token, {
        workingDays: null,
        workingHours: null,
        closedFrom: null,
        closedUntil: null,
        closedReason: null,
      });
    }
  });

  it('التحقق بيرفض ساعات متساوية وأيام برّه 0–6 ونص نطاق إجازة (400)؛ الليلية مقبولة', async () => {
    // I-cluster: from > to is a real overnight window (cafe
    // 22:00-09:00, Food-extra F-16) — accepted, and closedStatus
    // follows the overnight rule; only from == to is meaningless.
    const overnight = await req('PATCH', `/vendors/${a.id}`, token, {
      workingHours: { from: '22:00', to: '09:00' },
    });
    expect(overnight.status).toBe(200);
    expect(overnight.body.workingHours).toEqual({
      from: '22:00',
      to: '09:00',
    });
    const { minutes: nowMin } = cairoNow();
    expect(overnight.body.closedStatus?.closed).toBe(
      !(nowMin >= 22 * 60 || nowMin < 9 * 60),
    );
    const bad1 = await req('PATCH', `/vendors/${a.id}`, token, {
      workingHours: { from: '09:00', to: '09:00' },
    });
    expect(bad1.status).toBe(400);
    const bad2 = await req('PATCH', `/vendors/${a.id}`, token, {
      workingDays: [7],
    });
    expect(bad2.status).toBe(400);
    const bad3 = await req('PATCH', `/vendors/${a.id}`, token, {
      closedFrom: cairoNow().date,
    });
    expect(bad3.status).toBe(400);
    const bad4 = await req('PATCH', `/vendors/${a.id}`, token, {
      workingHours: { from: '9:00', to: '22:00' },
    });
    expect(bad4.status).toBe(400);
  });

  it('حفظ مواعيد مغطية دلوقتي → closedStatus.closed=false، وبرّه دلوقتي → true', async () => {
    const { minutes: nowMin } = cairoNow();
    // نافذة فاتحة: من ساعة فاتت لساعة جاية (بلا عبور منتصف الليل).
    const openFrom = nowMin >= 60 ? hhmm(nowMin - 60) : '00:00';
    const openTo = nowMin <= 22 * 60 + 59 ? hhmm(nowMin + 60) : '23:59';
    // نافذة مقفولة: بعد ساعتين لثلاث ساعات، أو قبلها لو قربنا من آخر اليوم.
    const closedFrom =
      nowMin + 180 <= 1439 ? hhmm(nowMin + 120) : hhmm(nowMin - 180);
    const closedTo =
      nowMin + 180 <= 1439 ? hhmm(nowMin + 180) : hhmm(nowMin - 120);

    const pa = await req('PATCH', `/vendors/${a.id}`, token, {
      workingHours: { from: openFrom, to: openTo },
    });
    expect(pa.status).toBe(200);
    expect(pa.body.workingHours).toEqual({ from: openFrom, to: openTo });
    expect(pa.body.closedStatus).toBeDefined();
    expect(pa.body.closedStatus?.closed).toBe(false);
    expect(pa.body.closedStatus?.reason).toBeNull();

    const pb = await req('PATCH', `/vendors/${b.id}`, token, {
      workingHours: { from: closedFrom, to: closedTo },
    });
    expect(pb.status).toBe(200);
    expect(pb.body.closedStatus?.closed).toBe(true);
    expect(pb.body.closedStatus?.reason).toBe('outside_hours');
    expect(typeof pb.body.closedStatus?.messageAr).toBe('string');
    expect(pb.body.closedStatus?.messageAr?.length).toBeGreaterThan(0);
  });

  it('GET /vendors?openNow=1 بيرجع الفاتح بس وبيستبعد المقفول', async () => {
    const { status, body } = await get('/vendors?openNow=1', token);
    expect(status).toBe(200);
    const ids = rowsOf(body).map((v) => v.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    // كل اللي راجعين فاتحين فعلًا (الشارة بتقول false).
    for (const v of rowsOf(body)) {
      expect(v.closedStatus).toBeDefined();
      expect(v.closedStatus?.closed).toBe(false);
    }
    // ومن غير الفلتر الاتنين موجودين.
    const all = await get('/vendors', token);
    const allIds = rowsOf(all.body).map((v) => v.id);
    expect(allIds).toContain(a.id);
    expect(allIds).toContain(b.id);
  });

  it('إجازة مغطية النهاردة بتقفل المحل وبتخرجه من الفلتر، وإنهاؤها بيرجّعه', async () => {
    const today = cairoNow().date;
    const pv = await req('PATCH', `/vendors/${b.id}`, token, {
      closedFrom: today,
      closedUntil: today,
      closedReason: 'سفر',
    });
    expect(pv.status).toBe(200);
    expect(pv.body.closedStatus?.closed).toBe(true);
    expect(pv.body.closedStatus?.reason).toBe('vacation');
    expect(pv.body.closedStatus?.messageAr).toContain('سفر');

    const filtered = await get('/vendors?openNow=1', token);
    expect(rowsOf(filtered.body).map((v) => v.id)).not.toContain(b.id);

    const clear = await req('PATCH', `/vendors/${b.id}`, token, {
      workingHours: null,
      closedFrom: null,
      closedUntil: null,
      closedReason: null,
    });
    expect(clear.status).toBe(200);
    expect(clear.body.closedStatus?.closed).toBe(false);
    const back = await get('/vendors?openNow=1', token);
    expect(rowsOf(back.body).map((v) => v.id)).toContain(b.id);
  });
});
