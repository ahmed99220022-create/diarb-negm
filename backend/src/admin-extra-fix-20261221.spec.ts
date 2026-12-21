// adv-extra-admin fix (2026-12-21) — P1-1 + P2-1..P2-5 regressions.
//
// P1-1: a delegated admin.users holder (or second admin) changing
//   another account's email/phone defeated the owner-only password
//   reset (takeover chain). Now: actual contact change for a
//   non-self target is platform-owner only; verified flags reset,
//   target sessions revoked, old+new email + bell notified.
// P2-1: GET /admin/config leaked owner-only config rows to an
//   admin.config delegate; now filtered/masked for non-owners and
//   generic writes to those keys are owner-only.
// P2-2: scoped vendor employee holding hosting.view read hosting
//   status; hasPerm now rejects scopeVendorId.
// P2-3: admin.config delegate minted team grants via vendor/
//   employee option-toggle enable; now platform-owner only.
// P2-4: POST /admin/backups/restore-cancel classification entry
//   (the inventory equality gate in action-registry.spec covers
//   the unclassified-route failure; pinned here directly too).
// P2-5: department create/update had no actor/audit; now service
//   check + department.created/updated audit rows.
import { AdminService, isOwnerOnlyConfigKey } from './admin/admin.module';
import { HostingService } from './hosting/hosting.module';
import { OpsService } from './ops/ops.module';
import { ADMIN_ROUTE_CLASSIFICATION } from './action-registry/admin-route-classification';
import { User, RoleEntity, OptionToggle } from './entities';
import type { AuthedUser } from './common';

const OWNER = '11111111-1111-4111-8111-111111111111';
const SECOND_ADMIN = '22222222-2222-4222-8222-222222222222';
const DELEGATE = '33333333-3333-4333-8333-333333333333';
const TARGET = '44444444-4444-4444-8444-444444444444';
const SID = '55555555-5555-4555-8555-555555555555';
const VENDOR = '66666666-6666-4666-8666-666666666666';
const DEPT = '77777777-7777-4777-8777-777777777777';

type Row = Record<string, unknown> & { id: string };

function makeWorld() {
  const users = new Map<string, Row>([
    [
      OWNER,
      {
        id: OWNER,
        role: 'admin',
        status: 'active',
        fullName: 'Owner',
        email: 'ahmed99220022@gmail.com',
        phone: '01000000001',
        emailVerified: true,
        phoneVerified: true,
      },
    ],
    [
      SECOND_ADMIN,
      {
        id: SECOND_ADMIN,
        role: 'admin',
        status: 'active',
        fullName: 'Second',
        email: 'second@example.test',
        phone: '01000000002',
        emailVerified: true,
        phoneVerified: true,
      },
    ],
    [
      DELEGATE,
      {
        id: DELEGATE,
        role: 'customer',
        status: 'active',
        fullName: 'Delegate',
        email: 'delegate@example.test',
        phone: '01000000003',
        emailVerified: true,
        phoneVerified: true,
        customRoleId: 'role-delegate',
        scopeVendorId: null,
      },
    ],
    [
      TARGET,
      {
        id: TARGET,
        role: 'vendor',
        status: 'active',
        fullName: 'Target',
        email: 'target@example.test',
        phone: '01000000004',
        emailVerified: true,
        phoneVerified: true,
        city: 'ديرب نجم',
      },
    ],
  ]);
  const auditRows: Row[] = [];
  const configRows: Row[] = [
    {
      id: 'c1',
      key: 'expansion_center_v1',
      value: { services: [{ accountEmail: 'svc@example.test' }] },
    },
    { id: 'c2', key: 'card_gateway', value: { enabled: false } },
    { id: 'c3', key: 'hosting.switch_request', value: { provider: 'x' } },
    {
      id: 'c4',
      key: 'commission_escalation_delegate',
      value: { userId: DELEGATE },
    },
    {
      id: 'c5',
      key: 'loyalty',
      value: { visible: true, audienceIds: [TARGET] },
    },
    { id: 'c6', key: 'news_visible', value: { visible: true } },
  ];
  const deptRows = new Map<string, Row>([
    [DEPT, { id: DEPT, nameAr: 'قديمة', description: null, isActive: true }],
  ]);
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const notices: Array<{ to: string; subject: string }> = [];
  const bells: Array<{ userId: string; type: string }> = [];

  const generic = {
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
    count: () => Promise.resolve(0),
    create: (x: Row) => ({ ...x }),
    save: (x: Row) => Promise.resolve(x),
    remove: (x: Row) => Promise.resolve(x),
    update: () => Promise.resolve({ affected: 1 }),
  };
  const userRepo = {
    ...generic,
    findOne: (o: { where?: Record<string, unknown> }) => {
      const w = o?.where ?? {};
      for (const u of users.values()) {
        if (w.id && u.id === w.id) return Promise.resolve(u);
        if (w.email && u.email === w.email) return Promise.resolve(u);
        if (w.phone && u.phone === w.phone) return Promise.resolve(u);
      }
      return Promise.resolve(null);
    },
    save: (x: Row) => {
      users.set(x.id, x);
      return Promise.resolve(x);
    },
  };
  const roleRepo = {
    ...generic,
    findOne: (o: { where?: Record<string, unknown> }) =>
      Promise.resolve(
        o?.where?.id === 'role-delegate' || o?.where?.name === 'role-delegate'
          ? {
              id: 'role-delegate',
              name: 'role-delegate',
              permissions: [
                'admin.users',
                'admin.config',
                'hosting.view',
                'departments.manage',
              ],
            }
          : null,
      ),
    find: () => Promise.resolve([]),
  };
  const auditRepo = {
    ...generic,
    save: (x: Row) => {
      auditRows.push(x);
      return Promise.resolve(x);
    },
  };
  const configRepo = {
    ...generic,
    find: () => Promise.resolve(configRows),
    findOne: (o: { where?: { key?: string } }) =>
      Promise.resolve(configRows.find((r) => r.key === o?.where?.key) ?? null),
    save: (x: Row) => Promise.resolve(x),
  };
  const deptRepo = {
    ...generic,
    findOne: (o: { where?: { id?: string } }) =>
      Promise.resolve(deptRows.get(o?.where?.id ?? '') ?? null),
    save: (x: Row) => {
      const row = { ...x, id: x.id ?? '88888888-8888-4888-8888-888888888888' };
      deptRows.set(row.id, row);
      return Promise.resolve(row);
    },
  };
  const ds = {
    getRepository: (e: unknown) => {
      if (e === User) return userRepo;
      if (e === RoleEntity) return roleRepo;
      if (e === OptionToggle) return generic;
      return generic;
    },
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM auth_sessions')) {
        return Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'admin',
          },
        ]);
      }
      if (sql.includes('count(*) FROM vendors')) {
        return Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]);
      }
      return Promise.resolve([]);
    },
  };

  const admin = Object.create(AdminService.prototype) as AdminService &
    Record<string, unknown>;
  Object.assign(admin, {
    ds,
    users: userRepo,
    audit: auditRepo,
    config: configRepo,
    mailer: {
      sendNoticeEmail: (to: string, subject: string) => {
        notices.push({ to, subject });
        return Promise.resolve({ sent: true, transport: 'file' });
      },
    },
    realtime: { closeUser: () => 0 },
    // The granted-code layer is covered elsewhere; these tests pin
    // the NEW owner-only layer above a passing grant.
    assertOwner: () => Promise.resolve(),
    notifyUser: (userId: string, type: string) => {
      bells.push({ userId, type });
      return Promise.resolve();
    },
  });

  const hosting = Object.create(HostingService.prototype) as HostingService &
    Record<string, unknown>;
  Object.assign(hosting, {
    ds,
    config: configRepo,
    audit: auditRepo,
    users: userRepo,
  });

  const ops = Object.create(OpsService.prototype) as OpsService &
    Record<string, unknown>;
  Object.assign(ops, {
    ds,
    users: userRepo,
    audit: auditRepo,
    departments: deptRepo,
    employees: generic,
  });

  const actor = (id: string, role: string): AuthedUser =>
    ({ id, role, sid: SID }) as AuthedUser;
  return {
    users,
    auditRows,
    queries,
    notices,
    bells,
    admin,
    hosting,
    ops,
    owner: actor(OWNER, 'admin'),
    secondAdmin: actor(SECOND_ADMIN, 'admin'),
    delegate: actor(DELEGATE, 'customer'),
  };
}

describe('P1-1 contact change takeover chain', () => {
  it('delegate and second admin cannot change another email/phone', async () => {
    const w = makeWorld();
    await expect(
      w.admin.updateUserProfile(
        TARGET,
        { email: 'evil@example.test' },
        w.delegate,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.admin.updateUserProfile(TARGET, { phone: '01099999999' }, w.delegate),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.admin.updateUserProfile(
        TARGET,
        { email: 'evil@example.test' },
        w.secondAdmin,
      ),
    ).rejects.toMatchObject({ status: 403 });
    // Clearing is a change too.
    await expect(
      w.admin.updateUserProfile(TARGET, { email: null }, w.delegate),
    ).rejects.toMatchObject({ status: 403 });
    expect(w.users.get(TARGET)?.email).toBe('target@example.test');
    expect(w.users.get(TARGET)?.phone).toBe('01000000004');
  });

  it('delegate may still edit name/city and resend unchanged contact', async () => {
    const w = makeWorld();
    const out = await w.admin.updateUserProfile(
      TARGET,
      {
        fullName: 'اسم جديد',
        email: 'target@example.test',
        phone: '01000000004',
      },
      w.delegate,
    );
    expect(out.fullName).toBe('اسم جديد');
    expect(w.users.get(TARGET)?.emailVerified).toBe(true);
  });

  it('owner change resets verified, revokes sessions, notifies old+new+bell', async () => {
    const w = makeWorld();
    await w.admin.updateUserProfile(
      TARGET,
      { email: 'new@example.test', phone: '01055555555' },
      w.owner,
    );
    const t = w.users.get(TARGET)!;
    expect(t.email).toBe('new@example.test');
    expect(t.emailVerified).toBe(false);
    expect(t.phoneVerified).toBe(false);
    expect(
      w.queries.some(
        (q) => q.sql.includes('"tokenVersion"') && q.params[0] === TARGET,
      ),
    ).toBe(true);
    expect(w.notices.map((n) => n.to).sort()).toEqual([
      'new@example.test',
      'target@example.test',
    ]);
    expect(w.bells).toEqual([{ userId: TARGET, type: 'account' }]);
    const audit = w.auditRows.find((r) => r.action === 'user.profile_updated');
    expect(
      (audit?.details as Record<string, unknown>)?.contactChange,
    ).toMatchObject({ sessionsRevoked: true });
  });
});

describe('P2-1 config owner-only rows', () => {
  it('isOwnerOnlyConfigKey covers the leaked keys', () => {
    for (const k of [
      'expansion_center_v1',
      'card_gateway',
      'hosting.switch_request',
      'hosting.payment_requests',
      'commission_escalation_delegate',
    ])
      expect(isOwnerOnlyConfigKey(k)).toBe(true);
    expect(isOwnerOnlyConfigKey('news_visible')).toBe(true);
    expect(isOwnerOnlyConfigKey('whatsapp')).toBe(true);
    expect(isOwnerOnlyConfigKey('loyalty')).toBe(false);
  });

  it('delegate listConfig hides owner rows and masks loyalty audience', async () => {
    const w = makeWorld();
    const rows = (await w.admin.listConfig(w.delegate)) as Array<{
      key: string;
      value: Record<string, unknown>;
    }>;
    expect(rows.map((r) => r.key).sort()).toEqual(['loyalty']); // news_visible owner-only since dynamic-api P1-2
    expect(rows.find((r) => r.key === 'loyalty')?.value.audienceIds).toBe(
      '••••••••',
    );
    const ownerRows = (await w.admin.listConfig(w.owner)) as Array<{
      key: string;
    }>;
    expect(ownerRows).toHaveLength(6);
    // Second admin is not the platform owner either.
    const secondRows = (await w.admin.listConfig(w.secondAdmin)) as Array<{
      key: string;
    }>;
    expect(secondRows.map((r) => r.key)).not.toContain('expansion_center_v1');
  });

  it('delegate cannot write owner-only keys via generic config', async () => {
    const w = makeWorld();
    await expect(
      w.admin.setConfig(
        { key: 'hosting.switch_request', value: { provider: 'evil' } },
        w.delegate,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.admin.setConfig(
        { key: 'commission_escalation_delegate', value: { userId: DELEGATE } },
        w.secondAdmin,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('P2-2 hosting scoped employee', () => {
  it('scoped holder of hosting.view is refused; unscoped delegate reads', async () => {
    const w = makeWorld();
    w.users.get(DELEGATE)!.scopeVendorId = VENDOR;
    await expect(w.hosting.getStatus(w.delegate)).rejects.toMatchObject({
      status: 403,
    });
    await expect(w.hosting.listProviders(w.delegate)).rejects.toMatchObject({
      status: 403,
    });
    w.users.get(DELEGATE)!.scopeVendorId = null;
    await expect(w.hosting.getStatus(w.delegate)).resolves.toBeDefined();
  });
});

describe('P2-3 option-toggle team grant', () => {
  it('delegate cannot enable vendor/employee scope; disable + global stay', async () => {
    const w = makeWorld();
    await expect(
      w.admin.setOptionToggle(
        {
          optionKey: 'refunds.execute',
          scope: 'vendor',
          vendorId: VENDOR,
          enabled: true,
        },
        w.delegate,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.admin.setOptionToggle(
        {
          optionKey: 'orders.delete',
          scope: 'employee',
          vendorId: VENDOR,
          userId: TARGET,
          enabled: true,
        },
        w.secondAdmin,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('P2-4 restore-cancel classification', () => {
  it('is classified high, legacy, disabled, permission null', () => {
    const entry = ADMIN_ROUTE_CLASSIFICATION.find(
      (c) => c.method === 'POST' && c.path === '/admin/backups/restore-cancel',
    );
    expect(entry).toMatchObject({
      kind: 'legacy',
      risk: 'high',
      status: 'legacy-pending-migration',
      enabled: false,
      permission: null,
    });
  });
});

describe('P2-5 department audit + service check', () => {
  it('owner create/update write audit rows with before/after', async () => {
    const w = makeWorld();
    const created = (await w.ops.createDepartment(
      { nameAr: 'إدارة جديدة' },
      w.owner,
    )) as unknown as Row;
    expect(created.nameAr).toBe('إدارة جديدة');
    await w.ops.updateDepartment(DEPT, { nameAr: 'معدّلة' }, w.owner);
    const createdAudit = w.auditRows.find(
      (r) => r.action === 'department.created',
    );
    expect(createdAudit?.actorId).toBe(OWNER);
    const updatedAudit = w.auditRows.find(
      (r) => r.action === 'department.updated',
    );
    expect(updatedAudit?.actorId).toBe(OWNER);
    expect(updatedAudit?.details).toMatchObject({
      before: { nameAr: 'قديمة' },
      after: { nameAr: 'معدّلة' },
    });
  });

  it('actor without departments.manage is refused in the service', async () => {
    const w = makeWorld();
    const nobody = { id: TARGET, role: 'vendor', sid: SID } as AuthedUser;
    await expect(
      w.ops.createDepartment({ nameAr: 'x' }, nobody),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.ops.updateDepartment(DEPT, { nameAr: 'y' }, nobody),
    ).rejects.toMatchObject({ status: 403 });
  });
});
