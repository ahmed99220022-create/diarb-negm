import type { DataSource, Repository } from 'typeorm';
import type { AuthedUser } from '../common';
import type { AppConfig, AuditLog, User } from '../entities';
import {
  ExpansionCenterService,
  EXPANSION_SERVICES,
  EXPANSION_PUBLIC_ALLOWLIST,
  expansionPublicLinks,
  DEFAULT_PLATFORM_OWNER_EMAIL,
} from './expansion-center.module';

type FetchFn = (url: string) => Promise<{ status: number; body: string }>;
interface Row { key: string; value: unknown }
interface AuditRow { actorId: string; action: string; resourceId: string; details: Record<string, unknown> }

const USERS: Record<string, { role: string; email: string | null } | null> = {
  owner: { role: 'admin', email: DEFAULT_PLATFORM_OWNER_EMAIL },
  'other-admin': { role: 'admin', email: 'other@example.com' },
  'admin-no-email': { role: 'admin', email: null },
  customer: { role: 'customer', email: 'c@example.com' },
  vendor: { role: 'vendor', email: 'v@example.com' },
  employee: { role: 'employee', email: 'e@example.com' },
  courier: { role: 'courier', email: 'd@example.com' },
  'owner-email-customer': { role: 'customer', email: DEFAULT_PLATFORM_OWNER_EMAIL },
  ghost: null,
};
const actor = (id: string): AuthedUser =>
  ({ id, sub: id, phone: null, role: USERS[id]?.role ?? 'customer', sid: 's-' + id }) as AuthedUser;

function makeSvc(fetchFn?: FetchFn) {
  const rows = new Map<string, Row>();
  const auditRows: AuditRow[] = [];
  const config = {
    findOne: ({ where }: { where: { key: string } }) => Promise.resolve(rows.get(where.key) ?? null),
    create: (v: Row) => v,
    save: (v: Row) => { rows.set(v.key, v); return Promise.resolve(v); },
  };
  const audit = {
    create: (v: AuditRow) => v,
    save: (v: AuditRow) => { auditRows.push(v); return Promise.resolve(v); },
  };
  const users = {
    findOne: ({ where }: { where: { id: string } }) => {
      const u = USERS[where.id];
      return Promise.resolve(u ? { id: where.id, role: u.role, fullName: 'Synthetic', email: u.email } : null);
    },
  };
  const ds = {
    transaction: (fn: (mgr: unknown) => Promise<unknown>) =>
      fn({
        query: (sql: string, params: unknown[] = []) => {
          if (sql.includes('pg_advisory_xact_lock')) return Promise.resolve([]);
          if (sql.includes('FROM app_config')) {
            const row = rows.get(String(params[0]));
            return Promise.resolve(row ? [{ id: row.key, value: row.value }] : []);
          }
          return Promise.resolve([]);
        },
        getRepository: () => ({
          update: (where: { id: string }, patch: { value: unknown }) => {
            const row = rows.get(where.id);
            if (row) row.value = patch.value;
            return Promise.resolve({ affected: row ? 1 : 0 });
          },
          create: (v: Row) => v,
          save: (v: Row) => { rows.set(v.key, v); return Promise.resolve(v); },
        }),
      }),
    query: () =>
      Promise.resolve([{
        authTimeAt: new Date(), stepUpRequired: false, revokedAt: null,
        expiresAt: null, createdAt: new Date(), lastUsedAt: new Date(), userRole: 'admin',
      }]),
  };
  const svc = new ExpansionCenterService(
    config as unknown as Repository<AppConfig>,
    audit as unknown as Repository<AuditLog>,
    users as unknown as Repository<User>,
    ds as unknown as DataSource,
    fetchFn,
  );
  return { svc, rows, auditRows, config };
}
const owner = actor('owner');
const SECRET = 'postgres://synthetic-user:SYNTHETIC-DB-PASS@db.example.com:5432/app';

describe('expansion adversarial 20261222', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'synthetic-jwt-secret-for-expansion-adv-0123456789';
    delete process.env.PLATFORM_OWNER_EMAIL;
  });

  it('22 services each with explicit activation limits', async () => {
    const { svc } = makeSvc();
    const st = await svc.getStatus(owner);
    expect(EXPANSION_SERVICES).toHaveLength(22);
    expect(st.services).toHaveLength(22);
    for (const s of st.services) {
      expect(s.activationNoteAr.length).toBeGreaterThan(3);
      expect(s.effectAr.length).toBeGreaterThan(3);
      expect(s.autoApplyAr.length).toBeGreaterThan(3);
      expect(s.externalStepAr.length).toBeGreaterThan(3);
      expect(s.fields.some((f) => f.key === 'provider' && f.required)).toBe(true);
      for (const f of s.fields) if (f.key === 'secret') expect(f.type).toBe('password');
    }
  });

  it('IDOR: every non-owner actor refused on every method', async () => {
    const { svc } = makeSvc(() => Promise.resolve({ status: 200, body: '{}' }));
    const bad = ['other-admin', 'admin-no-email', 'customer', 'vendor', 'employee', 'courier', 'owner-email-customer', 'ghost'];
    let checks = 0;
    for (const id of bad) {
      const u = actor(id);
      const calls = [
        () => svc.getStatus(u),
        () => svc.saveAccount(u, { serviceId: 'maps', accountEmail: 'x@example.com' }),
        () => svc.saveDraft(u, { serviceId: 'maps', provider: 'X', link: 'https://maps.example.com' }),
        () => svc.test(u, { serviceId: 'maps' }),
        () => svc.activate(u, { serviceId: 'maps' }),
        () => svc.freeze(u, { serviceId: 'maps', frozen: true }),
        () => svc.rollback(u, { serviceId: 'maps' }),
        () => svc.previewProviderAction(u, 'maps', 'activate'),
        () => svc.previewProviderAction(u, 'maps', 'rollback'),
      ];
      for (const c of calls) {
        checks++;
        await expect(c()).rejects.toMatchObject({ status: 403 });
      }
    }
    expect(checks).toBe(72);
    // owner without session id: step-up refuses
    await expect(svc.getStatus({ ...owner, sid: null } as AuthedUser)).rejects.toMatchObject({ status: 403 });
  });

  it('secret encrypted at rest, absent from status/audit, activate+rollback cycle', async () => {
    const { svc, rows, auditRows } = makeSvc();
    await svc.saveDraft(owner, { serviceId: 'database', provider: 'SyntheticDB', secret: SECRET });
    const stored = JSON.stringify([...rows.values()]);
    expect(stored).not.toContain('SYNTHETIC-DB-PASS');
    expect(stored).toContain('v1.');
    const st = await svc.getStatus(owner);
    expect(JSON.stringify(st)).not.toContain('SYNTHETIC-DB-PASS');
    expect(JSON.stringify(st)).not.toContain('secretEncrypted');
    await expect(svc.activate(owner, { serviceId: 'database' })).rejects.toMatchObject({ status: 400 });
    const t = await svc.test(owner, { serviceId: 'database' });
    expect(t.testOk).toBe(true);
    const act = await svc.activate(owner, { serviceId: 'database' });
    const db = act.services.find((s) => s.id === 'database')!;
    expect(db.active?.secretPresent).toBe(true);
    expect(db.active?.secretReadable).toBe(true);
    expect(JSON.stringify(act)).not.toContain('SYNTHETIC-DB-PASS');
    const rb = await svc.rollback(owner, { serviceId: 'database' });
    expect(rb.services.find((s) => s.id === 'database')!.active).toBeNull();
    const rb2 = await svc.rollback(owner, { serviceId: 'database' });
    expect(rb2.services.find((s) => s.id === 'database')!.active?.provider).toBe('SyntheticDB');
    expect(JSON.stringify(auditRows)).not.toContain('SYNTHETIC-DB-PASS');
    expect(JSON.stringify(auditRows)).not.toContain('secretEncrypted');
  });

  it('public links never carry query secrets nor internal services', async () => {
    const { svc, config } = makeSvc(() => Promise.resolve({ status: 200, body: '{}' }));
    await svc.saveDraft(owner, {
      serviceId: 'maps', provider: 'SyntheticMaps',
      link: 'https://maps.example.com/base?key=SYNTHETIC-QUERY-SECRET&x=1',
    });
    await svc.test(owner, { serviceId: 'maps' });
    await svc.activate(owner, { serviceId: 'maps' });
    await svc.saveDraft(owner, { serviceId: 'database', provider: 'SyntheticDB', secret: SECRET, link: 'https://db-internal.example.com/panel?token=SYNTHETIC-QUERY-SECRET' });
    await svc.test(owner, { serviceId: 'database' });
    await svc.activate(owner, { serviceId: 'database' });
    const pub = await expansionPublicLinks(config as unknown as Repository<AppConfig>);
    expect(JSON.stringify(pub)).not.toContain('SYNTHETIC-QUERY-SECRET');
    expect(Object.keys(pub).every((k) => EXPANSION_PUBLIC_ALLOWLIST.has(k))).toBe(true);
    const svcPub = await svc.publicLinks();
    expect(JSON.stringify(svcPub)).not.toContain('SYNTHETIC-QUERY-SECRET');
    expect(Object.keys(svcPub).every((k) => EXPANSION_PUBLIC_ALLOWLIST.has(k))).toBe(true);
  });

  it('freeze rules: critical refused, optional freeze/unfreeze, frozen preserved on activate', async () => {
    const { svc } = makeSvc(() => Promise.resolve({ status: 200, body: '{}' }));
    for (const id of ['domain', 'frontend', 'backend', 'database', 'email']) {
      await expect(svc.freeze(owner, { serviceId: id, frozen: true })).rejects.toMatchObject({ status: 400 });
    }
    let st = await svc.freeze(owner, { serviceId: 'maps' });
    expect(st.services.find((s) => s.id === 'maps')!.frozen).toBe(true);
    await svc.saveDraft(owner, { serviceId: 'maps', provider: 'M2', link: 'https://maps.example.com' });
    await svc.test(owner, { serviceId: 'maps' });
    st = await svc.activate(owner, { serviceId: 'maps' });
    expect(st.services.find((s) => s.id === 'maps')!.frozen).toBe(true);
    st = await svc.freeze(owner, { serviceId: 'maps', frozen: false });
    expect(st.services.find((s) => s.id === 'maps')!.frozen).toBe(false);
  });

  it('test gate: redirect/500 fail, draft edit after test invalidates', async () => {
    let status = 302;
    const { svc } = makeSvc(() => Promise.resolve({ status, body: '' }));
    await svc.saveDraft(owner, { serviceId: 'frontend_mirror', provider: 'Mirror2', link: 'https://mirror.example.com' });
    let t = await svc.test(owner, { serviceId: 'frontend_mirror' });
    expect(t.testOk).toBe(false);
    await expect(svc.activate(owner, { serviceId: 'frontend_mirror' })).rejects.toMatchObject({ status: 400 });
    status = 200;
    t = await svc.test(owner, { serviceId: 'frontend_mirror' });
    expect(t.testOk).toBe(true);
    await svc.saveDraft(owner, { serviceId: 'frontend_mirror', provider: 'Mirror3', link: 'https://mirror2.example.com' });
    await expect(svc.activate(owner, { serviceId: 'frontend_mirror' })).rejects.toMatchObject({ status: 400 });
  });

  it('link validation + unknown service + provider-change secret rule', async () => {
    const { svc } = makeSvc();
    for (const link of ['http://maps.example.com', 'https://user:pass@maps.example.com', 'javascript:alert(1)', 'https://localhost', 'not a url']) {
      await expect(svc.saveDraft(owner, { serviceId: 'maps', provider: 'X', link })).rejects.toMatchObject({ status: 400 });
    }
    await expect(svc.saveDraft(owner, { serviceId: 'nope', provider: 'X' })).rejects.toMatchObject({ status: 400 });
    await expect(svc.freeze(owner, { serviceId: 'nope' })).rejects.toMatchObject({ status: 400 });
    await svc.saveDraft(owner, { serviceId: 'database', provider: 'DB-A', secret: SECRET });
    await expect(svc.saveDraft(owner, { serviceId: 'database', provider: 'DB-B' })).rejects.toMatchObject({ status: 400 });
    const st = await svc.saveDraft(owner, { serviceId: 'database', provider: 'db-a' });
    expect(st.services.find((s) => s.id === 'database')!.draft?.secretPresent).toBe(true);
  });

  it('oversize secret/link rejected, never silently truncated', async () => {
    const { svc } = makeSvc();
    const bigSecret = 'postgres://u:p@db.example.com/' + 'x'.repeat(5000);
    await expect(svc.saveDraft(owner, { serviceId: 'database', provider: 'DB', secret: bigSecret }))
      .rejects.toMatchObject({ status: 400 });
    const bigLink = 'https://maps.example.com/' + 'y'.repeat(3000);
    await expect(svc.saveDraft(owner, { serviceId: 'maps', provider: 'M', link: bigLink }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('account blank preserves, explicit clear clears, audit has no values', async () => {
    const { svc, auditRows } = makeSvc();
    await svc.saveAccount(owner, { serviceId: 'maps', accountEmail: 'acct@example.com', accountMobile: '+201000000000' });
    let st = await svc.saveAccount(owner, { serviceId: 'maps' });
    expect(st.services.find((s) => s.id === 'maps')!.accountEmail).toBe('acct@example.com');
    st = await svc.saveAccount(owner, { serviceId: 'maps', clearAccount: true });
    expect(st.services.find((s) => s.id === 'maps')!.accountEmail).toBeNull();
    expect(JSON.stringify(auditRows)).not.toContain('acct@example.com');
    expect(JSON.stringify(auditRows)).not.toContain('201000000000');
  });

  it('config probe shape: bad db/redis secret fails test', async () => {
    const { svc } = makeSvc();
    await svc.saveDraft(owner, { serviceId: 'database', provider: 'DB', secret: 'not-a-postgres-url-123456' });
    expect((await svc.test(owner, { serviceId: 'database' })).testOk).toBe(false);
    await svc.saveDraft(owner, { serviceId: 'redis_cache', provider: 'R', secret: 'http://cache.example.com:6379' });
    expect((await svc.test(owner, { serviceId: 'redis_cache' })).testOk).toBe(false);
  });

  it('corrupt store shape (services array) does not silently lose the draft', async () => {
    const { svc, rows } = makeSvc(() => Promise.resolve({ status: 200, body: '{}' }));
    rows.set('expansion_center_v1', { key: 'expansion_center_v1', value: { services: [] } });
    await svc.saveDraft(owner, { serviceId: 'maps', provider: 'M-corrupt', link: 'https://maps.example.com' });
    const roundTrip = JSON.parse(JSON.stringify([...rows.values()])) as unknown;
    expect(JSON.stringify(roundTrip)).toContain('M-corrupt');
    const st = await svc.getStatus(owner);
    expect(st.services.find((s) => s.id === 'maps')!.draft?.provider).toBe('M-corrupt');
  });
});
