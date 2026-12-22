#!/usr/bin/env node
// classifieds/realestate adversarial dynamic proof — synthetic isolated
// stack only (disposable Actions runner, fresh seeded DB). HTTP API +
// direct synthetic PG reads/writes for team rows and date backdating.
const { execFileSync } = require('child_process');
const nodeCrypto = require('crypto');

const BASE = process.env.API_BASE || 'http://127.0.0.1:3000';
const PG = {
  host: process.env.PG_HOST || '127.0.0.1',
  port: process.env.PG_PORT || '5432',
  user: process.env.PG_USER || 'diarbnegm',
  db: process.env.PG_DB || 'diarbnegm_ci_classifieds_adv',
};
let REQ = 0;
let RACES = 0;
const RESULTS = [];
function check(name, cond, detail = '') {
  RESULTS.push([name, !!cond]);
  console.log(
    `${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + String(detail).slice(0, 300) : ''}`,
  );
  return !!cond;
}
async function req(method, path, token, body) {
  REQ += 1;
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let out;
  try {
    out = text ? JSON.parse(text) : {};
  } catch {
    out = { _raw: text };
  }
  return { status: res.status, body: out, raw: text };
}
function sql(q) {
  return execFileSync(
    'psql',
    [
      '-h',
      PG.host,
      '-p',
      PG.port,
      '-U',
      PG.user,
      '-d',
      PG.db,
      '-v',
      'ON_ERROR_STOP=1',
      '-tA',
      '-F',
      '|',
      '-c',
      q,
    ],
    { encoding: 'utf8', env: process.env, timeout: 120000 },
  ).trim();
}
async function race(fns) {
  RACES += 1;
  return Promise.all(fns.map((f) => f()));
}
const uniq = (b) => `${b} ${nodeCrypto.randomUUID().slice(0, 8)}`;
const dayMs = 86400000;
const dayStr = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) =>
  dayStr(new Date(Date.parse(s + 'T00:00:00Z') + n * dayMs));
const diffDays = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / dayMs);

let seq = 0;
async function freshUser(name) {
  seq += 1;
  const phone =
    '011' +
    String(
      10000000 + ((nodeCrypto.randomInt(80000000) + seq * 7919) % 89999999),
    );
  const r = await req('POST', '/auth/register', null, {
    phone,
    password: 'AdvPass12345',
    fullName: `${name} تجريبي صناعي`,
  });
  if (r.status !== 201)
    throw new Error(
      `register ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`,
    );
  const v = await req('POST', '/auth/verify-phone', null, {
    phone,
    code: r.body.code,
  });
  if (![200, 201].includes(v.status)) throw new Error(`verify ${v.status}`);
  const me = await req('GET', '/auth/me', v.body.token);
  return { id: me.body.id, token: v.body.token, phone, name };
}
async function makeVendor(owner, user, name, catId) {
  const v = await req('POST', '/vendors', user.token, {
    nameAr: uniq(name),
    categoryId: catId,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  if (![200, 201].includes(v.status))
    throw new Error(
      `vendor ${v.status} ${JSON.stringify(v.body).slice(0, 300)}`,
    );
  const a = await req('POST', `/vendors/${v.body.id}/approve`, owner, {
    ownerId: user.id,
    amountMonthly: 0,
    commissionPercent: 0,
    categoryId: catId,
  });
  if (![200, 201].includes(a.status))
    throw new Error(
      `approve vendor ${a.status} ${JSON.stringify(a.body).slice(0, 300)}`,
    );
  const login = await req('POST', '/auth/login', null, {
    phone: user.phone,
    password: 'AdvPass12345',
  });
  user.token = login.body.token;
  return v.body.id;
}
const items = (b) => (Array.isArray(b) ? b : b.items || b.ads || []);
const findAd = (b, id) => items(b).find((a) => a.id === id);

(async () => {
  const ownerLogin = await req('POST', '/auth/login', null, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  const OWNER = ownerLogin.body.token;
  check(
    'setup owner login',
    [200, 201].includes(ownerLogin.status) && !!OWNER,
    ownerLogin.status,
  );
  const cats = items((await req('GET', '/categories')).body);
  const cat = Object.fromEntries(cats.map((c) => [c.slug, c.id]));
  check(
    'setup categories estate/cars/classifieds/restaurants',
    !!(cat['real-estate'] && cat.cars && cat.classifieds && cat.restaurants),
    Object.keys(cat).join(','),
  );

  const custA = await freshUser('معلن عقارات عدائي أ');
  const custB = await freshUser('عميل عدائي ب');
  const vendorUser = await freshUser('تاجر حملة رئيسية عدائي');
  const employee = await freshUser('موظف تاجر عدائي');
  const otherVendorUser = await freshUser('تاجر آخر عدائي');
  const vendorId = await makeVendor(
    OWNER,
    vendorUser,
    'نشاط حملة رئيسية',
    cat.restaurants,
  );
  const otherVendorId = await makeVendor(
    OWNER,
    otherVendorUser,
    'نشاط آخر',
    cat.restaurants,
  );
  sql(`insert into vendor_team_members ("vendorId","userId",role,permissions,status) values
    ('${vendorId}','${employee.id}','staff','["ads.view","ads.create","ads.manage"]'::jsonb,'active')`);

  const estateBody = (title, phone) => ({
    package: 'monthly',
    titleAr: title,
    price: 0,
    kind: 'listing',
    itemPrice: 300000,
    targetSectionId: cat['real-estate'],
    adType: 'شقة للبيع',
    description: 'شقة للبيع في ديرب نجم',
    contactPhone: phone,
  });
  const carBody = (title, phone) => ({
    package: 'monthly',
    titleAr: title,
    price: 0,
    kind: 'listing',
    itemPrice: 250000,
    targetSectionId: cat.cars,
    adType: 'سيارات ومركبات',
    description: 'سيارة مستعملة للبيع',
    contactPhone: phone,
  });

  // ---- free-two limit ----
  const guestCreate = await req(
    'POST',
    '/ads',
    null,
    estateBody(uniq('شقة ضيف'), '01012345678'),
  );
  check('guest create ad 401', guestCreate.status === 401, guestCreate.status);
  const e1 = await req(
    'POST',
    '/ads',
    custA.token,
    estateBody(uniq('شقة للبيع عدائية'), custA.phone),
  );
  check(
    'customer free estate #1 created pending',
    e1.status === 201 && e1.body.status === 'pending',
    e1.status,
  );
  const e2 = await req(
    'POST',
    '/ads',
    custA.token,
    carBody(uniq('سيارة مستعملة عدائية'), custA.phone),
  );
  check(
    'customer free used-car #2 created pending',
    e2.status === 201 && e2.body.status === 'pending',
    e2.status,
  );
  const e3 = await req(
    'POST',
    '/ads',
    custA.token,
    estateBody(uniq('شقة تالتة ممنوعة'), custA.phone),
  );
  check(
    'third free estate blocked 403 FREE_LISTINGS_LIMIT',
    e3.status === 403 && e3.body.error === 'FREE_LISTINGS_LIMIT',
    `${e3.status} ${e3.body.error}`,
  );
  const e4 = await req(
    'POST',
    '/ads',
    custA.token,
    carBody(uniq('سيارة تالتة ممنوعة'), custA.phone),
  );
  check(
    'third free used-car blocked (shared counter)',
    e4.status === 403 && e4.body.error === 'FREE_LISTINGS_LIMIT',
    e4.status,
  );
  const bEstate = await req(
    'POST',
    '/ads',
    custB.token,
    estateBody(uniq('شقة عميل مستقل'), custB.phone),
  );
  check(
    'other customer counter independent',
    bEstate.status === 201,
    bEstate.status,
  );
  const ownerNotifs0 = items(
    (await req('GET', '/notifications?limit=100', OWNER)).body,
  );
  check(
    'owner notified of new ad awaiting approval',
    ownerNotifs0.some((n) => String(n.titleAr).includes('بانتظار الموافقة')),
    ownerNotifs0.length,
  );

  // ---- IDOR / permissions on pending ad ----
  const idorGet = await req('GET', `/ads/${e1.body.id}`, custB.token);
  check(
    'IDOR other customer GET pending ad 404',
    idorGet.status === 404,
    idorGet.status,
  );
  const idorPatch = await req('PATCH', `/ads/${e1.body.id}`, custB.token, {
    titleAr: 'عنوان مسروق',
  });
  check(
    'IDOR other customer PATCH ad 403',
    idorPatch.status === 403,
    idorPatch.status,
  );
  const idorDelete = await req('DELETE', `/ads/${e1.body.id}`, custB.token);
  check(
    'IDOR other customer DELETE ad 403',
    idorDelete.status === 403,
    idorDelete.status,
  );
  const custReview = await req(
    'POST',
    `/ads/${e1.body.id}/review`,
    custB.token,
    { status: 'approved' },
  );
  check(
    'customer review/approve ad 403',
    custReview.status === 403,
    custReview.status,
  );
  const guestGet = await req('GET', `/ads/${e1.body.id}`, null);
  check(
    'guest GET pending ad denied (401/404)',
    [401, 404].includes(guestGet.status),
    guestGet.status,
  );
  const selfPatch = await req('PATCH', `/ads/${e1.body.id}`, custA.token, {
    titleAr: 'شقة للبيع عدائية معدلة',
    status: 'approved',
    price: 999,
    vendorId: vendorId,
    createdById: custB.id,
    endsAt: '2099-01-01',
    paymentStatus: 'verified',
  });
  const afterMass = sql(
    `select status,price,"vendorId","createdById",coalesce("endsAt"::text,'') from ad_campaigns where id='${e1.body.id}'`,
  );
  check(
    'owner PATCH own ad works, mass-assignment fields ignored',
    selfPatch.status === 200 &&
      afterMass.startsWith('pending|0.00|') &&
      !afterMass.includes(vendorId) &&
      afterMass.includes(custA.id) &&
      !afterMass.includes('2099'),
    `${selfPatch.status} ${afterMass}`,
  );

  // ---- conversion / free-exemption bypass attempts ----
  const paidClassified = await req('POST', '/ads', custB.token, {
    package: 'monthly',
    titleAr: uniq('ثلاجة مبوبة مدفوعة'),
    price: 200,
    paidAmount: 200,
    receiptNumber: 'ADV-' + nodeCrypto.randomUUID().slice(0, 10),
    paymentMethod: 'instapay',
    kind: 'listing',
    itemPrice: 8000,
    adType: 'أثاث مستعمل',
    contactPhone: custB.phone,
  });
  check(
    'paid classified created pending',
    paidClassified.status === 201,
    paidClassified.status,
  );
  const convert = await req(
    'PATCH',
    `/ads/${paidClassified.body.id}`,
    custB.token,
    { adType: 'شقة للبيع' },
  );
  check(
    'convert unpaid-confirmed paid ad to free estate type blocked 400',
    convert.status === 400,
    convert.status,
  );
  const estateInRest = await req('POST', '/ads', custB.token, {
    ...estateBody(uniq('شقة في قسم مطاعم'), custB.phone),
    targetSectionId: cat.restaurants,
  });
  check(
    'estate type targeted at restaurants is not free (400 price)',
    estateInRest.status === 400,
    estateInRest.status,
  );
  const campaignFree = await req('POST', '/ads', vendorUser.token, {
    package: 'monthly',
    titleAr: uniq('حملة عقارية مجانية مزعومة'),
    price: 0,
    paidAmount: 0,
    kind: 'campaign',
    vendorId,
    adType: 'شقة للبيع',
    contactPhone: vendorUser.phone,
  });
  check(
    'campaign naming itself estate type is not free (400)',
    campaignFree.status === 400,
    campaignFree.status,
  );
  const badDates = await req('POST', '/ads', vendorUser.token, {
    package: 'monthly',
    titleAr: uniq('حملة سنة كاملة'),
    price: 200,
    paidAmount: 200,
    receiptNumber: 'ADV-' + nodeCrypto.randomUUID().slice(0, 10),
    paymentMethod: 'instapay',
    kind: 'campaign',
    vendorId,
    contactPhone: vendorUser.phone,
    startsAt: dayStr(new Date()),
    endsAt: addDays(dayStr(new Date()), 365),
  });
  check(
    'campaign 365-day window on 30-day package blocked 400',
    badDates.status === 400,
    badDates.status,
  );

  // ---- homepage campaign: owner approval + duration ----
  const camp = await req('POST', '/ads', vendorUser.token, {
    package: 'monthly',
    titleAr: uniq('إعلان صفحة رئيسية عدائي'),
    price: 200,
    paidAmount: 200,
    receiptNumber: 'ADV-' + nodeCrypto.randomUUID().slice(0, 10),
    paymentMethod: 'instapay',
    kind: 'campaign',
    vendorId,
    contactPhone: vendorUser.phone,
    description: 'عرض الصفحة الرئيسية',
  });
  check(
    'vendor homepage campaign created pending',
    camp.status === 201 && camp.body.status === 'pending',
    camp.status,
  );
  check(
    'campaign duration exactly package days (30)',
    diffDays(camp.body.startsAt.slice(0, 10), camp.body.endsAt.slice(0, 10)) ===
      30,
    `${camp.body.startsAt}..${camp.body.endsAt}`,
  );
  const activeBefore = await req('GET', '/ads/active?limit=100', null);
  check(
    'pending campaign not on homepage/active for guest',
    !findAd(activeBefore.body, camp.body.id),
    activeBefore.status,
  );
  const vendorSelfReview = await req(
    'POST',
    `/ads/${camp.body.id}/review`,
    vendorUser.token,
    { status: 'approved' },
  );
  check(
    'vendor owner cannot self-approve campaign 403',
    vendorSelfReview.status === 403,
    vendorSelfReview.status,
  );
  const empReview = await req(
    'POST',
    `/ads/${camp.body.id}/review`,
    employee.token,
    { status: 'approved' },
  );
  check(
    'DEFECT employee ads.manage team grant must NOT approve own vendor campaign (platform owner gate)',
    empReview.status === 403,
    empReview.status,
  );
  const campStatus1 = sql(
    `select status from ad_campaigns where id='${camp.body.id}'`,
  );
  check(
    'campaign still pending after employee approval attempt',
    campStatus1 === 'pending',
    campStatus1,
  );
  const empOtherPatch = await req(
    'PATCH',
    `/ads/${e1.body.id}`,
    employee.token,
    { titleAr: 'تعديل موظف غريب' },
  );
  check(
    'employee PATCH ad of other activity/resident 403',
    empOtherPatch.status === 403,
    empOtherPatch.status,
  );
  const empList = await req('GET', '/ads?limit=100', employee.token);
  const empRow = findAd(empList.body, camp.body.id);
  check(
    'employee ads.view list sees own vendor campaign sanitized (no receipt/payment fields)',
    !!empRow &&
      !('receiptNumber' in empRow) &&
      !('paidAmount' in empRow) &&
      !('reviewNote' in empRow),
    empRow ? Object.keys(empRow).join(',') : empList.status,
  );
  const empCreate = await req('POST', '/ads', employee.token, {
    package: 'monthly',
    titleAr: uniq('إعلان موظف باسم النشاط'),
    price: 200,
    paidAmount: 200,
    receiptNumber: 'ADV-' + nodeCrypto.randomUUID().slice(0, 10),
    paymentMethod: 'instapay',
    kind: 'listing',
    itemPrice: 5000,
    adType: 'أثاث مستعمل',
    vendorId,
    contactPhone: vendorUser.phone,
  });
  check(
    'employee ads.create publishes listing under own vendor',
    empCreate.status === 201,
    empCreate.status,
  );
  const empCreateOther = await req('POST', '/ads', employee.token, {
    package: 'monthly',
    titleAr: uniq('إعلان موظف عند غريب'),
    price: 200,
    paidAmount: 200,
    receiptNumber: 'ADV-' + nodeCrypto.randomUUID().slice(0, 10),
    paymentMethod: 'instapay',
    kind: 'listing',
    itemPrice: 5000,
    adType: 'أثاث مستعمل',
    vendorId: otherVendorId,
    contactPhone: employee.phone,
  });
  check(
    'employee ads.create under other vendor 403',
    empCreateOther.status === 403,
    empCreateOther.status,
  );

  const approveCamp = await req('POST', `/ads/${camp.body.id}/review`, OWNER, {
    status: 'approved',
  });
  check(
    'platform owner approves campaign',
    [200, 201].includes(approveCamp.status),
    approveCamp.status,
  );
  const activeGuest = await req('GET', '/ads/active?limit=100', null);
  const campGuest = findAd(activeGuest.body, camp.body.id);
  check(
    'approved campaign serving on homepage/active for guest',
    !!campGuest,
    activeGuest.status,
  );
  check(
    'guest sees no contact phone (null + contactVisible false, raw payload clean)',
    !!campGuest &&
      campGuest.contactPhone === null &&
      campGuest.contactVisible === false &&
      !JSON.stringify(campGuest).includes(vendorUser.phone),
    campGuest && campGuest.contactPhone,
  );
  check(
    'guest payload has no receipt/payment internals',
    !!campGuest &&
      !('receiptNumber' in campGuest) &&
      !('paidAmount' in campGuest) &&
      !('createdById' in campGuest),
    '',
  );
  const activeReg = await req('GET', '/ads/active?limit=100', custB.token);
  const campReg = findAd(activeReg.body, camp.body.id);
  check(
    'registered customer sees contact phone',
    !!campReg && campReg.contactPhone === vendorUser.phone,
    campReg && campReg.contactPhone,
  );
  const vendorNotifs = items(
    (await req('GET', '/notifications?limit=100', vendorUser.token)).body,
  );
  check(
    'vendor notified of campaign approval',
    vendorNotifs.some((n) =>
      String(n.titleAr).includes('تمت الموافقة على إعلانك'),
    ),
    vendorNotifs.length,
  );
  const reply = await req('POST', `/ads/${camp.body.id}/reply`, custB.token, {
    message: 'مهتم بالعرض عدائي',
  });
  check(
    'registered reply to serving campaign ok',
    [200, 201].includes(reply.status),
    reply.status,
  );
  const vendorNotifs2 = items(
    (await req('GET', '/notifications?limit=100', vendorUser.token)).body,
  );
  check(
    'advertiser notified of reply with message',
    vendorNotifs2.some(
      (n) =>
        String(n.titleAr).includes('رد جديد على إعلانك') &&
        String(n.bodyAr).includes('مهتم بالعرض'),
    ),
    '',
  );
  const selfReply = await req(
    'POST',
    `/ads/${camp.body.id}/reply`,
    vendorUser.token,
    { message: 'رد على نفسي' },
  );
  check('self-reply blocked 400', selfReply.status === 400, selfReply.status);
  const guestReply = await req('POST', `/ads/${camp.body.id}/reply`, null, {
    message: 'رد ضيف',
  });
  check('guest reply 401', guestReply.status === 401, guestReply.status);

  // ---- duration extension via edit + re-approval ----
  const today = sql(`select current_date::text`);
  sql(
    `update ad_campaigns set "startsAt"=date '${today}'-29, "endsAt"=date '${today}'+1 where id='${camp.body.id}'`,
  );
  const editCamp = await req(
    'PATCH',
    `/ads/${camp.body.id}`,
    vendorUser.token,
    { titleAr: 'إعلان صفحة رئيسية عدائي معدل' },
  );
  check(
    'editing approved campaign returns it to pending re-review',
    editCamp.status === 200 && editCamp.body.status === 'pending',
    `${editCamp.status} ${editCamp.body.status}`,
  );
  const reapprove = await req('POST', `/ads/${camp.body.id}/review`, OWNER, {
    status: 'approved',
  });
  const campWindow = sql(
    `select "startsAt"::text,"endsAt"::text from ad_campaigns where id='${camp.body.id}'`,
  );
  check(
    'DEFECT re-approval after edit must NOT restart/extend paid window',
    [200, 201].includes(reapprove.status) &&
      campWindow === `${addDays(today, -29)}|${addDays(today, 1)}`,
    campWindow,
  );

  // ---- free estate approval, translation, phone, counters ----
  const approveEstate = await req('POST', `/ads/${e1.body.id}/review`, OWNER, {
    status: 'approved',
  });
  check(
    'owner approves free estate listing',
    [200, 201].includes(approveEstate.status),
    approveEstate.status,
  );
  const unifiedGuest = await req('GET', '/ads/unified?limit=100', null);
  const estateGuest = findAd(unifiedGuest.body, e1.body.id);
  check(
    'approved estate in unified classifieds for guest',
    !!estateGuest,
    unifiedGuest.status,
  );
  check(
    'guest estate phone hidden + raw clean',
    !!estateGuest &&
      estateGuest.contactPhone === null &&
      !JSON.stringify(estateGuest).includes(custA.phone),
    '',
  );
  check(
    'translation ar->en title/description present on read',
    !!estateGuest &&
      /Apartment/i.test(String(estateGuest.titleEn || '')) &&
      String(estateGuest.descriptionEn || '').length > 0,
    estateGuest && `${estateGuest.titleEn} / ${estateGuest.descriptionEn}`,
  );
  check(
    'arabic original preserved alongside translation',
    !!estateGuest && String(estateGuest.titleAr).includes('شقة'),
    estateGuest && estateGuest.titleAr,
  );
  const custANotifs = items(
    (await req('GET', '/notifications?limit=100', custA.token)).body,
  );
  check(
    'resident advertiser notified of estate approval',
    custANotifs.some((n) =>
      String(n.titleAr).includes('تمت الموافقة على إعلانك'),
    ),
    custANotifs.length,
  );
  const imp1 = await req('POST', `/ads/${e1.body.id}/impression`, null, {});
  const imp2 = await req('POST', `/ads/${e1.body.id}/impression`, null, {});
  check(
    'guest impression counted once per visitor (dedupe)',
    [200, 201].includes(imp1.status) &&
      imp1.body.impressions === imp2.body.impressions,
    `${imp1.body.impressions}/${imp2.body.impressions}`,
  );

  // ---- images / upload ----
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  );
  async function upload(token, buf, type, name) {
    REQ += 1;
    const fd = new FormData();
    fd.append('kind', 'ad');
    fd.append('file', new Blob([buf], { type }), name);
    const res = await fetch(BASE + '/uploads/photo', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: fd,
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { _raw: text };
    }
    return { status: res.status, body };
  }
  const up = await upload(custA.token, png, 'image/png', 'ad.png');
  const upUrl = up.body.url || up.body.path || up.body.fileUrl;
  check(
    'customer uploads ad image (kind=ad)',
    [200, 201].includes(up.status) && !!upUrl,
    `${up.status} ${JSON.stringify(up.body).slice(0, 160)}`,
  );
  const upGuest = await upload(null, png, 'image/png', 'ad.png');
  check('guest upload 401', upGuest.status === 401, upGuest.status);
  const upFake = await upload(
    custA.token,
    Buffer.from('<html>not image</html>'),
    'image/png',
    'fake.png',
  );
  check(
    'disguised non-image upload rejected 400',
    upFake.status === 400,
    upFake.status,
  );
  if (upUrl) {
    const patchImg = await req('PATCH', `/ads/${e2.body.id}`, custA.token, {
      imageUrl: upUrl,
    });
    check(
      'uploaded image attached to own ad',
      patchImg.status === 200 && patchImg.body.imageUrl === upUrl,
      patchImg.status,
    );
  }
  const badImg = await req('PATCH', `/ads/${e2.body.id}`, custA.token, {
    imageUrl: 'javascript:alert(1)',
  });
  check(
    'javascript: imageUrl rejected 400',
    badImg.status === 400,
    badImg.status,
  );
  const httpImg = await req('PATCH', `/ads/${e2.body.id}`, custA.token, {
    imageUrl: 'http://example.com/x.png',
  });
  check(
    'plain-http imageUrl rejected 400',
    httpImg.status === 400,
    httpImg.status,
  );

  // ---- races: free limit ----
  const racer = await freshUser('متسابق حد مجاني');
  const raceRes = await race(
    Array.from(
      { length: 6 },
      (_, i) => () =>
        req(
          'POST',
          '/ads',
          racer.token,
          estateBody(uniq(`شقة سباق ${i}`), racer.phone),
        ),
    ),
  );
  const wins = raceRes.filter((r) => r.status === 201).length;
  const blocked = raceRes.filter((r) => r.status === 403).length;
  const racerCount = sql(
    `select count(*) from ad_campaigns where "createdById"='${racer.id}' and kind='listing' and status<>'rejected'`,
  );
  check(
    'RACE free limit x6 concurrent: exactly 2 win, rest 403, no 500, DB=2',
    wins === 2 && blocked === 4 && racerCount === '2',
    `${raceRes.map((r) => r.status).join(',')} db=${racerCount}`,
  );

  // ---- races: delete ----
  const delRes = await race(
    Array.from({ length: 6 }, () =>
      req('DELETE', `/ads/${e2.body.id}`, custA.token),
    ),
  );
  const delWins = delRes.filter((r) => r.status === 200).length;
  const delGone = sql(
    `select count(*) from ad_campaigns where id='${e2.body.id}'`,
  );
  check(
    'RACE delete x6 concurrent: one winner, rest 404/409, no 500, row gone',
    delWins === 1 &&
      delRes.every((r) => [200, 404, 409].includes(r.status)) &&
      delGone === '0',
    `${delRes.map((r) => r.status).join(',')} db=${delGone}`,
  );

  // delete+create race at the limit: invariant count<=2, no 500
  const racerAds = sql(
    `select id from ad_campaigns where "createdById"='${racer.id}' limit 1`,
  );
  const mixed = await race([
    () => req('DELETE', `/ads/${racerAds}`, racer.token),
    () =>
      req(
        'POST',
        '/ads',
        racer.token,
        estateBody(uniq('شقة سباق حذف'), racer.phone),
      ),
    () =>
      req(
        'POST',
        '/ads',
        racer.token,
        estateBody(uniq('شقة سباق حذف ٢'), racer.phone),
      ),
  ]);
  const mixedCount = Number(
    sql(
      `select count(*) from ad_campaigns where "createdById"='${racer.id}' and kind='listing' and status<>'rejected'`,
    ),
  );
  check(
    'RACE delete+create at limit: count stays <=2, no 500',
    mixed.every((r) => r.status < 500) && mixedCount <= 2,
    `${mixed.map((r) => r.status).join(',')} db=${mixedCount}`,
  );

  // ---- expiry stops serving ----
  sql(
    `update ad_campaigns set "startsAt"=date '${today}'-40, "endsAt"=date '${today}'-1 where id='${e1.body.id}'`,
  );
  const activeExpired = await req('GET', '/ads/active?limit=100', null);
  check(
    'expired estate no longer serving for guest',
    !findAd(activeExpired.body, e1.body.id),
    '',
  );
  const expiredReply = await req(
    'POST',
    `/ads/${e1.body.id}/reply`,
    custB.token,
    { message: 'لسه متاحة؟' },
  );
  check(
    'reply to expired ad blocked 400',
    expiredReply.status === 400,
    expiredReply.status,
  );
  const expiredImp = await req(
    'POST',
    `/ads/${e1.body.id}/impression`,
    null,
    {},
  );
  check(
    'impression on expired ad blocked 400',
    expiredImp.status === 400,
    expiredImp.status,
  );

  // ---- own delete + paid ledger reversal ----
  const delOwn = await req('DELETE', `/ads/${bEstate.body.id}`, custB.token);
  check('customer deletes own estate ad', delOwn.status === 200, delOwn.status);
  const ledgerBefore = sql(
    `select count(*) from ad_payments where "adId"='${camp.body.id}'`,
  );
  const delCamp = await req('DELETE', `/ads/${camp.body.id}`, OWNER);
  const ledgerAfter = sql(
    `select count(*) from ad_payments where "adId"='${camp.body.id}'`,
  );
  check(
    'owner deletes paid campaign, ledger row reversed',
    delCamp.status === 200 && ledgerBefore === '1' && ledgerAfter === '0',
    `${delCamp.status} ${ledgerBefore}->${ledgerAfter}`,
  );

  const fails = RESULTS.filter((r) => !r[1]);
  console.log(
    `SUMMARY checks=${RESULTS.length} pass=${RESULTS.length - fails.length} fail=${fails.length} http=${REQ} races=${RACES} fails=${fails.map((f) => f[0]).join(' ;; ')}`,
  );
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
