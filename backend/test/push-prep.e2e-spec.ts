// PUSH-PREP (finish-line slice) — real-device push verification plan hooks.
//
// The plan (~/workspace/diarb-negm-test/finish-line-2026-12-07/push-PLAN.md)
// relies on two hooks that ALREADY exist — this spec locks them in over HTTP:
//   1. subscribed-device test notification: POST /push/test sends ONLY to the
//      caller's own subscriptions (never to another user's device);
//   2. unsubscribe: DELETE /push/subscriptions removes ONLY the caller's row.
// No new hook was added: the owner-to-other-user test send the brief
// mentioned does not exist on purpose (it would be a send-to-real-users
// vector; the plan tests Ahmed's own subscribed device).
//
// Runs against the REAL API over HTTP (same pattern as app.e2e-spec.ts).
// VAPID may or may not be configured in the test backend: the spec reads
// GET /push/vapid-public-key first and branches — unconfigured backends
// assert the 503 push-not-configured behaviour instead of the flow.
// تدقيق أمني 2026-12-12: نقاط نهاية داخلية (127.0.0.1) بقت مرفوضة
// SSRF — الاختبار بيستخدم شكل FCM حقيقي بتوكن وهمي، والإرسال
// بيفشل/يُحذف عند FCM من غير ما يوصل لجهاز حقيقي.
const BASE = process.env.API_BASE || 'http://localhost:3000';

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
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'Push prep test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { token: v.body.token as string };
}

// A syntactically valid FCM-shaped subscription with a fake token —
// the send attempt fails at FCM (404/410 → pruned) or offline.
function deadEndpoint(tag: string) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/push-prep-${tag}`,
    keys: {
      p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbz-8s5X73g',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    userAgent: 'push-prep-e2e',
  };
}

describe('Push prep hooks (PUSH-PREP)', () => {
  // Registration does bcrypt work; under a loaded 1.5-CPU VM the
  // default 5 s jest timeout flakes (the flow test timed out at
  // freshCustomer() in the first full run while asserting nothing).
  jest.setTimeout(60000);
  let configured = false;

  beforeAll(async () => {
    const { status, body } = await req('GET', '/push/vapid-public-key');
    expect(status).toBe(200);
    expect(typeof body.configured).toBe('boolean');
    configured = body.configured === true;
    if (configured) expect(typeof body.publicKey).toBe('string');
  });

  it('push endpoints require auth', async () => {
    for (const [method, path, payload] of [
      ['POST', '/push/subscriptions', deadEndpoint('noauth')],
      [
        'DELETE',
        '/push/subscriptions',
        { endpoint: deadEndpoint('noauth').endpoint },
      ],
      ['GET', '/push/subscriptions', undefined],
      ['POST', '/push/test', {}],
    ] as const) {
      const { status } = await req(method, path, undefined, payload);
      expect(status).toBe(401);
    }
  });

  it('unconfigured backend answers 503 push-not-configured (or the flow runs when configured)', async () => {
    if (configured) return; // covered by the flow tests below
    const { token } = await freshCustomer();
    const sub = await req(
      'POST',
      '/push/subscriptions',
      token,
      deadEndpoint('unconf'),
    );
    expect(sub.status).toBe(503);
    expect(sub.body.code).toBe('push-not-configured');
    const test = await req('POST', '/push/test', token, {});
    expect(test.status).toBe(503);
    expect(test.body.code).toBe('push-not-configured');
  });

  // Full flow — only when VAPID is configured (the runner sets VAPID_*
  // env vars before booting the API; see run-push-prep.sh).
  it('test push reaches only the caller’s device; unsubscribe removes only the caller’s row', async () => {
    if (!configured) return;
    const a = await freshCustomer();
    const b = await freshCustomer();
    const epA = deadEndpoint(`a-${Date.now()}`);
    const epB = deadEndpoint(`b-${Date.now()}`);

    // SSRF: نقطة نهاية داخلية تُرفض 400 حتى مع VAPID مهيأ.
    const ssrf = await req('POST', '/push/subscriptions', a.token, {
      ...epA,
      endpoint: 'https://169.254.169.254/latest/meta-data/',
    });
    expect(ssrf.status).toBe(400);

    // Subscribe both users.
    const subA = await req('POST', '/push/subscriptions', a.token, epA);
    expect([200, 201]).toContain(subA.status);
    expect(subA.body.subscribed).toBe(true);
    const subB = await req('POST', '/push/subscriptions', b.token, epB);
    expect([200, 201]).toContain(subB.status);

    // listMine shows only the caller's own row, without encryption keys.
    const listA = await req('GET', '/push/subscriptions', a.token);
    expect(listA.status).toBe(200);
    expect(Array.isArray(listA.body)).toBe(true);
    expect(listA.body).toHaveLength(1);
    expect(listA.body[0].endpoint).toBe(epA.endpoint);
    expect(listA.body[0]).not.toHaveProperty('p256dh');
    expect(listA.body[0]).not.toHaveProperty('auth');

    // A's test push targets exactly 1 subscription (A's own) — B's
    // device is never sent to. The dead endpoint fails the send, which
    // the service reports instead of crashing (sent 0, failed 1).
    const test = await req('POST', '/push/test', a.token, {});
    expect([200, 201]).toContain(test.status);
    expect(test.body.subscriptions).toBe(1);
    expect(test.body.sent).toBe(0);
    expect(test.body.failed).toBe(1);
    expect(test.body.results[0].endpoint).toBe(epA.endpoint);
    // FCM بيرد 404/410 للتوكن الوهمي فالصف يتحذف (pruned) — أو
    // الشبكة مقفولة فيفشل الإرسال بس. الاتنين مقبولين هنا.
    expect([undefined, true]).toContain(test.body.results[0].pruned);

    // الإرسال التجريبي ممكن يكون حذف صف A (404 من FCM) — أعده
    // عشان خطوات إلغاء الاشتراك تحت تفضل حتمية.
    await req('POST', '/push/subscriptions', a.token, epA);

    // Unsubscribe with the OTHER user's endpoint removes nothing.
    const wrongDel = await req('DELETE', '/push/subscriptions', a.token, {
      endpoint: epB.endpoint,
    });
    expect([200, 201]).toContain(wrongDel.status);
    expect(wrongDel.body.removed).toBe(false);
    const stillThere = await req('GET', '/push/subscriptions', a.token);
    expect(stillThere.body).toHaveLength(1);

    // Unsubscribe with the own endpoint removes it; the test push then
    // reports zero subscriptions (the plan's «لا توجد أجهزة مسجّلة»).
    const del = await req('DELETE', '/push/subscriptions', a.token, {
      endpoint: epA.endpoint,
    });
    expect(del.body.removed).toBe(true);
    const empty = await req('GET', '/push/subscriptions', a.token);
    expect(empty.body).toHaveLength(0);
    const testAfter = await req('POST', '/push/test', a.token, {});
    expect(testAfter.body).toEqual({
      subscriptions: 0,
      sent: 0,
      failed: 0,
      results: [],
    });
  });
});
