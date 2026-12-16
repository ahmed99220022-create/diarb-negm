import { readFileSync } from 'fs';
import { join } from 'path';
import { ExpansionCenterService, EXPANSION_SERVICES } from './expansion-center.module';

function makeSvc(fetchFn?: any) {
  const rows = new Map<string, any>();
  const config = {
    findOne: async ({ where }: any) => rows.get(where.key) ?? null,
    create: (v: any) => v,
    save: async (v: any) => { rows.set(v.key, v); return v; },
  };
  const auditRows: any[] = [];
  const audit = { create: (v: any) => v, save: async (v: any) => { auditRows.push(v); return v; } };
  const users = { findOne: async ({ where }: any) => ({ id: where.id, role: where.id === 'owner' ? 'admin' : 'customer', fullName: 'Ahmed' }) };
  const ds = { query: async () => [{ authTimeAt: new Date(), stepUpRequired: false, revokedAt: null, expiresAt: null, createdAt: new Date(), lastUsedAt: new Date(), userRole: 'admin' }] };
  const svc = new ExpansionCenterService(config as any, audit as any, users as any, ds as any, fetchFn);
  return { svc, rows, auditRows };
}
const owner: any = { id: 'owner', role: 'admin', sid: 's1' };

describe('expansion center', () => {
  beforeAll(() => { process.env.JWT_SECRET = 'x'.repeat(40); });
  it('shows current provider and working link for every service', async () => {
    const { svc } = makeSvc();
    const st: any = await svc.getStatus(owner);
    expect(st.services).toHaveLength(EXPANSION_SERVICES.length);
    expect(st.services.find((s: any) => s.id === 'backend')).toMatchObject({
      currentProvider: 'Railway',
      currentLink: 'https://diarb-negm-production.up.railway.app',
      statusAr: 'شغال',
    });
    expect(st.services.find((s: any) => s.id === 'database').currentLink).toBeNull();
    expect(st.services.every((s: any) => s.fields.length && s.fields.every((f: any) => f.labelAr && f.helpAr))).toBe(true);
  });
  it('owner only, draft does not change current, test gates activation, rollback restores', async () => {
    const { svc } = makeSvc(async () => ({ status: 200, body: '{"status":"ok"}' }));
    await expect(svc.getStatus({ id: 'x', role: 'customer' } as any)).rejects.toThrow();
    let st: any = await svc.saveDraft(owner, { serviceId: 'backend', provider: 'Render', link: 'https://api.example.com' } as any);
    let backend = st.services.find((s: any) => s.id === 'backend');
    expect(backend.currentProvider).toBe('Railway');
    expect(backend.canActivate).toBe(false);
    await expect(svc.activate(owner, { serviceId: 'backend' } as any)).rejects.toThrow();
    st = await svc.test(owner, { serviceId: 'backend' } as any);
    expect(st.testOk).toBe(true);
    st = await svc.activate(owner, { serviceId: 'backend' } as any);
    backend = st.services.find((s: any) => s.id === 'backend');
    expect(backend.currentProvider).toBe('Render');
    expect(backend.currentLink).toBe('https://api.example.com');
    expect(backend.previous.provider).toBe('Railway');
    st = await svc.rollback(owner, { serviceId: 'backend' } as any);
    backend = st.services.find((s: any) => s.id === 'backend');
    expect(backend.currentProvider).toBe('Railway');
  });
  it('secrets encrypted and never returned or audited; critical freeze blocked, optional freeze works', async () => {
    const { svc, rows, auditRows } = makeSvc();
    let st: any = await svc.saveDraft(owner, { serviceId: 'ai', provider: 'Cloudflare', secret: 'super-secret-value' } as any);
    expect(JSON.stringify(st)).not.toContain('super-secret-value');
    expect(JSON.stringify([...rows.values()])).not.toContain('super-secret-value');
    expect(JSON.stringify(auditRows)).not.toContain('super-secret-value');
    st = await svc.test(owner, { serviceId: 'ai' } as any);
    expect(st.testOk).toBe(true);
    st = await svc.activate(owner, { serviceId: 'ai' } as any);
    expect(st.services.find((s: any) => s.id === 'ai').statusAr).toBe('شغال');
    st = await svc.freeze(owner, { serviceId: 'ai', frozen: true } as any);
    expect(st.services.find((s: any) => s.id === 'ai').statusAr).toBe('مجمّد');
    await expect(svc.freeze(owner, { serviceId: 'database', frozen: true } as any)).rejects.toThrow();
  });
  it('frontend owner card labels current provider/link and actions', () => {
    const html = readFileSync(join(__dirname, '../../../frontend/index.html'), 'utf8');
    expect(html).toContain('id="expansion-center-owner-card"');
    expect(html).toContain('المستخدم دلوقتي:');
    expect(html).toContain('اللينك الشغال:');
    expect(html).toContain('تفعيل ونقل');
    expect(html).toContain('السابق المحفوظ للرجوع: لسه مفيش سابق');
    expect(html).toContain('disabled aria-disabled="true" title="لسه مفيش سابق محفوظ');
    expect(html).toContain("svc.id==='domain'?'open':''");
    expect(html).toContain("apiGet('/admin/expansion-center/status')");
  });
});
