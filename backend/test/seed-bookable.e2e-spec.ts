// Final-audit W6 (D-W4-1) — seeded bookable vendors are bookable.
// The seed used to give every BIZ_SEED vendor `paymentDetails: {}`,
// and legacy derive mode then offered COD only — while bookings are
// prepaid-only. So the only lesson resource, the only hall, 3 table
// vendors, 2 doctor vendors and the 2nd field vendor refused EVERY
// payment method. The seed now carries a fixture InstaPay handle for
// those eight vendors; this spec books one resource of each type with
// `instapay` end-to-end (201) on the fresh seeded DB.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  nameAr?: string;
  paymentMethods?: string[];
  status?: string;
  subtype?: string | null;
  totalPrice?: number | string;
  vendorId?: string | null;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['subtype'],
  number: ['outings'],
  numeric: ['totalPrice'],
  string: ['id', 'nameAr', 'status', 'token', 'vendorId'],
  strings: ['paymentMethods'],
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
          // vendorId is nullable only on the top-level auth user shape
          // (login/register: no vendor yet); nested rows must carry it.
          if (
            typeof value !== 'string' &&
            !(value === null && top && name === 'vendorId')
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

function mustRow(row: ApiRow | undefined, label: string): ApiRow {
  if (!row) throw new Error(`expected API row not found: ${label}`);
  return row;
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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

describe('W6 D-W4-1 — seeded bookable vendors accept a prepaid method', () => {
  let customer: string;
  let resources: Record<string, ApiRow>;

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    const byType: Record<string, ApiBody> = {};
    for (const type of [
      'lesson',
      'hall',
      'doctor',
      'table',
      'field',
      'outings',
    ]) {
      const r = await req('GET', `/resources?type=${type}`, customer);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      expect(r.body.length).toBeGreaterThan(0);
      byType[type] = r.body;
    }
    resources = {
      // The ONLY lesson resource; the ONLY hall resource.
      lesson: mustRow(
        byType.lesson.find((x) => x.nameAr === 'حصص مركز التفوق التعليمي'),
        'lesson',
      ),
      hall: mustRow(
        byType.hall.find((x) => x.nameAr === 'قاعة ليالينا للأفراح'),
        'hall',
      ),
      // The seeded doctor vendor (b-doc1), NOT the hand-built clinic.
      doctor: mustRow(
        byType.doctor.find(
          (x) => x.nameAr === 'عيادة د. أحمد سامي — طب الأطفال',
        ),
        'doctor',
      ),
      // A seeded table vendor (b-food1), NOT the hand-built restaurant.
      table: mustRow(
        byType.table.find((x) => x.nameAr === 'طاولة — مطعم دار الضيافة'),
        'table',
      ),
      // The 2nd field vendor (b-sports2 academy), NOT the hand-built field.
      field: mustRow(
        byType.field.find((x) => x.nameAr === 'ملعب أكاديمية المستقبل'),
        'field',
      ),
      // Outings & Games (2026-12-09): the kids-play venue (b-out1).
      outings: mustRow(
        byType.outings.find(
          (x) => x.nameAr === 'صالة ألعاب — ملاهي النجوم للأطفال',
        ),
        'outings',
      ),
    };
    for (const res of Object.values(resources)) {
      expect(res).toBeTruthy();
    }
  });

  async function methodsIncludeInstapay(res: ApiRow) {
    const m = await req(
      'GET',
      `/vendors/${res.vendorId}/payment-methods`,
      customer,
    );
    expect(m.status).toBe(200);
    expect(Array.isArray(m.body.paymentMethods)).toBe(true);
    expect(m.body.paymentMethods).toContain('instapay');
  }

  async function cancelQuietly(bookingId: string | undefined) {
    if (!bookingId) return;
    // Best-effort tidy: a cancelled booking leaves no active row for
    // later specs; a failure here must not fail the test itself.
    await req('POST', `/bookings/${bookingId}/cancel`, customer, {});
  }

  it('seeded lesson vendor offers instapay and books with it (course price)', async () => {
    await methodsIncludeInstapay(resources.lesson);
    // Lesson resource price is 0; price comes from the chosen course
    // (kind='service' product of the same vendor, seeded courses).
    const prods = await req(
      'GET',
      `/products?vendorId=${resources.lesson.vendorId}`,
      customer,
    );
    expect(prods.status).toBe(200);
    const rows = Array.isArray(prods.body)
      ? prods.body
      : (prods.body.items ?? []);
    const course = rows.find(
      (x: ApiRow) => x.kind === 'service' && Number(x.price) > 0,
    ) as ApiRow;
    expect(course).toBeTruthy();
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.lesson.id,
      productId: course.id,
      date: '2027-01-21',
      startTime: '16:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(Number(body.totalPrice)).toBe(Number(course.price));
    await cancelQuietly(body.id);
  });

  it('seeded hall vendor offers instapay and books with it', async () => {
    await methodsIncludeInstapay(resources.hall);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.hall.id,
      date: '2027-01-22',
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBeGreaterThan(0);
    await cancelQuietly(body.id);
  });

  it('seeded doctor vendor offers instapay and books with it', async () => {
    await methodsIncludeInstapay(resources.doctor);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.doctor.id,
      date: '2027-01-21',
      startTime: '18:00',
      paymentMethod: 'instapay',
      patientName: 'أحمد محمد علي حسن',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(200);
    await cancelQuietly(body.id);
  });

  it('seeded table vendor offers instapay and books with it (deposit total)', async () => {
    await methodsIncludeInstapay(resources.table);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.table.id,
      date: '2027-01-21',
      startTime: '12:00',
      hoursCount: 1,
      personsCount: 2,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(50);
    await cancelQuietly(body.id);
  });

  it('seeded academy field vendor offers instapay and books with it (day rate)', async () => {
    await methodsIncludeInstapay(resources.field);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.field.id,
      date: '2027-01-21',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(100);
    await cancelQuietly(body.id);
  });

  it('seeded outings venue offers instapay and books with it (day rate, subtype kids_play)', async () => {
    await methodsIncludeInstapay(resources.outings);
    expect(resources.outings.subtype).toBe('kids_play');
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.outings.id,
      date: '2027-01-21',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(120);
    await cancelQuietly(body.id);
  });
});
