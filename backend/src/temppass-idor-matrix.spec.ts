// tempPassword IDOR matrix (2026-12-22, synthetic, no DB) — every
// role tries to ISSUE a temporary password for another user, for
// himself, and for the platform owner, on every issuance surface:
//   POST /admin/users/:id/reset-password      (AdminService)
//   POST /admin/employees/:id/temp-password   (OpsService)
//   POST /admin/employees/:id/reset-password  (OpsService, set-only)
//   POST /admin/employees/with-user           (new-account temp)
// Design under test (م4 current code, decision NOT changed here):
// credential issuance is platform-owner ONLY (DB admin + owner
// email, re-read per call) + step-up; a granted admin.users /
// employees.manage, the '*' wildcard, a second admin, a scoped
// merchant employee, or a JWT role claim must never issue one.
// Layers pinned separately so a hole in one cannot hide behind
// another: (1) LegacyHighOwnerInterceptor (HTTP), (2) the service
// gate each handler actually calls (source pin + guard matrix),
// (3) hierarchy ceiling + self-dealing for target selection.
import { readFileSync } from 'fs';
import { join } from 'path';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import {
  assertCanActOnUser,
  assertNotSelfDealing,
  assertOwnerOrGranted,
  assertPlatformOwnerOnly,
  platformOwnerEmail,
} from './rbac';
import {
  LegacyHighOwnerInterceptor,
  legacyOwnerOnlyRouteFor,
} from './action-registry/legacy-high-owner.interceptor';
import { ADMIN_ROUTE_CLASSIFICATION } from './action-registry/admin-route-classification';

// ---------- synthetic in-memory DataSource ----------
type Row = Record<string, unknown>;
const OWNER_EMAIL = platformOwnerEmail();
const uid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const users: Row[] = [
  {
    id: uid(1),
    role: 'admin',
    email: OWNER_EMAIL,
    fullName: 'owner',
    status: 'active',
  },
  {
    id: uid(2),
    role: 'admin',
    email: 'admin2@synthetic.test',
    fullName: 'admin2',
    status: 'active',
  },
  {
    id: uid(3),
    role: 'customer',
    email: 'staff-au@synthetic.test',
    fullName: 'staffAdminUsers',
    status: 'active',
    customRoleId: uid(101),
  },
  {
    id: uid(4),
    role: 'customer',
    email: 'staff-em@synthetic.test',
    fullName: 'staffEmpManage',
    status: 'active',
    customRoleId: uid(102),
  },
  {
    id: uid(5),
    role: 'customer',
    email: 'staff-wild@synthetic.test',
    fullName: 'staffWildcard',
    status: 'active',
    customRoleId: uid(103),
  },
  {
    id: uid(6),
    role: 'customer',
    email: 'staff-scoped@synthetic.test',
    fullName: 'staffScoped',
    status: 'active',
    customRoleId: uid(101),
    scopeVendorId: uid(201),
  },
  {
    id: uid(7),
    role: 'customer',
    email: 'emp-plain@synthetic.test',
    fullName: 'employeePlain',
    status: 'active',
  },
  {
    id: uid(8),
    role: 'customer',
    email: 'customer@synthetic.test',
    fullName: 'customer',
    status: 'active',
  },
  {
    id: uid(9),
    role: 'vendor',
    email: 'vendor@synthetic.test',
    fullName: 'vendor',
    status: 'active',
  },
  {
    id: uid(10),
    role: 'courier',
    email: 'courier@synthetic.test',
    fullName: 'courier',
    status: 'active',
  },
  {
    id: uid(11),
    role: 'customer',
    email: OWNER_EMAIL,
    fullName: 'ownerEmailCustomerSpoof',
    status: 'active',
  },
  {
    id: uid(12),
    role: 'customer',
    email: 'staff-susp@synthetic.test',
    fullName: 'suspendedStaff',
    status: 'active',
    customRoleId: uid(101),
  },
  {
    id: uid(13),
    role: 'customer',
    email: 'higher@synthetic.test',
    fullName: 'higherStaff',
    status: 'active',
    customRoleId: uid(104),
  },
  {
    id: uid(14),
    role: 'customer',
    email: 'manager@synthetic.test',
    fullName: 'manager',
    status: 'active',
  },
  {
    id: uid(15),
    role: 'customer',
    email: 'sub@synthetic.test',
    fullName: 'subordinateStaff',
    status: 'active',
    customRoleId: uid(101),
  },
];
const roles: Row[] = [
  {
    id: uid(101),
    name: 'syn-admin-users',
    permissions: ['admin.users', 'employees.manage'],
  },
  { id: uid(102), name: 'syn-emp-manage', permissions: ['employees.manage'] },
  {
    id: uid(103),
    name: 'syn-wildcard',
    permissions: ['*', 'admin.users', 'employees.manage'],
  },
  {
    id: uid(104),
    name: 'syn-higher',
    permissions: [
      'admin.users',
      'employees.manage',
      'admin.roles',
      'admin.audit',
    ],
  },
];
const employees: Row[] = [
  { id: uid(301), userId: uid(7), accountStatus: 'active', managerId: null },
  {
    id: uid(302),
    userId: uid(12),
    accountStatus: 'suspended',
    managerId: null,
  },
  { id: uid(303), userId: uid(14), accountStatus: 'active', managerId: null },
  {
    id: uid(304),
    userId: uid(15),
    accountStatus: 'active',
    managerId: uid(303),
  },
  { id: uid(305), userId: uid(13), accountStatus: 'active', managerId: null },
  // employee row linked to the OWNER account (the takeover shape)
  { id: uid(306), userId: uid(1), accountStatus: 'active', managerId: null },
];
const tables: Record<string, Row[]> = {
  User: users,
  RoleEntity: roles,
  Employee: employees,
  Vendor: [{ id: uid(201), ownerId: uid(9), status: 'approved' }],
  Courier: [{ id: uid(401), userId: uid(10), status: 'approved' }],
  VendorTeamMember: [],
  OptionToggle: [],
  AuditLog: [],
};
function matchWhere(row: Row, where: unknown): boolean {
  if (Array.isArray(where)) return where.some((w) => matchWhere(row, w));
  if (!where || typeof where !== 'object') return true;
  return Object.entries(where as Row).every(([k, v]) => {
    const op = v as { _type?: string; _value?: unknown[] } | null;
    if (op && typeof op === 'object' && op._type === 'in')
      return (op._value ?? []).includes(row[k]);
    return row[k] === v;
  });
}
function repoFor(name: string) {
  const rows = tables[name] ?? [];
  return {
    findOne: (o?: { where?: unknown }) =>
      Promise.resolve(rows.find((r) => matchWhere(r, o?.where)) ?? null),
    find: (o?: { where?: unknown }) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, o?.where))),
    count: (o?: { where?: unknown }) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, o?.where)).length),
    create: (x: Row) => x,
    save: (x: Row) => {
      rows.push(x);
      return Promise.resolve(x);
    },
  };
}
const ds = {
  getRepository: (entity: { name: string }) => repoFor(entity.name),
} as unknown as DataSource;

const asUser = (id: string, claimRole?: string): AuthedUser =>
  ({ id, sub: id, role: claimRole ?? 'customer' }) as AuthedUser;
const ACTORS: Array<{ name: string; user: AuthedUser | null }> = [
  { name: 'owner', user: asUser(uid(1), 'admin') },
  { name: 'admin2(second admin)', user: asUser(uid(2), 'admin') },
  { name: 'staff+admin.users+employees.manage', user: asUser(uid(3)) },
  { name: 'staff+employees.manage', user: asUser(uid(4)) },
  { name: 'staff+wildcard-custom-role', user: asUser(uid(5)) },
  { name: 'scoped-merchant-staff+admin.users', user: asUser(uid(6)) },
  { name: 'employee-plain', user: asUser(uid(7)) },
  { name: 'customer', user: asUser(uid(8)) },
  { name: 'vendor', user: asUser(uid(9), 'vendor') },
  { name: 'courier', user: asUser(uid(10), 'courier') },
  { name: 'owner-email-but-customer-role', user: asUser(uid(11)) },
  { name: 'suspended-staff+admin.users', user: asUser(uid(12)) },
  { name: 'jwt-claims-admin-db-customer', user: asUser(uid(8), 'admin') },
  { name: 'unknown-id', user: asUser(uid(999)) },
  { name: 'guest(no user)', user: null },
];
const ROUTES = [
  '/admin/users/:id/reset-password',
  '/admin/employees/:id/temp-password',
  '/admin/employees/:id/reset-password',
];
const TARGETS = [
  { name: 'other-plain', userId: uid(8), employeeId: uid(301) },
  { name: 'owner', userId: uid(1), employeeId: uid(306) },
  { name: 'admin2', userId: uid(2), employeeId: uid(301) },
  { name: 'higher-staff', userId: uid(13), employeeId: uid(305) },
];

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ALLOW';
  } catch (e) {
    const s = (e as { status?: number }).status;
    return `DENY${s ? `(${s})` : ''}`;
  }
}

describe('temppass IDOR matrix — HTTP layer (LegacyHighOwnerInterceptor)', () => {
  it('classification: all 3 issuance routes are legacy high (owner-only execution)', () => {
    for (const path of ROUTES) {
      const c = ADMIN_ROUTE_CLASSIFICATION.find(
        (x) => x.method === 'POST' && x.path === path,
      );
      expect(c).toBeDefined();
      expect(c?.kind).toBe('legacy');
      expect(c?.risk).toBe('high');
    }
  });

  it('every actor x route x target(other/owner/admin2/higher/self): only owner passes', async () => {
    const interceptor = new LegacyHighOwnerInterceptor(ds);
    const results: string[] = [];
    for (const actor of ACTORS) {
      for (const route of ROUTES) {
        const targets = [
          ...TARGETS,
          {
            name: 'self',
            userId: actor.user?.id ?? uid(8),
            employeeId: uid(301),
          },
        ];
        for (const t of targets) {
          const id = route.includes('/users/') ? t.userId : t.employeeId;
          const path = route.replace(':id', id);
          let handled = false;
          const ctx = {
            switchToHttp: () => ({
              getRequest: () => ({
                method: 'POST',
                path,
                url: path,
                ip: '127.0.0.1',
                user: actor.user ?? undefined,
              }),
            }),
          };
          const next = {
            handle: () => {
              handled = true;
              return { subscribe: () => undefined };
            },
          };
          const res = await outcome(
            interceptor.intercept(ctx as never, next as never),
          );
          const verdict = handled ? 'ALLOW' : res;
          results.push(`${actor.name} -> ${route} [${t.name}] = ${verdict}`);
          if (actor.name === 'owner') expect(verdict).toBe('ALLOW');
          else expect(verdict).toBe('DENY(403)');
        }
      }
    }
    // Literal matrix for the evidence log.
    console.log(results.join('\n'));
    expect(results.length).toBe(ACTORS.length * ROUTES.length * 5);
  });

  it('path-spelling variants still match the owner-only inventory', () => {
    const id = uid(8);
    const variants = [
      `/admin/users/${id}/reset-password`,
      `/ADMIN/USERS/${id}/RESET-PASSWORD`,
      `/admin/users/${id}/reset-password/`,
      `//admin//users//${id}//reset-password`,
      `/admin/users/${id}/reset-password;x=1`,
      `/admin/./users/${id}/reset-password`,
      `/admin/x/../users/${id}/reset-password`,
      `/admin%2Fusers%2F${id}%2Freset-password`,
      `\\admin\\users\\${id}\\reset-password`,
      `/admin/employees/${uid(301)}/temp-password`,
      `/ADMIN/EMPLOYEES/${uid(301)}/TEMP-PASSWORD`,
    ];
    for (const v of variants) {
      const m = legacyOwnerOnlyRouteFor('POST', v);
      console.log(
        `variant ${v} -> ${m ? `${m.method} ${m.path}` : 'NO-MATCH'}`,
      );
      expect(m).toBeDefined();
    }
    // Wrong method / sibling read routes are not issuance routes.
    expect(
      legacyOwnerOnlyRouteFor('GET', `/admin/users/${id}/reset-password`),
    ).toBeUndefined();
  });
});

describe('temppass IDOR matrix — service gate layer', () => {
  it('assertPlatformOwnerOnly (ops temp/reset + create-with-user gate): only owner', async () => {
    for (const actor of ACTORS) {
      const res = actor.user
        ? await outcome(assertPlatformOwnerOnly(ds, actor.user))
        : 'DENY(no-user)';
      console.log(`ownerOnly ${actor.name} = ${res}`);
      if (actor.name === 'owner') expect(res).toBe('ALLOW');
      else expect(res.startsWith('DENY')).toBe(true);
    }
  });

  it('assertOwnerOrGranted([admin.users]) — the OLD admin-reset service gate, for the record', async () => {
    // This documents why the service layer must not rely on the
    // interceptor alone: a named grant / second admin passes THIS
    // gate. resetUserPassword must therefore call the owner-only
    // gate itself (pinned below), like the ops handlers do.
    const seen: Record<string, string> = {};
    for (const actor of ACTORS) {
      if (!actor.user) continue;
      seen[actor.name] = await outcome(
        assertOwnerOrGranted(ds, actor.user, ['admin.users']),
      );
    }
    console.log(JSON.stringify(seen, null, 1));
    expect(seen['owner']).toBe('ALLOW');
    expect(seen['customer'].startsWith('DENY')).toBe(true);
    expect(seen['vendor'].startsWith('DENY')).toBe(true);
    expect(seen['courier'].startsWith('DENY')).toBe(true);
    expect(seen['employee-plain'].startsWith('DENY')).toBe(true);
    expect(seen['owner-email-but-customer-role'].startsWith('DENY')).toBe(true);
    expect(seen['jwt-claims-admin-db-customer'].startsWith('DENY')).toBe(true);
    expect(seen['suspended-staff+admin.users'].startsWith('DENY')).toBe(true);
    expect(seen['scoped-merchant-staff+admin.users'].startsWith('DENY')).toBe(
      true,
    );
  });

  it('source pin: every issuance handler calls the owner-only gate + step-up itself', () => {
    const admin = readFileSync(
      join(__dirname, 'admin', 'admin.module.ts'),
      'utf8',
    );
    const ops = readFileSync(join(__dirname, 'ops', 'ops.module.ts'), 'utf8');
    const slice = (src: string, start: string, len = 1400) => {
      const i = src.indexOf(start);
      expect(i).toBeGreaterThan(-1);
      return src.slice(i, i + len);
    };
    const resetUser = slice(admin, 'async resetUserPassword(');
    console.log(
      'resetUserPassword gate lines:',
      resetUser
        .split('\n')
        .filter((l) => /assert|stepUp/i.test(l))
        .join(' | '),
    );
    expect(resetUser).toContain('assertPlatformOwnerOnly');
    expect(resetUser).toContain('assertStepUpFor');
    expect(resetUser).not.toContain("assertOwner(admin, 'admin.users')");
    for (const fn of [
      'async tempPasswordForEmployee(',
      'async resetEmployeePassword(',
    ]) {
      const body = slice(ops, fn);
      expect(body).toContain('assertPlatformOwnerOnly');
      expect(body).toContain('assertStepUpFor');
    }
    // New-account issuance (createEmployeeWithUser): owner-only
    // before makeTempPassword is reached for a fresh login account.
    const createIdx = ops.indexOf(
      'await assertPlatformOwnerOnly(this.ds, user);\n    const tempPassword = this.makeTempPassword();',
    );
    expect(createIdx).toBeGreaterThan(-1);
  });
});

describe('temppass IDOR matrix — ceiling + self-dealing (target selection)', () => {
  it('delegate/admin2/owner vs plain/self/owner/admin2/higher/manager', async () => {
    const cases: Array<{
      actor: string;
      actorId: string;
      target: string;
      targetId: string;
      expectAllow: boolean;
    }> = [
      // staff+admin.users (uid3): ceiling layer alone
      {
        actor: 'staff',
        actorId: uid(3),
        target: 'plain',
        targetId: uid(8),
        expectAllow: true,
      },
      {
        actor: 'staff',
        actorId: uid(3),
        target: 'owner',
        targetId: uid(1),
        expectAllow: false,
      },
      {
        actor: 'staff',
        actorId: uid(3),
        target: 'admin2',
        targetId: uid(2),
        expectAllow: false,
      },
      {
        actor: 'staff',
        actorId: uid(3),
        target: 'higher',
        targetId: uid(13),
        expectAllow: false,
      },
      {
        actor: 'staff',
        actorId: uid(15),
        target: 'manager',
        targetId: uid(14),
        expectAllow: false,
      },
      // second admin
      {
        actor: 'admin2',
        actorId: uid(2),
        target: 'plain',
        targetId: uid(8),
        expectAllow: true,
      },
      {
        actor: 'admin2',
        actorId: uid(2),
        target: 'owner',
        targetId: uid(1),
        expectAllow: false,
      },
      {
        actor: 'admin2',
        actorId: uid(2),
        target: 'admin2-peer(self-id)',
        targetId: uid(2),
        expectAllow: true,
      },
      // owner: anyone, incl. himself (intended; logs himself out)
      {
        actor: 'owner',
        actorId: uid(1),
        target: 'plain',
        targetId: uid(8),
        expectAllow: true,
      },
      {
        actor: 'owner',
        actorId: uid(1),
        target: 'admin2',
        targetId: uid(2),
        expectAllow: true,
      },
      {
        actor: 'owner',
        actorId: uid(1),
        target: 'self',
        targetId: uid(1),
        expectAllow: true,
      },
    ];
    for (const c of cases) {
      const actor = asUser(c.actorId);
      const ceiling = await outcome(assertCanActOnUser(ds, actor, c.targetId));
      const selfDeal = await outcome(
        assertNotSelfDealing(ds, actor, c.targetId),
      );
      console.log(
        `ceiling ${c.actor}->${c.target} = ${ceiling}; selfDealing = ${selfDeal}`,
      );
      expect(ceiling === 'ALLOW').toBe(c.expectAllow);
    }
    // Self-issuance through the admin path: non-owner self = denied
    // by self-dealing even where the ceiling alone allows self.
    for (const id of [uid(2), uid(3), uid(4), uid(8)]) {
      const res = await outcome(assertNotSelfDealing(ds, asUser(id), id));
      console.log(`selfDealing self ${id} = ${res}`);
      expect(res.startsWith('DENY')).toBe(true);
    }
    const ownerSelf = await outcome(
      assertNotSelfDealing(ds, asUser(uid(1), 'admin'), uid(1)),
    );
    expect(ownerSelf).toBe('ALLOW');
  });
});
