// Realtime x idle-fix (c2dd802) + impersonation stream bounds.
// Throwaway integration evidence (2026-12-14): the sweep must apply
// the SAME session-expiry policy as JwtAuthGuard
// (sessionPolicyExpired), not the raw stored expiresAt column —
// legacy rows stored under the retired 30d/180d idle windows are
// still live while idle+cap are unset, and an opt-in idle/cap must
// close the open stream even when the stored column is the
// far-future sentinel. Impersonation streams bind sid=null (no
// registry session, 10-minute JWT, no refresh): they must die at
// token expiry and when the impersonating owner is no longer
// active, instead of living indefinitely past both.
import { RealtimeService } from './push.module';
import { User, AuthSession } from '../entities';

const DAY = 24 * 60 * 60 * 1000;
type Msg = { type?: string; data?: unknown };

function fakeDs(
  users: Record<string, unknown>[],
  sessions: Record<string, unknown>[],
) {
  const repo = (rows: Record<string, unknown>[]) => ({
    find: (opts: {
      where: { id: { value: unknown[] } };
    }): Promise<Record<string, unknown>[]> =>
      Promise.resolve(rows.filter((r) => opts.where.id.value.includes(r.id))),
  });
  return {
    getRepository: (e: unknown) =>
      e === User ? repo(users) : e === AuthSession ? repo(sessions) : repo([]),
  };
}
function collect(
  rt: RealtimeService,
  userId: string,
  opts: Record<string, unknown>,
) {
  const msgs: Msg[] = [];
  let completed = false;
  const sub = rt.stream(userId, opts).subscribe({
    next: (m) => msgs.push(m),
    complete: () => {
      completed = true;
    },
  });
  return {
    msgs,
    sub,
    get completed() {
      return completed;
    },
    dn: () => msgs.filter((m) => m.type === 'dn'),
  };
}
const ENV_KEYS = [
  'AUTH_IDLE_SESSION_DAYS_ADMIN',
  'AUTH_IDLE_SESSION_DAYS_CUSTOMER',
  'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN',
  'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER',
];
describe('realtime sweep x session policy (idle opt-in, cap unset)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const world = (role = 'customer') => {
    const user = {
      id: 'u1',
      status: 'active',
      tokenVersion: 0,
      mustChangePassword: false,
      role,
    };
    const sess: Record<string, unknown> = {
      id: 'sid-1',
      userId: 'u1',
      revokedAt: null,
      expiresAt: new Date(Date.now() - DAY),
      createdAt: new Date(Date.now() - 400 * DAY),
      lastUsedAt: new Date(Date.now() - 400 * DAY),
    };
    const rt = new RealtimeService(fakeDs([user], [sess]) as never);
    return { user, sess, rt };
  };

  it('legacy row past stored expiresAt, idle+cap unset: stream SURVIVES sweep (guard parity)', async () => {
    const w = world();
    const s = collect(w.rt, 'u1', { tokenVersion: 0, sid: 'sid-1' });
    await expect(w.rt.revalidateNow()).resolves.toBe(0);
    expect(s.completed).toBe(false);
    expect(w.rt.emit('u1', { kind: 'notification', at: 1 })).toBe(1);
    expect(s.dn()).toHaveLength(1);
    s.sub.unsubscribe();
  });

  it('opt-in idle window exceeded (stored column = sentinel): sweep closes stream', async () => {
    process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER = '1';
    const w = world();
    w.sess.expiresAt = new Date(Date.UTC(9999, 11, 31));
    w.sess.lastUsedAt = new Date(Date.now() - 2 * DAY);
    const s = collect(w.rt, 'u1', { tokenVersion: 0, sid: 'sid-1' });
    await expect(w.rt.revalidateNow()).resolves.toBe(1);
    expect(s.completed).toBe(true);
    expect(w.rt.emit('u1', { kind: 'notification', at: 1 })).toBe(0);
  });

  it('opt-in absolute cap exceeded for admin (createdAt old): sweep closes stream', async () => {
    process.env.AUTH_ABSOLUTE_SESSION_DAYS_ADMIN = '1';
    const w = world('admin');
    w.sess.expiresAt = new Date(Date.UTC(9999, 11, 31));
    w.sess.lastUsedAt = new Date();
    const s = collect(w.rt, 'u1', { tokenVersion: 0, sid: 'sid-1' });
    await expect(w.rt.revalidateNow()).resolves.toBe(1);
    expect(s.completed).toBe(true);
  });

  it('revoked sid still closes immediately by sweep regardless of policy', async () => {
    const w = world();
    w.sess.revokedAt = new Date();
    const s = collect(w.rt, 'u1', { tokenVersion: 0, sid: 'sid-1' });
    await expect(w.rt.revalidateNow()).resolves.toBe(1);
    expect(s.completed).toBe(true);
  });
});

describe('impersonation (sid=null) stream bounds', () => {
  const world = (ownerStatus = 'active') => {
    const employee = {
      id: 'emp',
      status: 'active',
      tokenVersion: 0,
      mustChangePassword: false,
      role: 'customer',
    };
    const owner = {
      id: 'owner',
      status: ownerStatus,
      tokenVersion: 0,
      mustChangePassword: false,
      role: 'admin',
    };
    const sess = {
      id: 'sid-emp',
      userId: 'emp',
      revokedAt: null,
      expiresAt: new Date(Date.UTC(9999, 11, 31)),
      createdAt: new Date(),
      lastUsedAt: new Date(),
    };
    // Fix D: imp stream bound to owner's session sid-owner + tv 0.
    const ownerSess = {
      id: 'sid-owner',
      userId: 'owner',
      revokedAt: null,
      expiresAt: new Date(Date.UTC(9999, 11, 31)),
      createdAt: new Date(),
      lastUsedAt: new Date(),
    };
    const rt = new RealtimeService(
      fakeDs([employee, owner], [sess, ownerSess]) as never,
    );
    return { employee, owner, rt };
  };

  it('imp stream dies at token expiry; employee own sid stream lives', async () => {
    const w = world();
    const imp = collect(w.rt, 'emp', {
      tokenVersion: 0,
      sid: null,
      impBy: 'owner',
      expiresAtMs: Date.now() - 1000,
    });
    const own = collect(w.rt, 'emp', { tokenVersion: 0, sid: 'sid-emp' });
    await w.rt.revalidateNow();
    expect(imp.completed).toBe(true);
    expect(own.completed).toBe(false);
    own.sub.unsubscribe();
  });

  it('imp stream dies when impersonating owner is suspended; own stream lives', async () => {
    const w = world('suspended');
    const imp = collect(w.rt, 'emp', {
      tokenVersion: 0,
      sid: null,
      impBy: 'owner',
      impSid: 'sid-owner',
      impTv: 0,
      expiresAtMs: Date.now() + 10 * 60 * 1000,
    });
    const own = collect(w.rt, 'emp', { tokenVersion: 0, sid: 'sid-emp' });
    await w.rt.revalidateNow();
    expect(imp.completed).toBe(true);
    expect(own.completed).toBe(false);
    own.sub.unsubscribe();
  });

  it('live imp stream (owner active, token unexpired) survives sweep and receives', async () => {
    const w = world();
    const imp = collect(w.rt, 'emp', {
      tokenVersion: 0,
      sid: null,
      impBy: 'owner',
      impSid: 'sid-owner',
      impTv: 0,
      expiresAtMs: Date.now() + 10 * 60 * 1000,
    });
    await expect(w.rt.revalidateNow()).resolves.toBe(0);
    expect(imp.completed).toBe(false);
    expect(w.rt.emit('emp', { kind: 'notification', at: 1 })).toBe(1);
    imp.sub.unsubscribe();
  });
});
