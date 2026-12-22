// Stage5 security audit P2 fixes (2026-12-22) on cd20d046:
// P2-1 boot leader state off public /health(+ready);
// P2-2 import preview actor-bound + consumed in the import tx;
// P2-3 mail/WhatsApp quota release is partial (attempts consume
//      hour quota; distinct claim never deleted under a success);
// P2-4 ambiguous WhatsApp failure (5xx/408/network) keeps the
//      dedupe claim+quota — no duplicate paid resend;
// P2-5 external alert OPS/BACKUP webhook pairs are strict.
// Synthetic only: fake repos/senders, no network, no DB.
import * as fs from 'fs';
import * as path from 'path';
import { HealthController } from './app.module';
import { externalAlertConfig } from './reliability';
import { WhatsappService } from './whatsapp/whatsapp.module';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('P2-1 boot leader state is not public', () => {
  it('/health has no boot field', () => {
    const h = new HealthController().health() as Record<string, unknown>;
    expect(h).not.toHaveProperty('boot');
    expect(h.status).toBeDefined();
  });
  it('neither health handler emits boot', () => {
    const app = read('app.module.ts');
    expect(app).not.toContain('boot: getBootLeaderState()');
    expect(app).not.toContain('getBootLeaderState');
  });
});

describe('P2-5 external alert webhook pairs are strict', () => {
  it('OPS on + only BACKUP url = disabled (no reroute)', () => {
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/backup',
      }),
    ).toEqual({ enabled: false, url: null });
  });
  it('BACKUP on + only OPS url = disabled', () => {
    expect(
      externalAlertConfig({
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/ops',
      }),
    ).toEqual({ enabled: false, url: null });
  });
  it('matched pairs still work; OPS pair wins when set', () => {
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/ops',
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/backup',
      }),
    ).toEqual({ enabled: true, url: 'https://hooks.example.invalid/ops' });
    expect(
      externalAlertConfig({
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/backup',
      }),
    ).toEqual({ enabled: true, url: 'https://hooks.example.invalid/backup' });
  });
  it('OPS explicitly off does not fall through to BACKUP', () => {
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'false',
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/backup',
      }),
    ).toEqual({ enabled: false, url: null });
  });
});

describe('P2-2 import preview actor-bound + consumed (source pins)', () => {
  const catalog = read('catalog/catalog.module.ts');
  it('preview key and check include the actor', () => {
    expect(catalog).toContain(
      'product-import-preview:${vendorId}:${actorId}:${fingerprint}',
    );
    expect(catalog).toContain('v.actorId === actorId');
    expect(catalog).toContain('!v.consumedAt');
  });
  it('consumption happens inside the import transaction', () => {
    const tx = catalog.slice(
      catalog.indexOf('const outcome = await this.ds.transaction'),
      catalog.indexOf('if (outcome.replay)'),
    );
    expect(tx).toContain('consumeImportPreviewRecord');
    expect(tx.indexOf('pg_advisory_xact_lock')).toBeLessThan(
      tx.indexOf('consumeImportPreviewRecord'),
    );
    expect(catalog).toContain('consumedAt: new Date().toISOString()');
  });
  it('idempotent replay is actor-bound and needs no live preview', () => {
    expect(catalog).toContain('prior.actorId !== ownerId');
    expect(catalog).toContain('priorInTx.actorId !== ownerId');
    // Replay lookup precedes the preview requirement. (Union:
    // hasImportPreviewRecord folded into importPreviewRecord,
    // which also carries notify8's validRows subset check — same
    // ordering assertion, renamed callee.)
    expect(
      catalog.indexOf('const prior = await this.importBatchRecord'),
    ).toBeLessThan(
      catalog.indexOf('const previewRecord = await this.importPreviewRecord('),
    );
  });
});

describe('P2-3 mail quota partial release (source pins)', () => {
  const mailer = read('mail/mailer.service.ts');
  it('failure release returns day counter only, never deletes claim', () => {
    expect(mailer).not.toContain(
      "DELETE FROM app_config WHERE key = $1', [addrKey]",
    );
    const release = mailer.slice(
      mailer.indexOf('// Partial release on transport failure'),
    );
    expect(release.slice(0, 200)).toContain('await dec(dayKey)');
    expect(release.slice(0, 200)).not.toContain('dec(hourKey)');
    expect(release.slice(0, 200)).not.toContain('dec(distinctKey)');
  });
  it('in-memory fallback: failed entry counts hour+distinct, not day', () => {
    expect(mailer).toContain('entry.failed = true');
    expect(mailer).toContain('this.sendLog.filter((x) => !x.failed)');
  });
});

function waSvc(senderImpl: () => Promise<{ ok: boolean; status: number }>) {
  const store = new Map<string, unknown>([
    [
      'whatsapp',
      { enabled: true, senderNumber: '01000000000', verifyToken: 'x' },
    ],
  ]);
  const config = {
    findOne: jest.fn(({ where }: { where: { key: string } }) => {
      const v = store.get(where.key);
      return Promise.resolve(
        v === undefined ? null : { key: where.key, value: v },
      );
    }),
    create: jest.fn((d: unknown) => d),
    save: jest.fn((r: unknown) => Promise.resolve(r)),
  };
  const sender = jest.fn(senderImpl);
  const svc = new WhatsappService(
    config as never,
    {
      create: (d: unknown) => d,
      save: (r: unknown) => Promise.resolve(r),
    } as never,
    {
      findOne: () =>
        Promise.resolve({ id: 'u1', phone: '01091463109', status: 'active' }),
    } as never,
    { getRepository: () => ({}) } as never,
    sender as never,
  );
  return { svc, sender };
}

describe('P2-3/P2-4 WhatsApp failure policy', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'synthetic-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_APP_SECRET = 'synthetic-secret';
    process.env.WHATSAPP_PER_USER_HOUR_CAP = '2';
    delete process.env.WHATSAPP_GLOBAL_DAY_CAP;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('ambiguous 5xx: claim kept, immediate resend deduped (no duplicate paid)', async () => {
    const { svc, sender } = waSvc(() =>
      Promise.resolve({ ok: false, status: 502 }),
    );
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      ok: false,
      ambiguous: true,
    });
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      skipped: 'duplicate',
    });
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('network exception is ambiguous too', async () => {
    const { svc, sender } = waSvc(() => Promise.reject(new Error('timeout')));
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      ok: false,
      error: 'send-failed',
      ambiguous: true,
    });
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      skipped: 'duplicate',
    });
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('definitive 4xx: claim released for retry but hour attempt quota is consumed', async () => {
    let call = 0;
    const { svc, sender } = waSvc(() => {
      call++;
      return Promise.resolve(
        call <= 2 ? { ok: false, status: 400 } : { ok: true, status: 200 },
      );
    });
    // Two definitive failures: each retry reaches Meta (claim
    // released) but consumes the per-user hour cap of 2...
    expect((await svc.sendNotification('u1', 't', 'b')).ok).toBe(false);
    expect((await svc.sendNotification('u1', 't', 'b')).ok).toBe(false);
    // ...so the third attempt is rate-limited, not amplified.
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      skipped: 'rate-limited-user-hour',
    });
    expect(sender).toHaveBeenCalledTimes(2);
  });
});
