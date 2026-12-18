// Role-audit fix round (F27) — activationMethod: an owner vouch (manual
// activation, owner password reset) that newly activates a pending
// account records 'manual'; first activation wins and is never
// overwritten. Unit-level: AdminService with stub repositories
// (no DB, no HTTP).
import { AdminService } from './admin.module';
import { User } from '../entities';

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const TARGET_ID = '00000000-0000-4000-8000-000000000002';

type Row = Record<string, unknown>;

function userRow(over: Row): Row {
  return {
    id: TARGET_ID,
    phone: '01099990002',
    email: 't2@example.com',
    fullName: 'عميل اختبار',
    role: 'customer',
    status: 'active',
    emailVerified: false,
    phoneVerified: false,
    activationMethod: undefined,
    ...over,
  };
}

function adminRow(): Row {
  return {
    id: ADMIN_ID,
    phone: '01000000000',
    email: 'ahmed99220022@gmail.com',
    fullName: 'أحمد — مالك المنصة',
    role: 'admin',
    status: 'active',
    emailVerified: true,
    phoneVerified: true,
  };
}

function makeService(rowsById: Map<string, Row>) {
  const saved: Row[] = [];
  const users = {
    findOne: jest.fn(({ where }: { where: Row }): Promise<Row | null> =>
      Promise.resolve(rowsById.get(where.id as string) ?? null),
    ),
    save: jest.fn((u: Row): Promise<Row> => {
      saved.push({ ...u });
      return Promise.resolve(u);
    }),
    // Security finish-line: resetUserPassword bumps tokenVersion to
    // revoke already-issued tokens.
    increment: jest.fn((): Promise<Record<string, never>> =>
      Promise.resolve({}),
    ),
  };
  const audit = {
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown): Promise<unknown> => Promise.resolve(x)),
  };
  const notifications = {
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown): Promise<unknown> => Promise.resolve(x)),
  };
  // F32: AdminService now takes PushService first and notifyUser writes
  // the bell row through the shared DataSource — stub both.
  const ds = {
    getRepository: jest.fn((e: unknown) =>
      e === User ? users : notifications,
    ),
    // Tier-1 step-up gate (Phase2 track B): fresh admin session row.
    query: jest.fn(() =>
      Promise.resolve([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 3600_000),
        },
      ]),
    ),
  };
  const svc = new AdminService(
    {} as never,
    {} as never,
    users as never,
    {} as never,
    {} as never,
    audit as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    ds as never,
    {} as never,
    {} as never,
  );
  return { svc, saved, notifications };
}

const ADMIN = { id: ADMIN_ID, role: 'admin', sid: 'admin-sid-1' } as never;

describe('F27 — activationMethod recorded by an owner vouch', () => {
  it('activateUser records "manual" for a pending account', async () => {
    const target = userRow({});
    const { svc, saved } = makeService(
      new Map([
        [ADMIN_ID, adminRow()],
        [TARGET_ID, target],
      ]),
    );
    const r = await svc.activateUser(TARGET_ID, ADMIN);
    expect(r.activated).toBe(true);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      emailVerified: true,
      phoneVerified: true,
      activationMethod: 'manual',
    });
  });

  it('activateUser never overwrites an earlier code activation', async () => {
    const target = userRow({ emailVerified: true, activationMethod: 'code' });
    const { svc, saved } = makeService(
      new Map([
        [ADMIN_ID, adminRow()],
        [TARGET_ID, target],
      ]),
    );
    await svc.activateUser(TARGET_ID, ADMIN);
    expect(saved[0]).toMatchObject({ activationMethod: 'code' });
  });

  it('resetUserPassword records "manual" when the reset newly activates a pending account', async () => {
    const target = userRow({});
    const { svc, saved } = makeService(
      new Map([
        [ADMIN_ID, adminRow()],
        [TARGET_ID, target],
      ]),
    );
    const r = await svc.resetUserPassword(TARGET_ID, ADMIN);
    expect(r.activated).toBe(true);
    expect(r.mustChangePassword).toBe(true);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ activationMethod: 'manual' });
  });

  it('resetUserPassword never overwrites an earlier code activation', async () => {
    const target = userRow({ emailVerified: true, activationMethod: 'code' });
    const { svc, saved } = makeService(
      new Map([
        [ADMIN_ID, adminRow()],
        [TARGET_ID, target],
      ]),
    );
    await svc.resetUserPassword(TARGET_ID, ADMIN);
    expect(saved[0]).toMatchObject({ activationMethod: 'code' });
  });
});
