// Fix E (2026-12-15): no raw PII/secrets in log sinks.
//
// Team E evidence FAIL: mailer.service.ts logged the raw recipient
// email on 6 lines and 59 console sinks logged raw error
// .message/.stack outside the 916a20f redaction choke point (Nest
// Logger sinks in push/reset/uploads did the same). These tests
// prove: (1) the central scrubber covers email/phone/token/code/
// payment shapes, (2) captured mailer + representative console logs
// carry no raw email/phone/token/code, (3) a source guard scans
// every non-spec sink statement so a future raw .message/.stack/
// ${email}/JSON payload fails CI instead of leaking.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { redactForLog, redactLogString } from './observability';
import { MailerService } from './mail/mailer.service';
import { acquireBootLeaderLock } from './boot-leader';

const EMAIL = 'victim.user+tag@example.test';
const PHONE = '01012345678';
const TOKEN = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';

describe('redactLogString coverage (Fix E)', () => {
  it('scrubs email, EG/intl/spaced phones, tokens, codes, card, IBAN', () => {
    const raw = [
      `mail to ${EMAIL} failed`,
      `phone ${PHONE} / +20 101 234 5678 / +44 20 7946 0958`,
      `Authorization: Bearer abc.def.ghi token=${TOKEN}`,
      `otp code is 123456, رمز التحقق 654321`,
      `card 4242 4242 4242 4242 iban EG380019000500000000263180002`,
      `postgres://user:s3cr3tpass@db.internal:5432/app?token=abc123`,
      `password="hunter2secret" email: ${EMAIL}`,
    ].join(' | ');
    const out = redactLogString(raw, 4000);
    for (const leak of [
      EMAIL,
      PHONE,
      '101 234 5678',
      '7946 0958',
      TOKEN,
      '123456',
      '654321',
      '4242',
      'EG380019',
      's3cr3tpass',
      'hunter2secret',
      'abc123',
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('[redacted-email]');
    expect(out).toContain('[redacted-phone]');
  });

  // Phase8-B L-1: the app's own credential shapes, BARE.
  it('scrubs bare dnr refresh, dn_refresh cookie, Supabase keys, VAPID, push endpoints', () => {
    const refresh =
      'dnr.123e4567-e89b-12d3-a456-426614174000.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab';
    const raw = [
      `refresh failed for ${refresh} retry`,
      `Cookie: dn_refresh=${refresh}; other=plainvalue`,
      `Set-Cookie: dn_refresh=${refresh}; HttpOnly; Path=/auth`,
      '{"dn_refresh":"' + refresh + '"}',
      'key sb_secret_AbCdEfGhIjKlMnOpQrStUv and sb_publishable_XyZ0123456789abcd',
      'vapid_private_key=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_a',
      'push https://fcm.googleapis.com/fcm/send/CAPABILITY-TOKEN-123 failed',
      'push https://web.push.apple.com/QCAPABILITY456 failed',
      'refresh_token=AbCdEfGh123456 access_token=XyZ987654321',
    ].join('\n');
    const out = redactLogString(raw, 4000);
    for (const leak of [
      refresh,
      'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      'sb_secret_',
      'sb_publishable_',
      'CAPABILITY-TOKEN-123',
      'QCAPABILITY456',
      'plainvalue',
      'AbCdEfGh123456',
      'XyZ987654321',
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('[redacted-refresh]');
    expect(out).toContain('fcm.googleapis.com/[redacted]');
  });

  it('redactForLog drops refresh/vapid/p256dh/endpoint keys entirely', () => {
    const out = redactForLog({
      refreshToken: 'dnr.x.y',
      vapidPrivateKey: 'secretkeyvalue',
      p256dh: 'BKeyMaterial',
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      count: 2,
    }) as Record<string, unknown>;
    expect(out.refreshToken).toBe('[redacted]');
    expect(out.vapidPrivateKey).toBe('[redacted]');
    expect(out.p256dh).toBe('[redacted]');
    expect(out.endpoint).toBe('[redacted]');
    expect(out.count).toBe(2);
  });

  it('redactForLog drops email/phone/address keys entirely', () => {
    const out = redactForLog({
      email: EMAIL,
      phone: PHONE,
      address: '12 Secret St',
      count: 3,
      note: `sent to ${EMAIL}`,
    }) as Record<string, unknown>;
    expect(out.email).toBe('[redacted]');
    expect(out.phone).toBe('[redacted]');
    expect(out.address).toBe('[redacted]');
    expect(out.count).toBe(3);
    expect(String(out.note)).not.toContain(EMAIL);
  });
});

describe('captured logs carry no raw PII (Fix E)', () => {
  it('mailer file-outbox log redacts the recipient and never logs the code', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-mail-'));
    const saved = { ...process.env };
    process.env.MAIL_OUTBOX_DIR = dir;
    process.env.NODE_ENV = 'test';
    for (const k of [
      'MAIL_HOST',
      'MAIL_USER',
      'GMAIL_CLIENT_ID',
      'GMAIL_CLIENT_SECRET',
      'GMAIL_REFRESH_TOKEN',
      'RAILWAY_ENVIRONMENT',
    ]) {
      delete process.env[k];
    }
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      jest
        .spyOn(Logger.prototype, m)
        .mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        }),
    );
    try {
      const mailer = new MailerService();
      const res = await mailer.sendActivationCode(EMAIL, '123456', 'Test User');
      expect(res.transport).toBe('file');
    } finally {
      spies.forEach((s) => s.mockRestore());
      process.env = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const joined = lines.join('\n');
    expect(joined).toContain('file outbox');
    expect(joined).not.toContain(EMAIL);
    expect(joined).not.toContain('123456');
    expect(joined).toContain('[redacted-email]');
  });

  it('representative console sink (boot-leader) redacts error PII', async () => {
    const lines: string[] = [];
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    try {
      const gate = await acquireBootLeaderLock({
        env: { BOOT_LEADER_LOCK: 'on', DATABASE_URL: 'postgres://u:p@h/db' },
        factory: () => ({
          connect: () => {
            return Promise.reject(
              new Error(
                `connect failed for ${EMAIL} phone ${PHONE} token=${TOKEN}`,
              ),
            );
          },
          query: () => Promise.resolve({ rows: [] }),
          end: () => Promise.resolve(undefined),
        }),
      });
      expect(gate.reason).toBe('lock-error');
    } finally {
      spy.mockRestore();
    }
    const joined = lines.join('\n');
    expect(joined).toContain('[boot-leader]');
    expect(joined).not.toContain(EMAIL);
    expect(joined).not.toContain(PHONE);
    expect(joined).not.toContain(TOKEN);
  });
});

describe('captured logs carry no bare app credentials (Phase8-B L-1)', () => {
  it('boot-leader sink redacts bare dnr/Supabase/push-endpoint in error', async () => {
    const refresh =
      'dnr.123e4567-e89b-12d3-a456-426614174000.SecretSecretSecret123456';
    const lines: string[] = [];
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    try {
      const gate = await acquireBootLeaderLock({
        env: { BOOT_LEADER_LOCK: 'on', DATABASE_URL: 'postgres://u:p@h/db' },
        factory: () => ({
          connect: () => {
            return Promise.reject(
              new Error(
                `failed ${refresh} sb_secret_AbCdEfGhIjKlMnOp ` +
                  'https://fcm.googleapis.com/fcm/send/CAPTOKEN999',
              ),
            );
          },
          query: () => Promise.resolve({ rows: [] }),
          end: () => Promise.resolve(undefined),
        }),
      });
      expect(gate.reason).toBe('lock-error');
    } finally {
      spy.mockRestore();
    }
    const joined = lines.join('\n');
    expect(joined).toContain('[boot-leader]');
    expect(joined).not.toContain(refresh);
    expect(joined).not.toContain('sb_secret_');
    expect(joined).not.toContain('CAPTOKEN999');
    expect(joined).toContain('[redacted-refresh]');
  });
});

describe('source guard: every log sink is redacted (Fix E)', () => {
  it('no non-spec sink statement logs raw .message/.stack/${email}/JSON/raw error', () => {
    const root = __dirname;
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts'))
          files.push(p);
      }
    };
    walk(root);
    const SINK =
      /(console\.(log|warn|error|info|debug)|this\.(log|logger)\.(log|warn|error|debug|verbose)|keyLogger\.warn)\s*\(/;
    const violations: string[] = [];
    let sinkCount = 0;
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!SINK.test(lines[i]) || lines[i].trim().startsWith('*')) continue;
        sinkCount += 1;
        let j = i;
        const stmt = [lines[i]];
        while (
          !lines[j].trimEnd().endsWith(';') &&
          j + 1 < lines.length &&
          j - i < 12
        ) {
          j += 1;
          stmt.push(lines[j]);
        }
        // Strip balanced redactLogString(...) spans, then whatever
        // dangerous expression remains is unredacted.
        let text = stmt.join('\n');
        for (;;) {
          const at = text.indexOf('redactLogString(');
          if (at === -1) break;
          let depth = 0;
          let k = at + 'redactLogString'.length;
          for (; k < text.length; k++) {
            if (text[k] === '(') depth += 1;
            else if (text[k] === ')') {
              depth -= 1;
              if (depth === 0) {
                k += 1;
                break;
              }
            }
          }
          text = text.slice(0, at) + 'REDACTED' + text.slice(k);
        }
        const bad =
          /\.message\b/.test(text) ||
          /\.stack\b/.test(text) ||
          /\$\{\s*email\s*\}/.test(text) ||
          /JSON\.stringify\(/.test(text) ||
          /,\s*e\s*\)/.test(text);
        if (bad) {
          violations.push(
            `${path.relative(root, file)}:${i + 1}: ${stmt[0].trim()}`,
          );
        }
        i = j;
      }
    }
    expect(sinkCount).toBeGreaterThan(100);
    expect(violations).toEqual([]);
  });
});
