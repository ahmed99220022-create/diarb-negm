// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  Client: string;
  DateTimeFormat: string;
  b: ApiBody;
  body: ApiBody;
  booking: ApiBody;
  categoryId: string;
  code: string;
  createdAt: string;
  date: string;
  delegationId: string;
  details: ApiBody;
  emergencyDelegation: ApiBody;
  emergencyRecovery: ApiBody;
  expiresAt: string;
  grantedAt: string;
  id: string;
  length: number;
  nameAr: string;
  options: ApiBody[];
  permissions: string;
  phone: string;
  resourceId: string;
  resourceIds: ApiBody[];
  resourceScopes: ApiBody[];
  resources: ApiBody[];
  revokedAt: string;
  startTime: string;
  status: string;
  substitutes: ApiBody[];
  token: string;
  type: string;
  value: string;
  vendorId: string;
  window: ApiBody;
  windowId: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// Emergency delegation (R6): owner grants a resource-scoped,
// max-72h delegation; delegate manages ONLY scheduling grants inside
// scope; self-delegation / never-exceeds / direct-API 403 / instant
// revoke on the same token / 72h expiry (timestamp-manipulated) /
// audit for grant+apply+revoke+expire and proposal accept+reject+
// expire; original booking fixed until customer consent.
// Real HTTP against a locally booted seeded API + DATABASE_URL for
// timestamp manipulation only. Seed users: clinic owner 01000000005,
// delegate 01000000012, target 01000000010, plain employee
// 01000000006, customer 01000000011, platform admin 01000000000.
const BASE = process.env.API_BASE || 'http://localhost:3000';
// pg ships no types in this repo; this is the slice of its client API
// the spec actually uses.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
}) => PgClient;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: PgClientCtor };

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
async function login(phone: string, pw?: string): Promise<string> {
  const password = pw || process.env.SEED_DEFAULT_PASSWORD;
  if (!password) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
function cairoDatePlus(days: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + days * 86400000));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
async function dbQuery(sql: string, params: unknown[]) {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL env var is required for timestamp manipulation',
    );
  }
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

describe('emergency delegation (R6)', () => {
  let owner: string;
  let delegate: string;
  let target: string;
  let plain: string;
  let customer: string;
  let admin: string;
  let clinicId: string;
  let docA: ApiBody;
  let docB: ApiBody;
  let delegateMemberId: string;
  let targetMemberId: string;
  let plainMemberId: string;

  const inviteAccept = async (
    name: string,
    phone: string,
    token: string,
    permissions: string[],
    resourceScopes: Record<string, string[]>,
  ) => {
    const invite = await req('POST', `/vendors/${clinicId}/team`, owner, {
      name,
      phone,
      role: 'receptionist',
      permissions,
      resourceScopes,
    });
    expect([200, 201]).toContain(invite.status);
    const mine = await req('GET', '/team-invitations/mine', token);
    const inv = must(
      (mine.body as unknown as ApiBody[]).find(
        (x) => x.vendorId === clinicId && x.status === 'pending',
      ),
      'inv',
    );
    expect(inv).toBeTruthy();
    const accept = await req(
      'POST',
      `/team-invitations/${inv.id}/accept`,
      token,
      {},
    );
    expect([200, 201]).toContain(accept.status);
  };
  const ownerTeam = async () => {
    const r = await req('GET', `/vendors/${clinicId}/team`, owner);
    expect(r.status).toBe(200);
    return r.body as unknown as ApiBody[];
  };
  const auditActions = async (action: string) => {
    const r = await req(
      'GET',
      `/admin/audit-log?action=${encodeURIComponent(action)}&limit=100`,
      admin,
    );
    expect(r.status).toBe(200);
    return r.body as unknown as ApiBody[];
  };

  beforeAll(async () => {
    owner = await login('01000000005');
    delegate = await login('01000000012');
    target = await login('01000000010');
    plain = await login('01000000006');
    customer = await login('01000000011');
    admin = await login(
      '01000000000',
      process.env.OWNER_PASSWORD || process.env.SEED_DEFAULT_PASSWORD,
    );
    const resources = await req('GET', '/resources?type=doctor', customer);
    docA =
      (resources.body as unknown as ApiBody[]).find(
        (r) => r.nameAr === 'د. أحمد — أطفال',
      ) ?? (resources.body as unknown as ApiBody[])[0];
    clinicId = docA.vendorId;
    const vendors = await req('GET', '/vendors', customer);
    const clinic = must(
      (vendors.body as unknown as ApiBody[]).find((v) => v.id === clinicId),
      'clinic',
    );
    const created = await req('POST', `/resources/vendor/${clinicId}`, owner, {
      categoryId: clinic.categoryId,
      type: 'doctor',
      nameAr: 'د. تفويض — عيادة اختبار R6',
      pricePerUnit: 180,
      workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      workingDays: [0, 1, 2, 3, 4, 5, 6],
    });
    expect([200, 201]).toContain(created.status);
    docB = created.body;
    await req('PATCH', `/resources/${docA.id}`, owner, {
      workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      workingDays: [0, 1, 2, 3, 4, 5, 6],
      daysOff: [],
      disabledSlots: [],
    });
    await inviteAccept(
      'صاحب نشاط 4',
      '01000000012',
      delegate,
      ['bookings.view', 'bookings.reschedule'],
      { 'bookings.view': [docA.id], 'bookings.reschedule': [docA.id] },
    );
    await inviteAccept(
      'صاحب نشاط 2',
      '01000000010',
      target,
      ['bookings.view', 'payments.view'],
      { 'bookings.view': [docA.id], 'payments.view': [docB.id] },
    );
    await inviteAccept(
      'صاحب ملعب النجوم',
      '01000000006',
      plain,
      ['bookings.view'],
      { 'bookings.view': [docA.id] },
    );
    const team = await ownerTeam();
    delegateMemberId = must(team.find((m) => m.phone === '01000000012')).id;
    targetMemberId = must(team.find((m) => m.phone === '01000000010')).id;
    plainMemberId = must(team.find((m) => m.phone === '01000000006')).id;
  });

  it('plain employee: direct API edits/audit are refused, sees own row only', async () => {
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${clinicId}/team/${plainMemberId}`,
          plain,
          { permissions: ['bookings.view', 'payments.view'] },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${clinicId}/team/${targetMemberId}`,
          plain,
          { permissions: ['bookings.view'] },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${clinicId}/team/${plainMemberId}`,
          plain,
          {
            emergencyDelegation: { resourceIds: [docA.id], durationHours: 72 },
          },
        )
      ).status,
    ).toBe(403);
    // No vendor_team.manage -> the team list itself is 403 direct.
    const list = await req('GET', `/vendors/${clinicId}/team`, plain);
    expect(list.status).toBe(403);
    expect(
      (await req('GET', `/vendors/${clinicId}/team/permission-options`, plain))
        .status,
    ).toBe(403);
    expect((await req('GET', '/admin/audit-log', plain)).status).toBe(403);
    const patchAudit = await req(
      'PATCH',
      '/admin/audit-log/whatever',
      plain,
      {},
    );
    expect([403, 404, 405]).toContain(patchAudit.status);
    expect(
      (await req('DELETE', '/admin/audit-log/whatever', plain)).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('owner grant: >72h refused, 72h scoped grant applies immediately', async () => {
    const tooLong = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${delegateMemberId}`,
      owner,
      { emergencyDelegation: { resourceIds: [docA.id], durationHours: 73 } },
    );
    expect(tooLong.status).toBe(400);
    const star = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${delegateMemberId}`,
      owner,
      { emergencyDelegation: { resourceIds: ['*'], durationHours: 72 } },
    );
    expect(star.status).toBe(400);
    const grant = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${delegateMemberId}`,
      owner,
      { emergencyDelegation: { resourceIds: [docA.id], durationHours: 72 } },
    );
    expect(grant.status).toBe(200);
    const d = grant.body.emergencyDelegation;
    expect(d.resourceIds).toEqual([docA.id]);
    const ttlH = (Date.parse(d.expiresAt) - Date.parse(d.grantedAt)) / 3600000;
    expect(ttlH).toBeGreaterThan(71.9);
    expect(ttlH).toBeLessThanOrEqual(72);
    // Team-extra P1-1: nothing is planted in the stored row — the
    // delegation record itself grants effectively (<=72h, named
    // resources) and ends exactly at expiry/revoke.
    expect(grant.body.permissions).not.toContain('vendor_team.manage');
    expect(grant.body.effectivePermissions).toContain('vendor_team.manage');
    expect(grant.body.effectivePermissions).toContain('bookings.cancel');
    expect(
      (grant.body.effectiveResourceScopes as Record<string, unknown>)[
        'bookings.cancel'
      ],
    ).toEqual([docA.id]);
    const granted = await auditActions('emergency_delegation.granted');
    expect(granted.some((a) => a.details?.delegationId === d.id)).toBe(true);
  });

  it('delegate sees scope only: redacted team + filtered catalogue', async () => {
    const list = await req('GET', `/vendors/${clinicId}/team`, delegate);
    expect(list.status).toBe(200);
    const rows = list.body as unknown as ApiBody[];
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const t = must(
      rows.find((m) => m.id === targetMemberId),
      't',
    );
    expect(t.phone).toBeNull();
    expect(t.permissions).not.toContain('payments.view');
    expect(t.resourceScopes['payments.view']).toBeUndefined();
    const opts = await req(
      'GET',
      `/vendors/${clinicId}/team/permission-options`,
      delegate,
    );
    expect(opts.status).toBe(200);
    expect(opts.body.resources.map((r: ApiBody) => r.id)).toEqual([docA.id]);
    expect(opts.body.options.map((o: ApiBody) => o.code).sort()).toEqual([
      'bookings.cancel',
      'bookings.reschedule',
      'bookings.view',
    ]);
  });

  it('delegate edits target scheduling inside scope; money grant preserved', async () => {
    const r = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${targetMemberId}`,
      delegate,
      {
        permissions: [
          'bookings.view',
          'bookings.reschedule',
          'bookings.cancel',
        ],
        resourceScopes: {
          'bookings.view': [docA.id],
          'bookings.reschedule': [docA.id],
          'bookings.cancel': [docA.id],
        },
      },
    );
    expect(r.status).toBe(200);
    const t = must(
      (await ownerTeam()).find((m) => m.id === targetMemberId),
      't',
    );
    expect(t.permissions).toContain('payments.view');
    expect(t.resourceScopes['payments.view']).toEqual([docB.id]);
    expect(t.permissions).toContain('bookings.cancel');
    const applied = await auditActions('emergency_delegation.applied');
    expect(applied.length).toBeGreaterThanOrEqual(1);
  });

  it('never exceeds: money, minting delegate, out-of-scope, *, self, role, remove', async () => {
    const patch = (mid: string, body: unknown) =>
      req('PATCH', `/vendors/${clinicId}/team/${mid}`, delegate, body);
    expect(
      (
        await patch(plainMemberId, {
          permissions: ['bookings.view', 'payments.view'],
          resourceScopes: {
            'bookings.view': [docA.id],
            'payments.view': [docA.id],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await patch(plainMemberId, {
          permissions: ['bookings.view', 'vendor_team.manage'],
          resourceScopes: { 'bookings.view': [docA.id] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await patch(plainMemberId, {
          permissions: ['bookings.create'],
          resourceScopes: { 'bookings.create': [docA.id] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await patch(plainMemberId, {
          permissions: ['bookings.view'],
          resourceScopes: { 'bookings.view': [docB.id] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await patch(plainMemberId, {
          permissions: ['bookings.view'],
          resourceScopes: { 'bookings.view': ['*'] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await patch(delegateMemberId, {
          permissions: [
            'bookings.view',
            'bookings.reschedule',
            'bookings.cancel',
            'vendor_team.manage',
          ],
          resourceScopes: { 'bookings.view': [docA.id] },
        })
      ).status,
    ).toBe(403);
    expect((await patch(targetMemberId, { status: 'inactive' })).status).toBe(
      403,
    );
    expect((await patch(targetMemberId, { role: 'manager' })).status).toBe(403);
    expect(
      (
        await patch(targetMemberId, {
          emergencyDelegation: { resourceIds: [docA.id], durationHours: 72 },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'DELETE',
          `/vendors/${clinicId}/team/${plainMemberId}`,
          delegate,
        )
      ).status,
    ).toBe(403);
    // Emergency absence outside delegation scope: direct API 403,
    // and no absence window is created on the out-of-scope resource
    // (P1 2026-12-23: this returned 201 and created the window via
    // the activity-wide employee fallback in assertEmergencyActor).
    const D = cairoDatePlus(70);
    expect(
      (
        await req('POST', `/resources/${docB.id}/emergency-absence`, delegate, {
          startsAt: `${D}T08:00:00.000Z`,
          endsAt: `${D}T11:00:00.000Z`,
          reason: 'بره النطاق',
        })
      ).status,
    ).toBe(403);
    const after = await req('GET', `/resources/${docB.id}`, owner);
    expect(after.status).toBe(200);
    const windows = (after.body.absenceWindows ?? []) as unknown as ApiBody[];
    expect(windows.some((w) => String(w.startsAt).startsWith(D))).toBe(false);
  });

  it('proposals need customer consent; original fixed; accept audited', async () => {
    const D = cairoDatePlus(50);
    const book = await req('POST', '/bookings', customer, {
      resourceId: docA.id,
      date: D,
      startTime: '11:00',
      hoursCount: 1,
      paymentMethod: 'orange_cash',
      patientName: 'مريض اختبار تفويض طارئ',
      patientPhone: '01000000011',
    });
    expect([200, 201]).toContain(book.status);
    const b = book.body;
    const absence = await req(
      'POST',
      `/resources/${docA.id}/emergency-absence`,
      delegate,
      {
        startsAt: `${D}T08:00:00.000Z`,
        endsAt: `${D}T11:00:00.000Z`,
        reason: 'ظرف طارئ',
      },
    );
    expect([200, 201]).toContain(absence.status);
    const after = await req('GET', `/bookings/${b.id}`, customer);
    expect(after.status).toBe(200);
    // Original booking untouched until the customer accepts.
    expect(String(after.body.date).slice(0, 10)).toBe(D);
    expect(after.body.startTime).toBe('11:00');
    expect(after.body.resourceId).toBe(docA.id);
    // emergencyRecovery internals are vendor/owner-scoped in the
    // booking presenter (Depths P1-3); the customer sees the proposal
    // via my-bookings. Read the state as the clinic owner here.
    const asOwner = await req('GET', `/bookings/${b.id}`, owner);
    expect(asOwner.status).toBe(200);
    const rec = asOwner.body.emergencyRecovery;
    expect(rec).toBeTruthy();
    expect(rec.expiresAt).toBeTruthy();
    const ttlH =
      (Date.parse(rec.expiresAt) - Date.parse(rec.createdAt)) / 3600000;
    expect(ttlH).toBeGreaterThan(71.9);
    expect(ttlH).toBeLessThanOrEqual(72);
    expect(rec.substitutes.map((x: ApiBody) => x.resourceId)).toContain(
      docB.id,
    );
    const choice = await req(
      'POST',
      `/bookings/${b.id}/emergency-choice`,
      customer,
      {
        choice: 'substitute',
        resourceId: docB.id,
        date: D,
        startTime: '11:00',
      },
    );
    expect([200, 201]).toContain(choice.status);
    expect(choice.body.booking.resourceId).toBe(docB.id);
    const choices = await auditActions('booking.emergency_choice');
    expect(choices.some((a) => a.resourceId === b.id)).toBe(true);
    await req('POST', `/resources/${docA.id}/emergency-absence`, owner, {
      clearWindowId: absence.body.window.id,
    });
  });

  it('customer reject (cancel+refund) audited; expired proposal 409 + audited, waitlist still open', async () => {
    const mk = async (days: number) => {
      const D = cairoDatePlus(days);
      const book = await req('POST', '/bookings', customer, {
        resourceId: docA.id,
        date: D,
        startTime: '12:00',
        hoursCount: 1,
        paymentMethod: 'orange_cash',
        patientName: 'مريض اختبار تفويض طارئ',
        patientPhone: '01000000011',
      });
      expect([200, 201]).toContain(book.status);
      const absence = await req(
        'POST',
        `/resources/${docA.id}/emergency-absence`,
        delegate,
        {
          startsAt: `${D}T09:00:00.000Z`,
          endsAt: `${D}T12:00:00.000Z`,
          reason: 'ظرف طارئ',
        },
      );
      expect([200, 201]).toContain(absence.status);
      return { D, b: book.body, windowId: absence.body.window.id };
    };
    const rej = await mk(51);
    const cancel = await req(
      'POST',
      `/bookings/${rej.b.id}/emergency-choice`,
      customer,
      { choice: 'cancel_refund' },
    );
    expect([200, 201]).toContain(cancel.status);
    const rejected = await auditActions('booking.emergency_rejected');
    expect(rejected.some((a) => a.resourceId === rej.b.id)).toBe(true);
    await req('POST', `/resources/${docA.id}/emergency-absence`, owner, {
      clearWindowId: rej.windowId,
    });

    const exp = await mk(52);
    // Age the proposal past 72h by timestamp manipulation.
    await dbQuery(
      `UPDATE bookings SET "emergencyRecovery" = jsonb_set(
         "emergencyRecovery", '{expiresAt}', to_jsonb($1::text))
       WHERE id = $2`,
      [new Date(Date.now() - 3600000).toISOString(), exp.b.id],
    );
    const stale = await req(
      'POST',
      `/bookings/${exp.b.id}/emergency-choice`,
      customer,
      {
        choice: 'substitute',
        resourceId: docB.id,
        date: exp.D,
        startTime: '12:00',
      },
    );
    expect(stale.status).toBe(409);
    const still = await req('GET', `/bookings/${exp.b.id}`, customer);
    expect(still.body.resourceId).toBe(docA.id);
    expect(still.body.startTime).toBe('12:00');
    const expiredAudits = await auditActions(
      'booking.emergency_proposal_expired',
    );
    expect(expiredAudits.some((a) => a.resourceId === exp.b.id)).toBe(true);
    const wait = await req(
      'POST',
      `/bookings/${exp.b.id}/emergency-choice`,
      customer,
      { choice: 'waitlist' },
    );
    expect([200, 201]).toContain(wait.status);
    await req('POST', `/resources/${docA.id}/emergency-absence`, owner, {
      clearWindowId: exp.windowId,
    });
  });

  it('revoke is immediate on the same token; re-grant starts immediately', async () => {
    const revoke = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${delegateMemberId}`,
      owner,
      { emergencyDelegation: null },
    );
    expect(revoke.status).toBe(200);
    expect(revoke.body.emergencyDelegation.revokedAt).toBeTruthy();
    // Same delegate token, no re-login:
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${clinicId}/team/${targetMemberId}`,
          delegate,
          {
            permissions: ['bookings.view'],
            resourceScopes: { 'bookings.view': [docA.id] },
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'GET',
          `/vendors/${clinicId}/team/permission-options`,
          delegate,
        )
      ).status,
    ).toBe(403);
    const revoked = await auditActions('emergency_delegation.revoked');
    expect(revoked.length).toBeGreaterThanOrEqual(1);
    const regrant = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${delegateMemberId}`,
      owner,
      { emergencyDelegation: { resourceIds: [docA.id], durationHours: 72 } },
    );
    expect(regrant.status).toBe(200);
    const ok = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${targetMemberId}`,
      delegate,
      {
        permissions: ['bookings.view', 'bookings.reschedule'],
        resourceScopes: {
          'bookings.view': [docA.id],
          'bookings.reschedule': [docA.id],
        },
      },
    );
    expect(ok.status).toBe(200);
  });

  it('delegation expiry at 72h (timestamp-manipulated) stops same token + audited once', async () => {
    const team = await ownerTeam();
    const d = must(
      team.find((m) => m.id === delegateMemberId),
    ).emergencyDelegation;
    expect(d?.id).toBeTruthy();
    const past = new Date(Date.now() - 3600000);
    const grantedPast = new Date(past.getTime() - 72 * 3600000);
    await dbQuery(
      `UPDATE vendor_team_members SET "emergencyDelegation" =
         "emergencyDelegation" || jsonb_build_object(
           'grantedAt', $1::text, 'expiresAt', $2::text)
       WHERE id = $3`,
      [grantedPast.toISOString(), past.toISOString(), delegateMemberId],
    );
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${clinicId}/team/${targetMemberId}`,
          delegate,
          {
            permissions: ['bookings.view'],
            resourceScopes: { 'bookings.view': [docA.id] },
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'GET',
          `/vendors/${clinicId}/team/permission-options`,
          delegate,
        )
      ).status,
    ).toBe(403);
    const expired = await auditActions('emergency_delegation.expired');
    expect(
      expired.filter((a) => a.details?.delegationId === d.id),
    ).toHaveLength(1);
  });

  it('P1-B: former delegate loses GET team (403) after ownership transfer', async () => {
    // Fresh active delegation from the current owner.
    const regrant = await req(
      'PATCH',
      `/vendors/${clinicId}/team/${delegateMemberId}`,
      owner,
      { emergencyDelegation: { resourceIds: [docA.id], durationHours: 72 } },
    );
    expect(regrant.status).toBe(200);
    expect(
      (await req('GET', `/vendors/${clinicId}/team`, delegate)).status,
    ).toBe(200);
    const ownerMe = await req('GET', '/auth/me', owner);
    const customerMe = await req('GET', '/auth/me', customer);
    expect(ownerMe.body.id).toBeTruthy();
    expect(customerMe.body.id).toBeTruthy();
    try {
      // Ownership transfer: the delegation was granted by the
      // PREVIOUS owner, so it dies immediately — listTeam must
      // 403, not 200 with the delegate's own row.
      await dbQuery('UPDATE vendors SET "ownerId" = $1 WHERE id = $2', [
        customerMe.body.id,
        clinicId,
      ]);
      expect(
        (await req('GET', `/vendors/${clinicId}/team`, delegate)).status,
      ).toBe(403);
    } finally {
      await dbQuery('UPDATE vendors SET "ownerId" = $1 WHERE id = $2', [
        ownerMe.body.id,
        clinicId,
      ]);
    }
    // Restored owner: the same delegation is live again.
    expect(
      (await req('GET', `/vendors/${clinicId}/team`, delegate)).status,
    ).toBe(200);
  });
});
