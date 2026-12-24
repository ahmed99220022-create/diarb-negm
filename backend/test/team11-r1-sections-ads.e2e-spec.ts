// Team11 R1 (2026-12-12) — أقسام 13-18 + الخروجات + إعلانات مدفوعة + بانرات.
// عيبان مثبّتان هنا:
// 1) نافذة الإعلان المدفوع كانت من العميل: 200ج/30يوم تشتري 365 يوم
//    (endsAt=+365 اتنشأ واتعتمد واتخدم)، وبداية ماضية، ونهاية قبل بداية.
// 2) حظر النشر حكومي/أخبار كان للمنتجات بس: حملة/إعلان مستهدف
//    القسمين أو تابع لنشاط فيهما كان بيتنشأ ويتعتمد ويظهر.
// Real HTTP against $API_BASE; OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  DateTimeFormat: string;
  base: string;
  body: string;
  categoryId: string;
  days: number;
  endsAt: string;
  format: string;
  getUTCDate: string;
  id: string;
  packages: ApiRow[];
  price: number;
  setTimeout: string;
  setUTCDate: string;
  slug: string;
  sponsored: boolean;
  startsAt: string;
  status: string;
  targetSectionId: string;
  token: string;
}
function rowsOf(body: ApiRow): ApiRow[] {
  return body as unknown as ApiRow[];
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
async function loginAs(phone: string, pw?: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
// Server dates are Cairo days; jest may run in UTC (22:00-24:00 UTC is
// already tomorrow in Cairo), so compute the day in Africa/Cairo.
const day = (n: number) => {
  const cairoToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
  }).format(new Date());
  const d = new Date(`${cairoToday}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
let seq = 0;
const rcpt = () => `T11R1-${Date.now()}-${seq++}`;

describe('team11-r1 sections13-18/outings + paid ads + banners', () => {
  let owner: string;
  let cust: string;
  let o3: string;
  let o4: string;
  let o1: string;
  let cats: ApiRow[] = [];
  let vendors: ApiRow[] = [];
  const cat = (slug: string) => cats.find((c) => c.slug === slug) as ApiRow;
  const vend = (slug: string) =>
    vendors.find((v) => v.categoryId === cat(slug).id) as ApiRow;

  beforeAll(async () => {
    owner = await loginAs('01000000000', process.env.OWNER_PASSWORD);
    cust = await loginAs('01000000003', process.env.SEED_DEFAULT_PASSWORD);
    o3 = await loginAs('01000000011', process.env.SEED_DEFAULT_PASSWORD); // events/transport/outings
    o4 = await loginAs('01000000012', process.env.SEED_DEFAULT_PASSWORD); // government/classifieds/news
    o1 = await loginAs('01000000001', process.env.SEED_DEFAULT_PASSWORD); // shops
    cats = rowsOf((await req('GET', '/categories', owner)).body); // news owner-hidden publicly
    vendors = rowsOf((await req('GET', '/vendors', owner)).body);
  });

  it('product publish: allowed events/transport/shops/classifieds/outings, banned government/news (vendor + owner)', async () => {
    for (const [slug, token] of [
      ['events', o3],
      ['transport', o3],
      ['shops', o1],
      ['classifieds', o4],
      ['outings', o3],
    ] as const) {
      const r = await req('POST', `/vendors/${vend(slug).id}/products`, token, {
        nameAr: `منتج فريق11 ${slug} ${Date.now()}`,
        description: 'وصف',
        categoryId: cat(slug).id,
        price: 100,
        stock: 1,
      });
      expect([200, 201]).toContain(r.status);
    }
    for (const slug of ['government', 'news']) {
      for (const token of [o4, owner]) {
        const r = await req(
          'POST',
          `/vendors/${vend(slug).id}/products`,
          token,
          {
            nameAr: `منتج ممنوع ${slug}`,
            description: 'وصف',
            categoryId: cat(slug).id,
            price: 100,
            stock: 1,
          },
        );
        expect(r.status).toBe(400);
      }
    }
  });

  it('paid ad package is 200 EGP / 30 days; wrong price/paid rejected; pending hidden, approved served sponsored', async () => {
    const pkgs = (await req('GET', '/ads/packages')).body.packages;
    expect(pkgs).toHaveLength(1);
    expect(Number(pkgs[0].price)).toBe(200);
    expect(Number(pkgs[0].days)).toBe(30);
    const base = {
      package: 'monthly',
      kind: 'listing',
      itemPrice: 500,
      contactPhone: '01000000003',
      paymentMethod: 'instapay',
    };
    expect(
      (
        await req('POST', '/ads', cust, {
          ...base,
          titleAr: 'سعر غلط',
          price: 199,
          paidAmount: 199,
          receiptNumber: rcpt(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/ads', cust, {
          ...base,
          titleAr: 'دفع ناقص',
          price: 200,
          paidAmount: 100,
          receiptNumber: rcpt(),
        })
      ).status,
    ).toBe(400);
    const ok = await req('POST', '/ads', cust, {
      ...base,
      titleAr: `إعلان طبيعي فريق11 ${Date.now()}`,
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt(),
    });
    expect([200, 201]).toContain(ok.status);
    expect(String(ok.body.startsAt).slice(0, 10)).toBe(day(0));
    expect(String(ok.body.endsAt).slice(0, 10)).toBe(day(30));
    const before = rowsOf((await req('GET', '/ads/active')).body);
    expect(before.some((a: ApiRow) => a.id === ok.body.id)).toBe(false);
    expect([200, 201]).toContain(
      (
        await req('POST', `/ads/${ok.body.id}/review`, owner, {
          status: 'approved',
        })
      ).status,
    );
    const after = rowsOf((await req('GET', '/ads/active')).body);
    const row = after.find((a: ApiRow) => a.id === ok.body.id) as ApiRow;
    expect(row).toBeTruthy();
    expect(row.sponsored).toBe(true);
  });

  it('ad window abuse rejected: 365-day end, past start, end before start, short window; future scheduled +30d allowed', async () => {
    const base = {
      package: 'monthly',
      kind: 'listing',
      itemPrice: 500,
      contactPhone: '01000000003',
      paymentMethod: 'instapay',
      price: 200,
      paidAmount: 200,
    };
    for (const [startsAt, endsAt] of [
      [day(0), day(365)],
      [day(-60), day(-30)],
      [day(10), day(5)],
      [day(0), day(7)],
      [day(0), day(31)],
    ]) {
      const r = await req('POST', '/ads', cust, {
        ...base,
        titleAr: 'نافذة مرفوضة',
        receiptNumber: rcpt(),
        startsAt,
        endsAt,
      });
      expect(r.status).toBe(400);
    }
    const future = await req('POST', '/ads', cust, {
      ...base,
      titleAr: `إعلان مجدول فريق11 ${Date.now()}`,
      receiptNumber: rcpt(),
      startsAt: day(2),
      endsAt: day(32),
    });
    expect([200, 201]).toContain(future.status);
    await req('POST', `/ads/${future.body.id}/review`, owner, {
      status: 'approved',
    });
    const active = rowsOf((await req('GET', '/ads/active')).body);
    expect(active.some((a: ApiRow) => a.id === future.body.id)).toBe(false); // not started yet
  });

  it('ads banned in government/news: campaign of gov/news vendor + listing targeting gov/news (also owner)', async () => {
    for (const slug of ['government', 'news']) {
      const camp = await req('POST', '/ads', o4, {
        vendorId: vend(slug).id,
        targetSectionId: cat(slug).id,
        package: 'monthly',
        kind: 'campaign',
        titleAr: `حملة ${slug}`,
        price: 200,
        paidAmount: 200,
        receiptNumber: rcpt(),
        paymentMethod: 'instapay',
      });
      expect(camp.status).toBe(400);
      const listing = await req('POST', '/ads', cust, {
        targetSectionId: cat(slug).id,
        package: 'monthly',
        kind: 'listing',
        itemPrice: 500,
        titleAr: `إعلان مستهدف ${slug}`,
        price: 200,
        paidAmount: 200,
        receiptNumber: rcpt(),
        paymentMethod: 'instapay',
      });
      expect(listing.status).toBe(400);
      const byOwner = await req('POST', '/ads', owner, {
        vendorId: vend(slug).id,
        targetSectionId: cat(slug).id,
        package: 'monthly',
        kind: 'campaign',
        titleAr: `حملة مالك ${slug}`,
        price: 200,
        paidAmount: 200,
        receiptNumber: rcpt(),
        paymentMethod: 'instapay',
      });
      expect(byOwner.status).toBe(400);
      const active = rowsOf(
        (await req('GET', `/ads/active?sectionId=${cat(slug).id}`)).body,
      );
      expect(
        active.some((a: ApiRow) => a.targetSectionId === cat(slug).id),
      ).toBe(false);
    }
  });

  it('banners: public active-only; customer cannot create/patch/delete; owner toggle + delete', async () => {
    expect(
      (await req('POST', '/banners', cust, { title: 'بانر عميل', text: 'x' }))
        .status,
    ).toBe(403);
    const bn = await req('POST', '/banners', owner, {
      title: `بانر فريق11 ${Date.now()}`,
      text: 'نص',
      sortOrder: 1,
    });
    expect([200, 201]).toContain(bn.status);
    expect(
      rowsOf((await req('GET', '/banners')).body).some(
        (b: ApiRow) => b.id === bn.body.id,
      ),
    ).toBe(true);
    expect(
      (await req('PATCH', `/banners/${bn.body.id}`, cust, { active: false }))
        .status,
    ).toBe(403);
    expect(
      (await req('PATCH', `/banners/${bn.body.id}`, owner, { active: false }))
        .status,
    ).toBe(200);
    expect(
      rowsOf((await req('GET', '/banners')).body).some(
        (b: ApiRow) => b.id === bn.body.id,
      ),
    ).toBe(false);
    expect(
      rowsOf((await req('GET', '/banners/admin', owner)).body).some(
        (b: ApiRow) => b.id === bn.body.id,
      ),
    ).toBe(true);
    expect((await req('DELETE', `/banners/${bn.body.id}`, cust)).status).toBe(
      403,
    );
    expect((await req('DELETE', `/banners/${bn.body.id}`, owner)).status).toBe(
      200,
    );
  });
});
