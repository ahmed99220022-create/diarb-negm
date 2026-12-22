// Adversarial audit 2026-12-22: admin/ops/control-servers.
// Synthetic in-memory store only — no production, no network
// (fetchFn injected), no real secrets.
import { readFileSync } from 'fs';
import { join } from 'path';
import type { DataSource, Repository } from 'typeorm';
import type { AuthedUser } from './common';
import type { AppConfig, AuditLog, User } from './entities';
import {
  ExpansionCenterService,
  EXPANSION_EFFECT_AR,
  DEFAULT_PLATFORM_OWNER_EMAIL,
} from './expansion-center/expansion-center.module';
import { redactForAudit } from './action-registry/action-registry';

type ConfigRow = { key: string; value: unknown };

function makeSvc() {
  const rows = new Map<string, ConfigRow>();
  const config = {
    findOne: ({ where }: { where: { key: string } }) =>
      Promise.resolve(rows.get(where.key) ?? null),
    create: (v: ConfigRow) => v,
    save: (v: ConfigRow) => {
      rows.set(v.key, v);
      return Promise.resolve(v);
    },
  };
  const auditRows: Array<Record<string, unknown>> = [];
  const audit = {
    create: (v: Record<string, unknown>) => v,
    save: (v: Record<string, unknown>) => {
      auditRows.push(v);
      return Promise.resolve(v);
    },
  };
  const users = {
    findOne: ({ where }: { where: { id: string } }) =>
      Promise.resolve({
        id: where.id,
        role: where.id === 'owner' ? 'admin' : 'customer',
        fullName: 'Ahmed',
        email:
          where.id === 'owner'
            ? DEFAULT_PLATFORM_OWNER_EMAIL
            : 'staff@example.com',
      }),
  };
  const ds = {
    transaction: <T>(fn: (mgr: unknown) => Promise<T>) =>
      fn({
        query: (sql: string, params: unknown[] = []) => {
          if (sql.includes('pg_advisory_xact_lock')) return Promise.resolve([]);
          if (sql.includes('FROM app_config')) {
            const row = rows.get(String(params[0]));
            return Promise.resolve(
              row ? [{ id: row.key, value: row.value }] : [],
            );
          }
          return Promise.resolve([]);
        },
        getRepository: () => ({
          update: (where: { id: string }, patch: { value: unknown }) => {
            const row = rows.get(where.id);
            if (row) row.value = patch.value;
            return Promise.resolve({ affected: row ? 1 : 0 });
          },
          create: (v: ConfigRow) => v,
          save: (v: ConfigRow) => {
            rows.set(v.key, v);
            return Promise.resolve(v);
          },
        }),
      }),
    query: () =>
      Promise.resolve([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: null,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: 'admin',
        },
      ]),
  };
  const svc = new ExpansionCenterService(
    config as unknown as Repository<AppConfig>,
    audit as unknown as Repository<AuditLog>,
    users as unknown as Repository<User>,
    ds as unknown as DataSource,
    () => Promise.resolve({ status: 200, body: '{"status":"ok"}' }),
  );
  return { svc, rows, auditRows };
}

const owner: AuthedUser = {
  id: 'owner',
  sub: 'owner',
  phone: null,
  role: 'admin',
  sid: 's1',
};

describe('admin/ops/control-servers adversarial 2026-12-22', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'x'.repeat(40);
  });

  it('critical service: freezing stays blocked but UNfreezing a frozen critical service works', async () => {
    const { svc, rows } = makeSvc();
    rows.set('expansion_center_v1', {
      key: 'expansion_center_v1',
      value: { services: { backend: { frozen: true, version: 3 } } },
    });
    await expect(
      svc.freeze(owner, { serviceId: 'backend', frozen: true }),
    ).rejects.toThrow(/أساسية/);
    const st = await svc.freeze(owner, {
      serviceId: 'backend',
      frozen: false,
    });
    const backend = st.services.find((s) => s.id === 'backend');
    expect(backend?.frozen).toBe(false);
    expect(backend?.status).toBe('active');
  });

  it('publicLinks never exposes internal services', async () => {
    const { svc } = makeSvc();
    await svc.saveDraft(owner, {
      serviceId: 'database',
      provider: 'Synthetic DB',
      secret: 'postgres://synthetic.invalid/db',
    });
    await svc.test(owner, { serviceId: 'database' });
    await svc.activate(owner, { serviceId: 'database' });
    await svc.saveDraft(owner, {
      serviceId: 'maps',
      provider: 'Synthetic Maps',
      link: 'https://www.openstreetmap.org',
    });
    await svc.test(owner, { serviceId: 'maps' });
    await svc.activate(owner, { serviceId: 'maps' });
    const links = await svc.publicLinks();
    expect(links.database).toBeUndefined();
    expect(links.maps?.link).toBe('https://www.openstreetmap.org');
    expect(JSON.stringify(links)).not.toContain('Synthetic DB');
  });

  it('changing provider does not carry the old provider account email/mobile into the new draft', async () => {
    const { svc } = makeSvc();
    await svc.saveDraft(owner, {
      serviceId: 'email',
      provider: 'Old Mail',
      secret: 'synthetic-old-secret',
      accountEmail: 'old-provider@example.com',
      accountMobile: '+201000000000',
    });
    const st = await svc.saveDraft(owner, {
      serviceId: 'email',
      provider: 'New Mail',
      secret: 'synthetic-new-secret',
    });
    const email = st.services.find((s) => s.id === 'email');
    expect(email?.draft?.provider).toBe('New Mail');
    expect(email?.draft?.accountEmail ?? null).toBeNull();
    expect(email?.draft?.accountMobile ?? null).toBeNull();
  });

  it('redactForAudit keeps boolean presence flags but redacts secret strings', () => {
    const out = redactForAudit({
      secretPresent: true,
      secretReadable: false,
      secret: 'synthetic-secret-value',
      nested: { secretPresent: false },
    }) as Record<string, unknown>;
    expect(out.secretPresent).toBe(true);
    expect(out.secretReadable).toBe(false);
    expect(out.secret).toBe('[redacted]');
    expect((out.nested as Record<string, unknown>).secretPresent).toBe(false);
  });

  it('honest effect text: translation freeze is real, maps switch is allowlist-bound', () => {
    expect(EXPANSION_EFFECT_AR.translation).toContain('يوقف');
    expect(EXPANSION_EFFECT_AR.translation).not.toContain('تسجيل حالة بس');
    expect(EXPANSION_EFFECT_AR.maps).toContain('قائمة السماح');
  });

  it('frontend renders the honest effect, unfreeze for frozen critical, and explicit account clear', () => {
    const html = readFileSync(
      join(__dirname, '../../frontend/index.html'),
      'utf8',
    );
    expect(html).toContain('svc.effectAr');
    expect(html).toContain('svc.freezeAllowed || svc.frozen');
    expect(html).toContain('clearAccount');
  });
});
