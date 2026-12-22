// Legacy-delete child-insert race, real DB + real service path
// (2026-12-22). The delete paths lock the parent row FOR UPDATE and
// recount children inside the delete transaction; creators lock the
// parent FOR SHARE inside the insert transaction and re-prove it
// exists (parent-row-lock.ts). Unit fakes cannot prove the lock
// interaction, so this suite races the actual HTTP service paths
// against a real Postgres:
//
//   parent delete  x  child insert
//   roles          x  users.customRoleId        (assign-role)
//   categories     x  vendors.categoryId         (vendor join)
//   departments    x  employees.departmentId     (employee create)
//
// Deterministic interleaving: an external synthetic transaction
// holds the parent row FOR UPDATE (widening the race window), the
// first HTTP request is fired and observed waiting on the row lock
// (pg_locks, granted=false), then the second is fired and observed
// queued behind it, then the holder rolls back. Postgres grants
// conflicting tuple locks in queue order, so the first-fired path
// must win and the loser must refuse cleanly:
//   creator-first: child commits, delete recounts and refuses 4xx;
//   delete-first:  parent commits gone, creator finds no parent
//                  under FOR SHARE and refuses 404.
// Either way: exactly one success, never a 500, and a direct SQL
// orphan count for that parent id stays 0. A final unheld burst
// (both fired at once, no holder) asserts the same invariant
// without prescribing the winner.
//
// Real HTTP against $API_BASE on a fresh seeded synthetic DB;
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env; the lock holder and
// orphan checks use $E2E_DB_URL (or $DATABASE_URL) — the jest-only
// URL run-e2e.sh passes for cross-process suites. Synthetic rows
// only; nothing here touches production.
// pg ships no types in this repo; this is the slice of its client
// API the spec actually uses (same pattern as emergency-delegation).
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: { connectionString?: string }) => PgClient;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: PgClientCtor };
import { lettersOnlyName } from './letters-name';

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(240000);

type Body = Record<string, unknown> & {
  token?: string;
  id?: string;
  code?: string;
};
interface Res {
  status: number;
  body: Body;
}

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<Res> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let body: Body;
  try {
    body = JSON.parse(text) as Body;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uniq = () => `${Date.now()}-${seq++}`;
const freshPhone = () =>
  `015${String(40000000 + Math.floor(Math.random() * 50000000))}`;

function envPw(name: string): string {
  const pw = process.env[name];
  if (!pw) throw new Error(`${name} env var is required`);
  return pw;
}

describe('legacy child-insert race (real DB, service path)', () => {
  let owner = '';
  let db: PgClient;

  beforeAll(async () => {
    const url = process.env.E2E_DB_URL || process.env.DATABASE_URL;
    if (!url)
      throw new Error(
        'E2E_DB_URL (or DATABASE_URL) is required for the lock holder',
      );
    db = new Client({ connectionString: url });
    await db.connect();
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: envPw('OWNER_PASSWORD'),
    });
    expect([200, 201]).toContain(login.status);
    owner = String(login.body.token);
    expect(owner).toBeTruthy();
  });

  afterAll(async () => {
    await db?.end().catch(() => undefined);
  });

  async function freshCustomer(): Promise<{ id: string; token: string }> {
    const phone = freshPhone();
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: envPw('SEED_DEFAULT_PASSWORD'),
      fullName: lettersOnlyName(`عميل سباق ابن ${uniq()}`),
    });
    expect(reg.status).toBe(201);
    const v = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(v.status);
    return { id: String(reg.body.id), token: String(v.body.token) };
  }

  async function lockWaiters(excludePid: number): Promise<number> {
    const r = await db.query(
      'SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid <> $1',
      [excludePid],
    );
    return Number(r.rows[0].n);
  }

  // Hold the parent FOR UPDATE, queue `first` then `second` on the
  // row lock in that order, release, and return both results in
  // firing order. Table names are literals from this file only.
  async function raceQueued(
    table: 'roles' | 'categories' | 'departments',
    parentId: string,
    first: () => Promise<Res>,
    second: () => Promise<Res>,
  ): Promise<[Res, Res]> {
    const holder = new Client({
      connectionString: process.env.E2E_DB_URL || process.env.DATABASE_URL,
    });
    await holder.connect();
    try {
      const pid = Number(
        (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      );
      await holder.query('BEGIN');
      const held = await holder.query(
        `SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`,
        [parentId],
      );
      expect(held.rows.length).toBe(1);
      const baseline = await lockWaiters(pid);
      const track = (p: Promise<Res>, label: string) => {
        const state = { settled: false, res: null as Res | null };
        void p.then((r) => {
          state.settled = true;
          state.res = r;
        });
        return { p, label, state };
      };
      const waitQueued = async (
        t: ReturnType<typeof track>,
        atLeast: number,
      ) => {
        const deadline = Date.now() + 30000;
        for (;;) {
          if ((await lockWaiters(pid)) >= atLeast) return;
          if (t.state.settled)
            throw new Error(
              `${t.label} settled (${t.state.res?.status}) before queueing on the parent row lock: ${JSON.stringify(t.state.res?.body).slice(0, 300)}`,
            );
          if (Date.now() > deadline)
            throw new Error(
              `timed out waiting for ${atLeast} row-lock waiter(s) (${t.label})`,
            );
          await sleep(100);
        }
      };
      const tFirst = track(first(), 'first');
      await waitQueued(tFirst, baseline + 1);
      const tSecond = track(second(), 'second');
      await waitQueued(tSecond, baseline + 2);
      const pFirst = tFirst.p;
      const pSecond = tSecond.p;
      await holder.query('ROLLBACK');
      return await Promise.all([pFirst, pSecond]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end().catch(() => undefined);
    }
  }

  async function orphanCount(
    childTable: string,
    childCol: string,
    parentTable: string,
    parentId: string,
  ): Promise<number> {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM ${childTable} c
        WHERE c."${childCol}" = $1
          AND NOT EXISTS (SELECT 1 FROM ${parentTable} p WHERE p.id::text = c."${childCol}")`,
      [parentId],
    );
    return Number(r.rows[0].n);
  }

  async function parentExists(
    table: string,
    parentId: string,
  ): Promise<boolean> {
    const r = await db.query(`SELECT 1 FROM ${table} WHERE id = $1`, [
      parentId,
    ]);
    return r.rows.length === 1;
  }

  // Exactly one winner, loser a clean 4xx, never a 500.
  function expectOneWinner(winner: Res, loser: Res): void {
    expect(winner.status).toBeLessThan(300);
    expect([400, 404, 409]).toContain(loser.status);
  }

  async function makeRole(): Promise<string> {
    const r = await req('POST', '/admin/roles', owner, {
      name: `race-role-${uniq()}`,
      description: 'child-insert race probe',
      permissions: ['orders.view'],
    });
    expect([200, 201]).toContain(r.status);
    return String(r.body.id);
  }

  it('role delete x assign-role: creator queued first wins, delete recounts and refuses', async () => {
    const roleId = await makeRole();
    const user = await freshCustomer();
    const [assign, del] = await raceQueued(
      'roles',
      roleId,
      () =>
        req('POST', `/admin/users/${user.id}/assign-role`, owner, {
          customRoleId: roleId,
        }),
      () => req('DELETE', `/admin/roles/${roleId}`, owner),
    );
    expectOneWinner(assign, del);
    expect(del.status).toBe(409);
    expect(await parentExists('roles', roleId)).toBe(true);
    expect(await orphanCount('users', 'customRoleId', 'roles', roleId)).toBe(0);
  });

  it('role delete x assign-role: delete queued first wins, assign refuses 404, no orphan holder', async () => {
    const roleId = await makeRole();
    const user = await freshCustomer();
    const [del, assign] = await raceQueued(
      'roles',
      roleId,
      () => req('DELETE', `/admin/roles/${roleId}`, owner),
      () =>
        req('POST', `/admin/users/${user.id}/assign-role`, owner, {
          customRoleId: roleId,
        }),
    );
    expectOneWinner(del, assign);
    expect(assign.status).toBe(404);
    expect(await parentExists('roles', roleId)).toBe(false);
    expect(await orphanCount('users', 'customRoleId', 'roles', roleId)).toBe(0);
    const holders = await db.query(
      'SELECT count(*)::int AS n FROM users WHERE "customRoleId" = $1',
      [roleId],
    );
    expect(Number(holders.rows[0].n)).toBe(0);
  });

  async function makeCategory(): Promise<string> {
    const r = await req('POST', '/categories', owner, {
      nameAr: `قسم سباق ابن ${uniq()}`,
      slug: `race-cat-${uniq()}`,
    });
    expect([200, 201]).toContain(r.status);
    return String(r.body.id);
  }

  it('category delete x vendor join: creator queued first wins, delete recounts and refuses', async () => {
    const catId = await makeCategory();
    const user = await freshCustomer();
    const [join, del] = await raceQueued(
      'categories',
      catId,
      () =>
        req('POST', '/vendors', user.token, {
          nameAr: lettersOnlyName(`نشاط سباق ابن ${uniq()}`),
          categoryId: catId,
          area: 'وسط البلد',
          lat: 30.751545,
          lng: 31.457491,
        }),
      () => req('DELETE', `/categories/${catId}`, owner),
    );
    expectOneWinner(join, del);
    expect(del.status).toBe(409);
    expect(await parentExists('categories', catId)).toBe(true);
    expect(
      await orphanCount('vendors', 'categoryId', 'categories', catId),
    ).toBe(0);
  });

  it('category delete x vendor join: delete queued first wins, join refuses 404, no orphan vendor', async () => {
    const catId = await makeCategory();
    const user = await freshCustomer();
    const [del, join] = await raceQueued(
      'categories',
      catId,
      () => req('DELETE', `/categories/${catId}`, owner),
      () =>
        req('POST', '/vendors', user.token, {
          nameAr: lettersOnlyName(`نشاط سباق ابن ${uniq()}`),
          categoryId: catId,
          area: 'وسط البلد',
          lat: 30.751545,
          lng: 31.457491,
        }),
    );
    expectOneWinner(del, join);
    expect(join.status).toBe(404);
    expect(await parentExists('categories', catId)).toBe(false);
    expect(
      await orphanCount('vendors', 'categoryId', 'categories', catId),
    ).toBe(0);
    const vendors = await db.query(
      'SELECT count(*)::int AS n FROM vendors WHERE "categoryId" = $1',
      [catId],
    );
    expect(Number(vendors.rows[0].n)).toBe(0);
  });

  async function makeDepartment(): Promise<string> {
    const r = await req('POST', '/admin/departments', owner, {
      nameAr: `إدارة سباق ابن ${uniq()}`,
    });
    expect([200, 201]).toContain(r.status);
    return String(r.body.id);
  }

  it('department delete x employee create: creator queued first wins, delete recounts and refuses', async () => {
    const depId = await makeDepartment();
    const user = await freshCustomer();
    const [create, del] = await raceQueued(
      'departments',
      depId,
      () =>
        req('POST', '/admin/employees', owner, {
          userId: user.id,
          jobTitle: 'موظف سباق',
          departmentId: depId,
        }),
      () => req('DELETE', `/admin/departments/${depId}`, owner),
    );
    expectOneWinner(create, del);
    expect(del.status).toBe(400);
    expect(await parentExists('departments', depId)).toBe(true);
    expect(
      await orphanCount('employees', 'departmentId', 'departments', depId),
    ).toBe(0);
  });

  it('department delete x employee create: delete queued first wins, create refuses 404, no orphan employee', async () => {
    const depId = await makeDepartment();
    const user = await freshCustomer();
    const [del, create] = await raceQueued(
      'departments',
      depId,
      () => req('DELETE', `/admin/departments/${depId}`, owner),
      () =>
        req('POST', '/admin/employees', owner, {
          userId: user.id,
          jobTitle: 'موظف سباق',
          departmentId: depId,
        }),
    );
    expectOneWinner(del, create);
    expect(create.status).toBe(404);
    expect(await parentExists('departments', depId)).toBe(false);
    expect(
      await orphanCount('employees', 'departmentId', 'departments', depId),
    ).toBe(0);
    const emps = await db.query(
      'SELECT count(*)::int AS n FROM employees WHERE "departmentId" = $1',
      [depId],
    );
    expect(Number(emps.rows[0].n)).toBe(0);
  });

  it('unheld burst: simultaneous role delete x assign-role never orphans and never 500s', async () => {
    for (let round = 0; round < 8; round++) {
      const roleId = await makeRole();
      const user = await freshCustomer();
      const [del, assign] = await Promise.all([
        req('DELETE', `/admin/roles/${roleId}`, owner),
        req('POST', `/admin/users/${user.id}/assign-role`, owner, {
          customRoleId: roleId,
        }),
      ]);
      const statuses = [del.status, assign.status];
      expect(statuses.filter((s) => s < 300).length).toBe(1);
      expect(statuses.some((s) => s >= 500)).toBe(false);
      expect(await orphanCount('users', 'customRoleId', 'roles', roleId)).toBe(
        0,
      );
      // Winner and final state must agree.
      expect(await parentExists('roles', roleId)).toBe(assign.status < 300);
    }
  });
});
