// hosting panel e2e (HTTP, real API over $API_BASE — same pattern as
// test/fix-temppass.e2e-spec.ts). The API must be running on a FRESH
// seeded DB (SEED=true) with NODE_ENV=test AND LOCAL_DEV=true (the
// switch health check accepts loopback mock URLs only with that
// explicit opt-in on a non-production-like env — NODE_ENV=test alone
// is rejected fail-closed; see .github/ci/stack.sh); OWNER_PASSWORD +
// SEED_DEFAULT_PASSWORD required. No RAILWAY_API_TOKEN — status must
// report source 'estimate'.
//
// Pins the hosting-panel contract (Ahmed 2026-12-08 18:21):
//  1. Permission matrix: owner sees everything; hosting.view reads
//     status/providers/switch-status but 403s on payment + switch;
//     hosting.pay reads AND executes; a staff user with neither 403s
//     on every hosting endpoint; no token 401s.
//  2. Status shape: provider railway, $5 credit, used/remaining/
//     percent/burn/projection, source 'estimate', backend health ok.
//  3. Payment initiate records only: 200 with billingUrl,
//     cardRequired true, allowedNow false — NO money moves.
//  4. Switch request: a healthy /health URL records a pending request;
//     an unreachable URL, a URL with a path, and an unknown provider
//     all 400 and record nothing; view-only staff 403.
//  5. Both writes leave audit rows (hosting.payment_requested,
//     hosting.switch_requested) with the actor's name.
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  action: string;
  actorName: string;
  allowedNow: boolean;
  backendHealth: ApiBody;
  billingUrl: string;
  cardRequired: boolean;
  creditLimitUsd: number;
  current: boolean;
  currentProvider: string;
  dailyBurnUsd: number;
  details: ApiBody;
  freeNoteAr: string;
  healthOk: boolean;
  id: string;
  length: number;
  messageAr: string;
  newBaseUrl: string;
  noteAr: string;
  pending: ApiBody;
  percentUsed: number;
  phone: string;
  plan: string;
  planPriceUsd: number;
  provider: string;
  providers: ApiBody[];
  remainingUsd: number;
  resourceType: string;
  source: string;
  status: string;
  token: string;
  tokenConnected: boolean;
  usedUsd: number;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';

jest.setTimeout(60000);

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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let seq = 0;
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
}

async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

async function userIdByPhone(admin: string, phone: string): Promise<string> {
  const users = await req('GET', '/admin/users', admin);
  expect(users.status).toBe(200);
  const row = ((users.body as unknown as ApiBody[]) ?? []).find(
    (u) => u.phone === phone,
  )!;
  expect(row?.id).toBeTruthy();
  return row.id;
}

async function loginPhone(phone: string, password: string) {
  return req('POST', '/auth/login', undefined, { phone, password });
}

/** Fresh activated customer with a custom role holding `permissions`. */
async function makeStaff(
  admin: string,
  permissions: string[],
): Promise<string> {
  const role = await req('POST', '/admin/roles', admin, {
    name: `role-hosting-probe-${Date.now()}-${seq++}`,
    permissions,
    description: 'hosting panel probe role',
  });
  expect([200, 201]).toContain(role.status);
  const roleId = role.body.id;
  expect(roleId).toBeTruthy();
  const phone = freshPhone();
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'InitPass123',
    fullName: 'موظف اختبار استضافة أول',
  });
  expect(reg.status).toBe(201);
  const id = await userIdByPhone(admin, phone);
  const act = await req('POST', `/admin/users/${id}/activate`, admin, {});
  expect([200, 201]).toContain(act.status);
  const asg = await req('POST', `/admin/users/${id}/assign-role`, admin, {
    customRoleId: roleId,
  });
  expect([200, 201]).toContain(asg.status);
  const login = await loginPhone(phone, 'InitPass123');
  expect([200, 201]).toContain(login.status);
  return login.body.token;
}

describe('hosting panel — permission matrix + status', () => {
  let admin = '';
  let viewer = '';
  let payer = '';
  let plain = '';

  beforeAll(async () => {
    admin = await ownerToken();
    viewer = await makeStaff(admin, ['hosting.view']);
    payer = await makeStaff(admin, ['hosting.pay']);
    plain = await makeStaff(admin, ['orders.view']);
  });

  it('H-1 owner reads status: $5 credit, estimate source, healthy backend', async () => {
    const { status, body } = await req('GET', '/admin/hosting/status', admin);
    expect(status).toBe(200);
    expect(body.provider).toBe('railway');
    expect(body.creditLimitUsd).toBe(5);
    expect(typeof body.usedUsd).toBe('number');
    expect(typeof body.remainingUsd).toBe('number');
    expect(typeof body.percentUsed).toBe('number');
    expect(typeof body.dailyBurnUsd).toBe('number');
    expect(body.source).toBe('estimate');
    expect(body.tokenConnected).toBe(false);
    expect(body.backendHealth.status).toBe('ok');
    expect(Number(body.remainingUsd)).toBeGreaterThanOrEqual(0);
    expect(Number(body.percentUsed)).toBeGreaterThanOrEqual(0);
    expect(Number(body.percentUsed)).toBeLessThanOrEqual(100);
  });

  it('H-2 owner lists providers: railway/render/zeabur, railway current', async () => {
    const { status, body } = await req(
      'GET',
      '/admin/hosting/providers',
      admin,
    );
    expect(status).toBe(200);
    expect(body.currentProvider).toBe('railway');
    const providers = body.providers;
    expect(providers.map((p) => p.id)).toEqual(['railway', 'render', 'zeabur']);
    expect(providers.find((p) => p.id === 'railway')?.current).toBe(true);
    for (const p of providers) expect(p.freeNoteAr.length).toBeGreaterThan(10);
  });

  it('H-3 switch status starts empty (no pending request)', async () => {
    const { status, body } = await req(
      'GET',
      '/admin/hosting/switch/status',
      admin,
    );
    expect(status).toBe(200);
    expect(body.pending).toBeNull();
  });

  it('H-4 no token means 401 on status', async () => {
    const { status } = await req('GET', '/admin/hosting/status');
    expect(status).toBe(401);
  });

  it('H-5 hosting.view reads status + providers, but 403s on payment + switch', async () => {
    const st = await req('GET', '/admin/hosting/status', viewer);
    expect(st.status).toBe(200);
    const pr = await req('GET', '/admin/hosting/providers', viewer);
    expect(pr.status).toBe(200);
    const sw = await req('GET', '/admin/hosting/switch/status', viewer);
    expect(sw.status).toBe(200);
    const pay = await req(
      'POST',
      '/admin/hosting/payment/initiate',
      viewer,
      {},
    );
    expect(pay.status).toBe(403);
    const swReq = await req('POST', '/admin/hosting/switch/request', viewer, {
      provider: 'render',
      newBaseUrl: 'http://127.0.0.1:9',
    });
    expect(swReq.status).toBe(403);
  });

  it('H-6 hosting.pay reads everything (status 200)', async () => {
    const st = await req('GET', '/admin/hosting/status', payer);
    expect(st.status).toBe(200);
    const sw = await req('GET', '/admin/hosting/switch/status', payer);
    expect(sw.status).toBe(200);
  });

  it('H-7 a staff user with neither hosting code 403s on every hosting endpoint', async () => {
    for (const [method, path, payload] of [
      ['GET', '/admin/hosting/status', undefined],
      ['GET', '/admin/hosting/providers', undefined],
      ['GET', '/admin/hosting/switch/status', undefined],
      ['POST', '/admin/hosting/payment/initiate', {}],
      [
        'POST',
        '/admin/hosting/switch/request',
        { provider: 'render', newBaseUrl: 'http://127.0.0.1:9' },
      ],
    ] as const) {
      const r = await req(method, path, plain, payload);
      expect(r.status).toBe(403);
    }
  });
});

describe('hosting panel — payment initiate + switch request', () => {
  let admin = '';
  let payer = '';
  let viewer = '';
  let mockPort = 0;
  let mockServer: http.Server | null = null;

  beforeAll(async () => {
    admin = await ownerToken();
    payer = await makeStaff(admin, ['hosting.pay']);
    viewer = await makeStaff(admin, ['hosting.view']);
    // Mock «new backend»: answers /health like the real API.
    mockServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ status: 'ok', db: 'postgresql', commit: 'mock' }),
      );
    });
    await new Promise<void>((resolve) => {
      mockServer!.listen(0, '127.0.0.1', () => {
        mockPort = (mockServer!.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (mockServer)
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
  });

  it('H-8 payment initiate records only: billing URL, card required, nothing paid', async () => {
    // Granted hosting.pay prepares/reads only — legacy high
    // execution is the Platform Owner alone.
    const denied = await req(
      'POST',
      '/admin/hosting/payment/initiate',
      payer,
      {},
    );
    expect(denied.status).toBe(403);
    const { status, body } = await req(
      'POST',
      '/admin/hosting/payment/initiate',
      admin,
      {},
    );
    expect([200, 201]).toContain(status);
    expect(body.plan).toBe('hobby');
    expect(body.planPriceUsd).toBe(5);
    expect(String(body.billingUrl)).toContain('railway.com');
    expect(body.cardRequired).toBe(true);
    expect(body.allowedNow).toBe(false);
    expect(typeof body.messageAr).toBe('string');
  });

  it('H-9 healthy new-backend URL records a pending switch request', async () => {
    const url = `http://127.0.0.1:${mockPort}`;
    const { status, body } = await req(
      'POST',
      '/admin/hosting/switch/request',
      admin,
      {
        provider: 'render',
        newBaseUrl: url,
      },
    );
    if (status === 400 && JSON.stringify(body).includes('رابطًا عامًا')) {
      // SSRF guard rejected the loopback mock: the backend under
      // test was booted without LOCAL_DEV=true (NODE_ENV=test alone
      // does NOT open the loopback allowance — fail closed by
      // design). Boot it like .github/ci/stack.sh:
      // NODE_ENV=test LOCAL_DEV=true.
      throw new Error(
        'hosting e2e harness misconfigured: backend needs LOCAL_DEV=true ' +
          '(with NODE_ENV=test, non-production-like) for the loopback mock; ' +
          `got 400 ${JSON.stringify(body)}`,
      );
    }
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    expect(body.provider).toBe('render');
    expect(body.newBaseUrl).toBe(url);
    expect(body.healthOk).toBe(true);
    expect(typeof body.noteAr).toBe('string');
    const after = await req('GET', '/admin/hosting/switch/status', admin);
    expect(after.status).toBe(200);
    const pending = after.body.pending;
    expect(pending).toBeTruthy();
    expect(pending.provider).toBe('render');
    expect(pending.newBaseUrl).toBe(url);
  });

  it('H-10 unreachable new-backend URL 400s and records nothing', async () => {
    const { status, body } = await req(
      'POST',
      '/admin/hosting/switch/request',
      admin,
      {
        provider: 'zeabur',
        newBaseUrl: 'http://127.0.0.1:9',
      },
    );
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toContain('NEW_BACKEND_HEALTH_CHECK_FAILED');
    // The healthy pending request from H-9 is untouched.
    const after = await req('GET', '/admin/hosting/switch/status', admin);
    const pending = after.body.pending;
    expect(pending.provider).toBe('render');
  });

  it('H-11 URL with a path and unknown provider both 400', async () => {
    const withPath = await req('POST', '/admin/hosting/switch/request', admin, {
      provider: 'render',
      newBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
    });
    expect(withPath.status).toBe(400);
    const badProvider = await req(
      'POST',
      '/admin/hosting/switch/request',
      admin,
      {
        provider: 'fly.io',
        newBaseUrl: `http://127.0.0.1:${mockPort}`,
      },
    );
    expect(badProvider.status).toBe(400);
  });

  it('H-12 view-only staff cannot request a switch (403)', async () => {
    const { status } = await req(
      'POST',
      '/admin/hosting/switch/request',
      viewer,
      {
        provider: 'render',
        newBaseUrl: `http://127.0.0.1:${mockPort}`,
      },
    );
    expect(status).toBe(403);
  });

  it('H-13 both writes leave audit rows with the actor', async () => {
    const { status, body } = await req('GET', '/admin/audit-log', admin);
    expect(status).toBe(200);
    const rows = body as unknown as ApiBody[];
    const actions = rows.map((r) => r.action);
    expect(actions).toContain('hosting.payment_requested');
    expect(actions).toContain('hosting.switch_requested');
    const payRow = rows.find((r) => r.action === 'hosting.payment_requested')!;
    expect(payRow.resourceType).toBe('hosting');
    expect(payRow.actorName).toBeTruthy();
    const swRow = rows.find((r) => r.action === 'hosting.switch_requested')!;
    expect(swRow.details.provider).toBe('render');
  });
});
