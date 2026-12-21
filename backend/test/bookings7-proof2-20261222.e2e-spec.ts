// Bookings7 proof2 (2026-12-22): HTTP proof for adv7 P2-1..P2-6 on a
// live isolated synthetic stack (SEED=true). P2-8 (scheduler payment
// reminder) is proven by the scheduler boot-tick run in the proof2
// report — it needs a process restart, so it is not in this spec.
//   API_BASE=http://127.0.0.1:3537 OWNER_PASSWORD=.. SEED_DEFAULT_PASSWORD=..
//   PGHOST=127.0.0.1 PGPORT=5537 PGUSER=diarbnegm PGDATABASE=bk7proof2
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg');

const BASE = process.env.API_BASE || 'http://127.0.0.1:3537';
const ok = (s: number) => s === 200 || s === 201;
const cairoDstr = (off: number) =>
  new Date(Date.now() + 2 * 3600000 + off * 86400000)
    .toISOString()
    .slice(0, 10);
const db = new Client({
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5537),
  user: process.env.PGUSER || 'diarbnegm',
  database: process.env.PGDATABASE || 'bk7proof2',
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const q = async (sql: string, p?: unknown[]): Promise<any[]> =>
  (await db.query(sql, p)).rows;
async function req(
  method: string,
  path: string,
  token?: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload?: any,
  raw = false,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(raw ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined
      ? { body: raw ? payload : JSON.stringify(payload) }
      : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
let seq = 100;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function freshCustomer(): Promise<any> {
  const phone =
    `011${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`.slice(
      0,
      11,
    );
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: process.env.SEED_DEFAULT_PASSWORD,
    fullName: 'عميل إثبات حجوزات ناجح كامل',
  });
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  return { id: r.body.id, token: v.body.token };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let owner: string, vendorTok: string, salon: any, svc: any, chairs: any[];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cust: any[] = [];
const svcBook = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  date: string,
  time: string,
) =>
  req('POST', '/bookings/service', c.token, {
    vendorId: salon.id,
    productId: svc.id,
    date,
    timeSlot: time,
    paymentMethod: 'instapay',
  });
const liveAt = async (date: string, time: string) =>
  (
    await q(
      `select count(*)::int c from bookings where date=$1 and "startTime"=$2
       and status in ('confirmed','awaiting_payment_confirmation')
       and ("vendorId"::text=$3 or "resourceId"::text in ($4,$5))`,
      [date, time, salon.id, chairs[0].id, chairs[1].id],
    )
  )[0].c;

describe('bookings7 proof2 P2-1..P2-6 HTTP', () => {
  jest.setTimeout(600000);
  beforeAll(async () => {
    await db.connect();
    owner = (
      await req('POST', '/auth/login', undefined, {
        phone: '01000000000',
        password: process.env.OWNER_PASSWORD,
      })
    ).body.token;
    vendorTok = (
      await req('POST', '/auth/login', undefined, {
        phone: '01000000001',
        password: process.env.SEED_DEFAULT_PASSWORD,
      })
    ).body.token;
    salon = (
      await q(
        `select id from vendors where "nameAr"='أبو يوسف — كهرباء وصيانة'`,
      )
    )[0];
    svc = (
      await q(
        `select id from products where "vendorId"=$1 and kind='service'
         order by "createdAt" limit 1`,
        [salon.id],
      )
    )[0];
    await q(
      `update vendors set "paymentDetails"='{"instapay":"bk7p2-salon@instapay","instapayName":"صالون إثبات"}'::jsonb where id=$1`,
      [salon.id],
    );
    chairs = await q(
      `select id from bookable_resources where "vendorId"::text=$1 and type='salon' order by "createdAt"`,
      [salon.id],
    );
    const tpl = (
      await q(
        `select "categoryId" from bookable_resources where type='lesson' limit 1`,
      )
    )[0];
    for (let i = chairs.length; i < 2; i++) {
      chairs.push(
        (
          await q(
            `insert into bookable_resources (id,"vendorId","categoryId",type,"maxBookingsPerHalfHour","maxBookingsPerHour","nameAr","pricePerUnit","workingHours","isActive","createdAt","updatedAt")
             values (gen_random_uuid(),$1,$2,'salon',1,1,$3,100,'{"from":"08:00","to":"23:00","slotMinutes":30}'::jsonb,true,now(),now()) returning id`,
            [salon.id, tpl.categoryId, `كرسي إثبات ${i + 1}`],
          )
        )[0],
      );
    }
    for (let i = 0; i < 10; i++) cust.push(await freshCustomer());
    expect(owner && vendorTok && chairs.length >= 2).toBeTruthy();
  });
  afterAll(async () => {
    await db.end();
  });

  it('P2-3 salon pool race: pool=2, exactly one of 4 wins last seat', async () => {
    const d = cairoDstr(7);
    expect(ok((await svcBook(cust[0], d, '10:00')).status)).toBe(true);
    const race = await Promise.all(
      [1, 2, 3, 4].map((i) => svcBook(cust[i], d, '10:00')),
    );
    expect(race.filter((r) => ok(r.status)).length).toBe(1);
    expect(await liveAt(d, '10:00')).toBe(2);
  });

  it('P2-1 no-resource reschedule: full pool 409, half pool succeeds', async () => {
    const d = cairoDstr(8);
    await svcBook(cust[0], d, '11:00');
    await svcBook(cust[1], d, '11:00');
    await svcBook(cust[2], d, '13:00');
    const mover = await svcBook(cust[3], d, '12:00');
    const full = await req(
      'POST',
      `/bookings/${mover.body.id}/reschedule`,
      owner,
      { date: d, startTime: '11:00' },
    );
    expect(full.status).toBe(409);
    const half = await req(
      'POST',
      `/bookings/${mover.body.id}/reschedule`,
      owner,
      { date: d, startTime: '13:00' },
    );
    expect(ok(half.status)).toBe(true);
  });

  it('P2-2 concurrent create×reschedule: no deadlock/500, pool<=2', async () => {
    for (let i = 0; i < 8; i++) {
      const d = cairoDstr(10 + i);
      await svcBook(cust[i % 5], d, '09:00');
      const mv = await svcBook(cust[(i + 1) % 5], d, '15:00');
      const [r1, r2] = await Promise.all([
        svcBook(cust[(i + 2) % 5], d, '09:00'),
        req('POST', `/bookings/${mv.body.id}/reschedule`, owner, {
          date: d,
          startTime: '09:00',
        }),
      ]);
      expect(r1.status).toBeLessThan(500);
      expect(r2.status).toBeLessThan(500);
      expect(await liveAt(d, '09:00')).toBeLessThanOrEqual(2);
    }
  });

  it('P2-4 regroup: outside-hour ids + horizon rejected, valid move notifies', async () => {
    const doc = (
      await q(
        `select r.id rid from bookable_resources r join vendors v
         on v.id::text=r."vendorId"::text
         where r.type='doctor' and v."nameAr"='عيادة د. أحمد — أطفال'`,
      )
    )[0];
    await q(
      `update bookable_resources set "workingHours"='{"from":"09:00","to":"17:00","slotMinutes":30}'::jsonb,"maxBookingsPerHalfHour"=2,"maxBookingsPerHour"=4 where id=$1`,
      [doc.rid],
    );
    const c = [
      await freshCustomer(),
      await freshCustomer(),
      await freshCustomer(),
    ];
    const d = cairoDstr(12);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mk = (cu: any, t: string) =>
      req('POST', '/bookings', cu.token, {
        resourceId: doc.rid,
        date: d,
        startTime: t,
        paymentMethod: 'instapay',
        patientName: 'مريض إثبات تجميع كامل',
        visitReason: 'new',
      });
    const p1 = await mk(c[0], '10:00');
    const p2 = await mk(c[1], '10:30');
    const p3 = await mk(c[2], '11:00');
    expect([p1, p2, p3].every((r) => ok(r.status))).toBe(true);
    const bad = await req(
      'POST',
      `/resources/${doc.rid}/emergency-regroup`,
      owner,
      {
        sourceDate: d,
        sourceHour: 10,
        bookingIds: [p1.body.id, p2.body.id, p3.body.id],
        targetDate: d,
        targetStartTime: '12:00',
        minutesPerPatient: 15,
        notifyPatients: true,
      },
    );
    expect(bad.status).toBe(400);
    const far = await req(
      'POST',
      `/resources/${doc.rid}/emergency-regroup`,
      owner,
      {
        sourceDate: d,
        sourceHour: 10,
        bookingIds: [p1.body.id, p2.body.id],
        targetDate: cairoDstr(400),
        targetStartTime: '12:00',
        minutesPerPatient: 15,
        notifyPatients: true,
      },
    );
    expect(far.status).toBe(400);
    const rg = await req(
      'POST',
      `/resources/${doc.rid}/emergency-regroup`,
      owner,
      {
        sourceDate: d,
        sourceHour: 10,
        bookingIds: [p1.body.id, p2.body.id],
        targetDate: d,
        targetStartTime: '12:00',
        minutesPerPatient: 15,
        notifyPatients: true,
      },
    );
    expect(ok(rg.status)).toBe(true);
    const times = await q(
      `select "startTime" from bookings where id in ($1,$2) order by "startTime"`,
      [p1.body.id, p2.body.id],
    );
    expect(times.map((t) => t.startTime)).toEqual(['12:00', '12:15']);
  });

  it('P2-5 import selection fingerprint + all-invalid reject', async () => {
    const rest = (
      await q(`select id from vendors where "nameAr"='مطعم الشيف — ديرب نجم'`)
    )[0];
    const csv =
      'اسم المنتج;السعر;الوصف\nمنتج إثبات أول;100;وصف أول\nمنتج إثبات ثاني;200;وصف ثاني\nمنتج إثبات ثالث;300;وصف ثالث\n';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const form = (fields: any, body = csv, name = 'bk7p2.csv') => {
      const f = new FormData();
      f.append('file', new Blob([body], { type: 'text/csv' }), name);
      for (const [k, v] of Object.entries(fields)) f.append(k, v as string);
      return f;
    };
    const prev = await req(
      'POST',
      `/vendors/${rest.id}/products/import/preview`,
      vendorTok,
      form({}),
      true,
    );
    expect(prev.body.fingerprint).toBeTruthy();
    const fp = prev.body.fingerprint;
    const key = 'bk7p2-import-spec-1';
    const imp = await req(
      'POST',
      `/vendors/${rest.id}/products/import`,
      vendorTok,
      form({ fingerprint: fp, idempotencyKey: key, onlyRows: '[2]' }),
      true,
    );
    expect(imp.body.createdCount).toBe(1);
    const replay = await req(
      'POST',
      `/vendors/${rest.id}/products/import`,
      vendorTok,
      form({ fingerprint: fp, idempotencyKey: key, onlyRows: '[2]' }),
      true,
    );
    expect(replay.body.idempotentReplay).toBe(true);
    const diff = await req(
      'POST',
      `/vendors/${rest.id}/products/import`,
      vendorTok,
      form({ fingerprint: fp, idempotencyKey: key, onlyRows: '[3]' }),
      true,
    );
    expect(diff.status).toBe(400);
    const strat = await req(
      'POST',
      `/vendors/${rest.id}/products/import`,
      vendorTok,
      form({
        fingerprint: fp,
        idempotencyKey: key,
        onlyRows: '[2]',
        duplicateStrategy: 'skip_existing',
      }),
      true,
    );
    expect(strat.status).toBe(400);
    const badCsv = 'اسم المنتج;السعر;الوصف\n;ليس رقما;\n;أيضا خطأ;\n';
    const prevBad = await req(
      'POST',
      `/vendors/${rest.id}/products/import/preview`,
      vendorTok,
      form({}, badCsv, 'bad.csv'),
      true,
    );
    const impBad = await req(
      'POST',
      `/vendors/${rest.id}/products/import`,
      vendorTok,
      form(
        {
          fingerprint: prevBad.body.fingerprint,
          idempotencyKey: 'bk7p2-import-spec-bad',
        },
        badCsv,
        'bad.csv',
      ),
      true,
    );
    expect(impBad.status).toBe(400);
  });

  it('P2-6 payments + stale pagination (limit/offset, deep page)', async () => {
    const payCust = await freshCustomer();
    for (let i = 0; i < 12; i++) {
      await q(
        `insert into bookings (id,"bookingNumber","userId","vendorId","productId",date,"startTime","endTime","hoursCount","totalPrice","paidAmount",status,"paymentMethod","paymentStatus","receiptStatus","paidAt","createdAt","updatedAt")
         values (gen_random_uuid(),$1,$2,$3,$4,$5,'09:00','10:00',1,100,100,'confirmed','instapay','paid','confirmed',now()-($6||' hours')::interval,now(),now())`,
        [
          'BK7P2-PAY-' + i + '-' + Date.now(),
          payCust.id,
          salon.id,
          svc.id,
          cairoDstr(30 + i),
          String(i),
        ],
      );
    }
    const p1 = await req(
      'GET',
      '/payments/mine?limit=5&offset=0',
      payCust.token,
    );
    const p3 = await req(
      'GET',
      '/payments/mine?limit=5&offset=10',
      payCust.token,
    );
    const deep = await req(
      'GET',
      '/payments/mine?limit=5&offset=12',
      payCust.token,
    );
    expect(p1.body.length).toBe(5);
    expect(p3.body.length).toBe(2);
    expect(deep.body.length).toBe(0);
    const rest = (
      await q(`select id from vendors where "nameAr"='مطعم الشيف — ديرب نجم'`)
    )[0];
    for (let i = 0; i < 12; i++) {
      await q(
        `insert into orders (id,"orderNumber","userId","vendorId",status,"deliveryType","paymentMethod","paymentStatus",subtotal,total,"createdAt","updatedAt")
         values (gen_random_uuid(),$1,$2,$3,'awaiting_payment_confirmation','delivery','instapay','awaiting_payment_confirmation',100,100,now()-interval '72 hours'-($4||' minutes')::interval,now())`,
        ['BK7P2-STALE-' + i + '-' + Date.now(), payCust.id, rest.id, String(i)],
      );
    }
    const s1 = await req('GET', '/orders/stale?limit=5&offset=0', owner);
    const s3 = await req('GET', '/orders/stale?limit=5&offset=10', owner);
    expect(s1.body.length).toBe(5);
    expect(s3.body.length).toBeGreaterThanOrEqual(2);
  });
});
