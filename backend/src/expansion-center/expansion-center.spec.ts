import { readFileSync } from 'fs';
import { join } from 'path';
import type { DataSource, Repository } from 'typeorm';
import type { AuthedUser } from '../common';
import type { AppConfig, AuditLog, User } from '../entities';
import {
  ExpansionCenterService,
  EXPANSION_SERVICES,
} from './expansion-center.module';

type FetchFn = (url: string) => Promise<{ status: number; body: string }>;
type ConfigRow = Pick<AppConfig, 'key' | 'value'>;
type UserRow = Pick<User, 'id' | 'role' | 'fullName'>;
interface AuditCreate {
  actorId: string;
  actorName: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  details: Record<string, unknown>;
}
interface StepUpRow {
  authTimeAt: Date;
  stepUpRequired: boolean;
  revokedAt: null;
  expiresAt: null;
  createdAt: Date;
  lastUsedAt: Date;
  userRole: string;
}
interface ConfigRepo {
  findOne: (q: { where: { key: string } }) => Promise<ConfigRow | null>;
  create: (v: ConfigRow) => ConfigRow;
  save: (v: ConfigRow) => Promise<ConfigRow>;
}
interface AuditRepo {
  create: (v: AuditCreate) => AuditCreate;
  save: (v: AuditCreate) => Promise<AuditCreate>;
}
interface UsersRepo {
  findOne: (q: { where: { id: string } }) => Promise<UserRow>;
}
interface MockDataSource {
  query: () => Promise<StepUpRow[]>;
}
type StatusView = Awaited<ReturnType<ExpansionCenterService['getStatus']>>;
type ServiceView = StatusView['services'][number];

function service(st: StatusView, id: string): ServiceView {
  const found = st.services.find((s) => s.id === id);
  if (!found) throw new Error(`service ${id} missing from status view`);
  return found;
}

function makeSvc(fetchFn?: FetchFn) {
  const rows = new Map<string, ConfigRow>();
  const config: ConfigRepo = {
    findOne: ({ where }) => Promise.resolve(rows.get(where.key) ?? null),
    create: (v) => v,
    save: (v) => {
      rows.set(v.key, v);
      return Promise.resolve(v);
    },
  };
  const auditRows: AuditCreate[] = [];
  const audit: AuditRepo = {
    create: (v) => v,
    save: (v) => {
      auditRows.push(v);
      return Promise.resolve(v);
    },
  };
  const users: UsersRepo = {
    findOne: ({ where }) =>
      Promise.resolve({
        id: where.id,
        role: where.id === 'owner' ? 'admin' : 'customer',
        fullName: 'Ahmed',
      }),
  };
  const ds: MockDataSource = {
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
    fetchFn,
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

describe('expansion center', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'x'.repeat(40);
  });
  it('shows current provider and working link for every service', async () => {
    const { svc } = makeSvc();
    const st = await svc.getStatus(owner);
    expect(st.services).toHaveLength(EXPANSION_SERVICES.length);
    expect(service(st, 'backend')).toMatchObject({
      currentProvider: 'Railway',
      currentLink: 'https://diarb-negm-production.up.railway.app',
      statusAr: 'شغال',
    });
    expect(service(st, 'database').currentLink).toBeNull();
    expect(
      st.services.every(
        (s) =>
          s.fields.length > 0 &&
          s.fields.every((f) => f.labelAr !== '' && f.helpAr !== ''),
      ),
    ).toBe(true);
  });
  it('owner only, draft does not change current, test gates activation, rollback restores', async () => {
    const { svc } = makeSvc(() =>
      Promise.resolve({
        status: 200,
        body: '{"status":"ok"}',
      }),
    );
    const customer: AuthedUser = {
      id: 'x',
      sub: 'x',
      phone: null,
      role: 'customer',
    };
    await expect(svc.getStatus(customer)).rejects.toThrow();
    const drafted = await svc.saveDraft(owner, {
      serviceId: 'backend',
      provider: 'Render',
      link: 'https://api.example.com',
    });
    let backend = service(drafted, 'backend');
    expect(backend.currentProvider).toBe('Railway');
    expect(backend.canActivate).toBe(false);
    await expect(
      svc.activate(owner, { serviceId: 'backend' }),
    ).rejects.toThrow();
    const tested = await svc.test(owner, { serviceId: 'backend' });
    expect(tested.testOk).toBe(true);
    const activated = await svc.activate(owner, { serviceId: 'backend' });
    backend = service(activated, 'backend');
    expect(backend.currentProvider).toBe('Render');
    expect(backend.currentLink).toBe('https://api.example.com');
    expect(backend.previous?.provider).toBe('Railway');
    const rolledBack = await svc.rollback(owner, { serviceId: 'backend' });
    backend = service(rolledBack, 'backend');
    expect(backend.currentProvider).toBe('Railway');
  });
  it('secrets encrypted and never returned or audited; critical freeze blocked, optional freeze works', async () => {
    const { svc, rows, auditRows } = makeSvc();
    const drafted = await svc.saveDraft(owner, {
      serviceId: 'ai',
      provider: 'Cloudflare',
      secret: 'super-secret-value',
    });
    expect(JSON.stringify(drafted)).not.toContain('super-secret-value');
    expect(JSON.stringify([...rows.values()])).not.toContain(
      'super-secret-value',
    );
    expect(JSON.stringify(auditRows)).not.toContain('super-secret-value');
    const tested = await svc.test(owner, { serviceId: 'ai' });
    expect(tested.testOk).toBe(true);
    const activated = await svc.activate(owner, { serviceId: 'ai' });
    expect(service(activated, 'ai').statusAr).toBe('شغال');
    const frozen = await svc.freeze(owner, { serviceId: 'ai', frozen: true });
    expect(service(frozen, 'ai').statusAr).toBe('مجمّد');
    await expect(
      svc.freeze(owner, { serviceId: 'database', frozen: true }),
    ).rejects.toThrow();
  });
  it('frontend owner card labels current provider/link and actions', () => {
    const html = readFileSync(
      join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    expect(html).toContain('id="expansion-center-owner-card"');
    expect(html).toContain('المستخدم دلوقتي:');
    expect(html).toContain('اللينك الشغال:');
    expect(html).toContain('تفعيل ونقل');
    expect(html).toContain('السابق المحفوظ للرجوع: لسه مفيش سابق');
    expect(html).toContain(
      'disabled aria-disabled="true" title="لسه مفيش سابق محفوظ',
    );
    expect(html).toContain("svc.id==='domain'?'open':''");
    expect(html).toContain("apiGet('/admin/expansion-center/status')");
  });
});
