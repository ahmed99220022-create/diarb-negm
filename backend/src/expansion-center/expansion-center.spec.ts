import { readFileSync } from 'fs';
import { Script, createContext } from 'vm';
import { join } from 'path';
import type { DataSource, Repository } from 'typeorm';
import type { AuthedUser } from '../common';
import type { AppConfig, AuditLog, User } from '../entities';
import {
  ExpansionCenterService,
  EXPANSION_SERVICES,
  expansionPublicLinks,
  platformOwnerEmail,
  DEFAULT_PLATFORM_OWNER_EMAIL,
} from './expansion-center.module';

type FetchFn = (url: string) => Promise<{ status: number; body: string }>;
type ConfigRow = Pick<AppConfig, 'key' | 'value'>;
type UserRow = Pick<User, 'id' | 'role' | 'fullName' | 'email'>;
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
  transaction: <T>(fn: (mgr: unknown) => Promise<T>) => Promise<T>;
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
        role:
          where.id === 'owner' ||
          where.id === 'owner-case' ||
          where.id === 'other-admin' ||
          where.id === 'admin-no-email'
            ? 'admin'
            : 'customer',
        fullName: 'Ahmed',
        email:
          where.id === 'owner'
            ? DEFAULT_PLATFORM_OWNER_EMAIL
            : where.id === 'owner-case'
              ? 'Ahmed99220022@Gmail.com'
              : where.id === 'other-admin'
                ? 'other-admin@example.com'
                : where.id === 'admin-no-email'
                  ? null
                  : 'staff@example.com',
      }),
  };
  const ds: MockDataSource = {
    transaction: (fn) =>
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
  it('platform owner alone: other admin and admin.config grantee refused, owner accepted', async () => {
    const { svc } = makeSvc();
    // Default identity is the seed owner account (role admin + email).
    expect(platformOwnerEmail()).toBe('ahmed99220022@gmail.com');
    await expect(svc.getStatus(owner)).resolves.toBeTruthy();
    // Same account, email stored with different casing: still Ahmed.
    const ownerCase: AuthedUser = { ...owner, id: 'owner-case' };
    await expect(svc.getStatus(ownerCase)).resolves.toBeTruthy();
    // Another admin account is NOT the platform owner: read + writes
    // (account fields, draft) all refused by the server itself.
    const otherAdmin: AuthedUser = {
      id: 'other-admin',
      sub: 'other-admin',
      phone: null,
      role: 'admin',
      sid: 's2',
    };
    await expect(svc.getStatus(otherAdmin)).rejects.toThrow(
      'مركز تحكم التوسع لمالك المنصة بس',
    );
    await expect(
      svc.saveAccount(otherAdmin, {
        serviceId: 'database',
        accountEmail: 'other-admin@example.com',
      }),
    ).rejects.toThrow('مركز تحكم التوسع لمالك المنصة بس');
    await expect(
      svc.saveDraft(otherAdmin, {
        serviceId: 'backend',
        provider: 'Render',
        link: 'https://api.example.com',
      }),
    ).rejects.toThrow('مركز تحكم التوسع لمالك المنصة بس');
    // Admin with no email on the account: refused (fail closed).
    const adminNoEmail: AuthedUser = { ...otherAdmin, id: 'admin-no-email' };
    await expect(svc.getStatus(adminNoEmail)).rejects.toThrow(
      'مركز تحكم التوسع لمالك المنصة بس',
    );
    // A platform employee granted admin.config passes the route guard
    // (@RequirePermissions('admin.config')) but assertOwner is the
    // second line: the grant never opens the servers centre.
    const grantee: AuthedUser = {
      id: 'staff-config',
      sub: 'staff-config',
      phone: null,
      role: 'customer',
      sid: 's3',
    };
    await expect(svc.getStatus(grantee)).rejects.toThrow(
      'مركز تحكم التوسع لمالك المنصة بس',
    );
    await expect(
      svc.activate(grantee, { serviceId: 'backend' }),
    ).rejects.toThrow('مركز تحكم التوسع لمالك المنصة بس');
  });
  it('PLATFORM_OWNER_EMAIL override moves the owner identity, blank falls back', async () => {
    const { svc } = makeSvc();
    const prev = process.env.PLATFORM_OWNER_EMAIL;
    try {
      process.env.PLATFORM_OWNER_EMAIL = ' Other-Admin@Example.com ';
      expect(platformOwnerEmail()).toBe('other-admin@example.com');
      const otherAdmin: AuthedUser = {
        id: 'other-admin',
        sub: 'other-admin',
        phone: null,
        role: 'admin',
        sid: 's2',
      };
      await expect(svc.getStatus(otherAdmin)).resolves.toBeTruthy();
      await expect(svc.getStatus(owner)).rejects.toThrow(
        'مركز تحكم التوسع لمالك المنصة بس',
      );
      process.env.PLATFORM_OWNER_EMAIL = '   ';
      expect(platformOwnerEmail()).toBe(DEFAULT_PLATFORM_OWNER_EMAIL);
      await expect(svc.getStatus(owner)).resolves.toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.PLATFORM_OWNER_EMAIL;
      else process.env.PLATFORM_OWNER_EMAIL = prev;
    }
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
  it('server blocks activation after a failed test and after draft changes post-test', async () => {
    let ok = false;
    const { svc } = makeSvc(() =>
      Promise.resolve(
        ok
          ? { status: 200, body: '{"status":"ok"}' }
          : { status: 500, body: 'down' },
      ),
    );
    await svc.saveDraft(owner, {
      serviceId: 'backend',
      provider: 'Render',
      link: 'https://api.example.com',
    });
    const failed = await svc.test(owner, { serviceId: 'backend' });
    expect(failed.testOk).toBe(false);
    await expect(svc.activate(owner, { serviceId: 'backend' })).rejects.toThrow(
      'لازم اختبار البديل ينجح بنفس البيانات قبل التفعيل',
    );
    let st = await svc.getStatus(owner);
    expect(service(st, 'backend').currentProvider).toBe('Railway');
    expect(service(st, 'backend').canActivate).toBe(false);
    ok = true;
    const passed = await svc.test(owner, { serviceId: 'backend' });
    expect(passed.testOk).toBe(true);
    expect(service(passed, 'backend').canActivate).toBe(true);
    // تغيير البديل بعد نجاح الاختبار يقفل التفعيل تاني (fingerprint)
    await svc.saveDraft(owner, {
      serviceId: 'backend',
      provider: 'Fly',
      link: 'https://api2.example.com',
    });
    await expect(svc.activate(owner, { serviceId: 'backend' })).rejects.toThrow(
      'لازم اختبار البديل ينجح بنفس البيانات قبل التفعيل',
    );
    st = await svc.getStatus(owner);
    expect(service(st, 'backend').currentProvider).toBe('Railway');
    expect(service(st, 'backend').canActivate).toBe(false);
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
    expect(html).toContain("actionExecute('provider.status'");
    expect(html).not.toContain('/admin/expansion-center/status');
    expect(html).toContain('سيرفرات التحكم في التطبيق');
    // صفحة مستقلة لوحدها (أحمد 2026-12-18): تبويب خاص يفتحها لوحدها،
    // للمالك بس، ومش جزء من صفحة إعدادات المنصة.
    expect(html).toContain('function adminServersControl()');
    expect(html).toContain("['servers','سيرفرات التحكم في التطبيق']");
    expect(html).toContain(
      "else if(adminTab==='servers') h += adminServersControl();",
    );
    expect(html).toContain("servers:'__owner__'");
    expect(html).not.toContain("servers:'hosting'");
    expect(html).toContain("'settings','backup','hosting','servers','comm'");
    const settingsFn = html.slice(
      html.indexOf('function adminSettings()'),
      html.indexOf('function adminServersControl()'),
    );
    expect(settingsFn).not.toContain('expansion-center-owner-card');
    expect(html).toContain('ابحث عن موقع أو خدمة');
    expect(html).toContain('فتح لوحة المزود');
    expect(html).toContain('بدائل ممكنة:');
    expect(html).toContain('expansionFilter');
    expect(html).toContain('بيتضبط لوحده من الخانة:');
    expect(html).toContain('خطوة خارجية لازمة (مش تلقائية):');
    expect(html).toContain('dn_api_base_override');
    expect(html).toContain('expansionMapsBase');
    expect(html).toContain('window.__expansionLinks = ps.expansionLinks');
  });
  it('covers domain/host/mirror and every external site with email+mobile fields', async () => {
    const { svc } = makeSvc();
    const st = await svc.getStatus(owner);
    expect(st.services.length).toBeGreaterThanOrEqual(22);
    for (const id of [
      'domain',
      'frontend',
      'frontend_mirror',
      'backend',
      'database',
      'offsite_backup',
      'monitoring',
      'redis_cache',
      'ci_tests',
      'translation',
    ]) {
      expect(service(st, id)).toBeTruthy();
    }
    for (const s of st.services) {
      expect(s.categoryAr).not.toBe('');
      expect(s.alternativesAr.length).toBeGreaterThan(0);
      const keys = s.fields.map((f) => f.key);
      expect(keys).toContain('accountEmail');
      expect(keys).toContain('accountMobile');
      expect(keys).toContain('provider');
      expect(s.autoApplyAr).not.toBe('');
      expect(s.externalStepAr).not.toBe('');
    }
    expect(service(st, 'offsite_backup').currentProvider).toContain(
      'Backblaze B2',
    );
    expect(service(st, 'offsite_backup').envVars).toContain(
      'BACKUP_OFFSITE_BUCKET',
    );
  });
  it('account email/mobile saved owner-only, validated, never in audit', async () => {
    const { svc, auditRows } = makeSvc();
    const drafted = await svc.saveDraft(owner, {
      serviceId: 'frontend_mirror',
      provider: 'Cloudflare Pages',
      link: 'https://diarb-negm.pages.dev',
      accountEmail: 'owner@example.com',
      accountMobile: '+201000000000',
    });
    expect(service(drafted, 'frontend_mirror').draft?.accountEmail).toBe(
      'owner@example.com',
    );
    expect(service(drafted, 'frontend_mirror').draft?.accountMobile).toBe(
      '+201000000000',
    );
    expect(JSON.stringify(auditRows)).not.toContain('owner@example.com');
    await expect(
      svc.saveDraft(owner, {
        serviceId: 'frontend_mirror',
        provider: 'X',
        link: 'https://x.example.com',
        accountEmail: 'not-an-email',
      }),
    ).rejects.toThrow();
    await expect(
      svc.saveDraft(owner, {
        serviceId: 'frontend_mirror',
        provider: 'X',
        link: 'https://x.example.com',
        accountMobile: 'abc',
      }),
    ).rejects.toThrow();
  });
  it('account email/mobile save independently, no draft or provider needed', async () => {
    const { svc, auditRows } = makeSvc();
    const st = await svc.saveAccount(owner, {
      serviceId: 'database',
      accountEmail: 'owner@example.com',
      accountMobile: '+201000000000',
    });
    const db = service(st, 'database');
    expect(db.accountEmail).toBe('owner@example.com');
    expect(db.accountMobile).toBe('+201000000000');
    expect(db.draft).toBeNull();
    expect(db.active).toBeNull();
    expect(JSON.stringify(auditRows)).not.toContain('owner@example.com');
    expect(JSON.stringify(auditRows)).not.toContain('201000000000');
    await expect(
      svc.saveAccount(owner, { serviceId: 'database', accountEmail: 'bad' }),
    ).rejects.toThrow();
    // الصفحة للمالك بس: أي دور تاني مرفوض من الخادم نفسه
    const customer: AuthedUser = {
      id: 'x',
      sub: 'x',
      phone: null,
      role: 'customer',
    };
    await expect(
      svc.saveAccount(customer, {
        serviceId: 'database',
        accountEmail: 'x@example.com',
      }),
    ).rejects.toThrow();
    await expect(svc.getStatus(customer)).rejects.toThrow();
  });
  it('servers page function executes standalone (not nested in settings)', () => {
    const html = readFileSync(
      join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    const start = html.indexOf('function adminServersControl()');
    const restoreStart = html.indexOf('function ownerRestoreState()');
    const end = html.indexOf('function saveCitySettings()', start);
    expect(start).toBeGreaterThan(html.indexOf('function adminSettings()'));
    expect(restoreStart).toBeGreaterThan(-1);
    expect(restoreStart).toBeLessThan(start);
    const code = html.slice(restoreStart, end);
    const services = Array.from({ length: 22 }, (_, i) => ({
      id: 'svc' + i,
      titleAr: 'خدمة ' + i,
      statusAr: 'شغال',
      purposeAr: 'غرض',
      currentProvider: 'مزود',
      currentLink: 'https://example.com',
      categoryAr: 'تصنيف',
      dashboardLink: null,
      alternativesAr: [],
      autoApplyAr: '',
      externalStepAr: '',
      envVars: [],
      previous: null,
      draft: null,
      fields: [],
      lastTest: null,
      canActivate: false,
      freezeAllowed: false,
      activationNoteAr: '',
      accountEmail: 'owner@example.com',
      accountMobile: '+201000000000',
      effectAr: 'أثر تجريبي صادق',
      frozen: i === 0,
      status: i === 0 ? 'frozen' : 'active',
    }));
    const ctx = createContext({
      window: {},
      w4IsOwner: () => true,
      W4: { expansionCenter: { services } },
      apiGet: () => Promise.resolve({}),
      esc: (v: unknown) =>
        typeof v === 'string' || typeof v === 'number' ? String(v) : '',
      // adminServersControl escapes inline-handler args with escJs
      // (added after this stub list; missing stub failed on 28a112e0).
      escJs: (v: unknown) =>
        typeof v === 'string' || typeof v === 'number' ? String(v) : '',
      // Adv 2026-12-22: stage7 render uses safeUrl/safeHref/escU;
      // missing stubs failed this harness before any assertion.
      safeUrl: (v: unknown) =>
        typeof v === 'string' && v.startsWith('https://') ? v : null,
      safeHref: (v: unknown) => (typeof v === 'string' ? v : ''),
      escU: (v: unknown) =>
        typeof v === 'string' || typeof v === 'number' ? String(v) : '',
      render: () => undefined,
      s2pol: (v: string) => v,
      msT: (ar: string) => ar,
      dnLang: () => 'ar',
      wBackupFmtSize: (n: number) => String(n) + ' B',
      window: {},
    });
    new Script(code).runInContext(ctx);
    const fn = ctx.adminServersControl as () => string;
    const out = fn();
    expect(out).toContain('سيرفرات التحكم في التطبيق');
    expect(out).toContain('id="owner-restore-card"');
    expect(out).toContain('استعادة نسخة احتياطية');
    expect(out).toContain('id="ec-search"');
    expect(out).toContain('حفظ بيانات الحساب');
    expect((out.match(/expansion-service-/g) || []).length).toBe(22);
    // شرطا حسن البصريان 2026-12-18: قبل نجاح الاختبار زر التفعيل
    // معطّل وموسوم مقفولًا، وبيانات example موسومة إنها مثال.
    expect(out).toContain('btn-activate-locked');
    expect(out).toContain('disabled aria-disabled="true"');
    expect(out).toContain('تفعيل ونقل — مقفول لحد نجاح الاختبار');
    expect(out).toContain('بيانات مثال — مش بيانات حقيقية');
    expect(html).toContain('#expansion-center-owner-card .btn[disabled]');
    expect(html).toContain('if(!svc.canActivate)');
    expect(html).toContain(
      "'تفعيل ونقل — مقفول لحد نجاح الاختبار':'Activate & switch — locked until the test passes'",
    );
    expect(html).toContain(
      "'بيانات مثال — مش بيانات حقيقية':'Example data — not real data'",
    );
    expect(html).toContain(
      "'تغيير إيميل أو موبايل الحساب نفسه يتم من لوحة المزود الأول، وبعدها يتكتب هنا':'Changing the account email or mobile itself is done in the provider dashboard first, then written here'",
    );
    // بعد نجاح الاختبار الزر مفعّل ومن غير وسم القفل
    services[0].canActivate = true;
    const out2 = fn();
    expect(out2).toContain(
      '<button class="btn btn-green" onclick="expansionActivate(\'svc0\')">تفعيل ونقل</button>',
    );
    expect(html).toContain('await dnConfirm('); // U-05: in-app confirm, no native window.confirm
    expect(html).not.toContain('window.confirm(');
    // Adv 2026-12-22 follow-up: account/test/freeze run only
    // through the registry; effectAr is rendered; a frozen
    // critical service (freezeAllowed=false) still gets unfreeze.
    expect(html).toContain("expansionAction('provider.account.save'");
    expect(html).toContain("expansionAction('provider.test'");
    expect(html).toContain("expansionAction('provider.freeze'");
    expect(html).toContain('return actionExecute(actionId, input)');
    for (const gone of [
      '/admin/expansion-center/account',
      '/admin/expansion-center/test',
      '/admin/expansion-center/freeze',
    ])
      expect(html).not.toContain(gone);
    expect(out).toContain('الأثر الفعلي: أثر تجريبي صادق');
    expect(out).toContain("expansionFreeze('svc0',false)");
    expect(out).toContain('فك التجميد');
    // Non-owner role: the whole control-servers card renders empty.
    (ctx as { w4IsOwner: () => boolean }).w4IsOwner = () => false;
    expect(fn()).toBe('');
  });

  it('public links allowlist hides internal services and account data', async () => {
    const { svc, rows } = makeSvc(() =>
      Promise.resolve({ status: 200, body: 'ok' }),
    );
    await svc.saveAccount(owner, {
      serviceId: 'database',
      accountEmail: 'owner@example.com',
      accountMobile: '+201000000000',
    });
    await svc.saveDraft(owner, {
      serviceId: 'database',
      provider: 'SecretDBProvider',
      link: 'https://db.example.com',
      secret: 'postgres://u:p@db.example.com/app',
    });
    await svc.test(owner, { serviceId: 'database' });
    await svc.activate(owner, { serviceId: 'database' });
    await svc.saveDraft(owner, {
      serviceId: 'maps',
      provider: 'OpenStreetMap',
      link: 'https://maps.example.com',
    });
    await svc.test(owner, { serviceId: 'maps' });
    await svc.activate(owner, { serviceId: 'maps' });
    const repo = {
      findOne: ({ where }: { where: { key: string } }) =>
        Promise.resolve(rows.get(where.key) ?? null),
    };
    const links = await expansionPublicLinks(repo as never);
    expect(links.maps?.provider).toBe('OpenStreetMap');
    expect(links.database).toBeUndefined();
    const json = JSON.stringify(links);
    expect(json).not.toContain('SecretDBProvider');
    expect(json).not.toContain('owner@example.com');
    expect(json).not.toContain('201000000000');
    expect(json).not.toContain('shh-secret');
  });

  it('CAS: a concurrent writer during probe makes test() refuse 409, no lost update', async () => {
    let rowsRef: Map<string, ConfigRow> | null = null;
    const { svc, rows } = makeSvc(() => {
      // Another tab/replica writes while the probe is in flight.
      const row = rowsRef!.get('expansion_center_v1')!;
      const value = row.value as { services: Record<string, unknown> };
      value.services = {
        ...value.services,
        maps: { version: 99 },
      };
      return Promise.resolve({ status: 200, body: '{"status":"ok"}' });
    });
    rowsRef = rows;
    await svc.saveDraft(owner, {
      serviceId: 'backend',
      provider: 'Render',
      link: 'https://api.example.com',
    });
    await expect(svc.test(owner, { serviceId: 'backend' })).rejects.toThrow(
      /اتغيرت من مكان تاني/,
    );
    // The other writer's change survived; lastTest was not written.
    const stored = rows.get('expansion_center_v1')!.value as {
      services: Record<string, { version?: number; lastTest?: unknown }>;
    };
    expect(stored.services.maps.version).toBe(99);
    expect(stored.services.backend.lastTest ?? null).toBeNull();
  });

  it('every Arabic server string has an English DICT entry (zero Arabic in EN)', () => {
    const html = readFileSync(
      join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    const mod = readFileSync(
      join(__dirname, 'expansion-center.module.ts'),
      'utf8',
    );
    const literals = new Set(
      [...mod.matchAll(/'([^'\n]*[\u0600-\u06FF][^'\n]*)'/g)].map((m) => m[1]),
    );
    const missing = [...literals].filter((x) => !html.includes(`'${x}':`));
    expect(missing).toEqual([]);
  });
});
