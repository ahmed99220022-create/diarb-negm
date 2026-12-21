/**
 * R49 — MailerService IPv4 resolution.
 *
 * The live failure (2026-12-05): POST /auth/register-email -> 500
 * «Connection timeout» on Gmail SMTP (587 and 465), no email arrived.
 * nodemailer 6.10.1 (then) had no `lookup` transport option and resolved the
 * host itself with raw DNS queries, connecting to the FIRST address
 * its container DNS returns — which in a sandboxed container can be
 * an IPv6 address with no route or a gateway/proxy IP that drops raw
 * TCP. The fix resolves the host to IPv4 with getaddrinfo
 * (dns.lookup family 4) and hands nodemailer a literal IPv4.
 *
 * These tests prove, against an IPv4-only SMTP stub on 127.0.0.1:
 *  1. resolveSmtpIpv4 returns a literal IPv4 for a dual-stack name.
 *  2. With nodemailer's raw-DNS Resolver stubbed to fail (the
 *     sandboxed-container condition), the FIXED send still delivers.
 *  3. Under that SAME stubbed condition, a plain nodemailer
 *     transport with the hostname (the BASE behaviour) fails to
 *     connect — the base defect, reproduced. The BASE test also
 *     pins nodemailer's getaddrinfo fallback (dns.lookup) to an
 *     IPv6-only answer for a non-resolvable `.invalid` host:
 *     without that pin the outcome depends on the machine (see
 *     the BASE test — D455, first real CircleCI run).
 *
 * No real credentials are used anywhere: the stub accepts any AUTH.
 */
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import * as dns from 'dns';
import * as nodemailer from 'nodemailer';
import { ServiceUnavailableException } from '@nestjs/common';
import { MailerService } from './mailer.service';

/** جولة إصلاح تدقيق الأدوار (F26): فشل إرسال كود التفعيل يجب أن
 *  يكون 503 صريحًا برسالة واضحة — لا Error عاديًا يتحول إلى 500
 *  «Internal server error» مبهمة. */
async function expect503(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect((e as ServiceUnavailableException).getStatus()).toBe(503);
    expect((e as Error).message).toContain('تعذّر إرسال كود التفعيل');
    return;
  }
  throw new Error('expected the send to fail with 503');
}

/** Minimal SMTP stub: 220 / EHLO / AUTH LOGIN / MAIL / RCPT / DATA / QUIT. */
class SmtpStub {
  private server: net.Server;
  public port = 0;
  public messages: string[] = [];
  public connections = 0;

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.server = net.createServer((sock) => {
        this.connections += 1;
        sock.write('220 stub ESMTP\r\n');
        let dataMode = false;
        let data = '';
        let authStep = 0;
        sock.on('data', (chunk: Buffer) => {
          const s = chunk.toString();
          if (dataMode) {
            data += s;
            if (data.includes('\r\n.\r\n')) {
              this.messages.push(data);
              dataMode = false;
              data = '';
              sock.write('250 OK queued\r\n');
            }
            return;
          }
          const cmd = s.trim().toUpperCase();
          if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) {
            sock.write('250-stub\r\n250 AUTH LOGIN PLAIN\r\n');
          } else if (cmd.startsWith('AUTH LOGIN')) {
            authStep = 1;
            sock.write('334 VXNlcm5hbWU6\r\n');
          } else if (authStep === 1) {
            authStep = 2;
            sock.write('334 UGFzc3dvcmQ6\r\n');
          } else if (authStep === 2) {
            authStep = 0;
            sock.write('235 OK\r\n');
          } else if (cmd.startsWith('MAIL FROM') || cmd.startsWith('RCPT TO')) {
            sock.write('250 OK\r\n');
          } else if (cmd.startsWith('DATA')) {
            dataMode = true;
            sock.write('354 Go ahead\r\n');
          } else if (cmd.startsWith('QUIT')) {
            sock.write('221 Bye\r\n');
            sock.end();
          } else if (cmd) {
            sock.write('250 OK\r\n');
          }
        });
        sock.on('error', () => undefined);
      });
      // IPv4 ONLY on purpose: the whole point is the host also
      // resolves to ::1, and only the IPv4 listener exists.
      this.server.listen(0, '127.0.0.1', () => {
        this.port = (this.server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

/**
 * Simulate the sandboxed container: nodemailer's own raw-DNS
 * Resolver queries (resolve4/resolve6) are refused. Returns a
 * restore function. Shared by the FIXED and BASE tests so both
 * really run under the same blocked-DNS condition.
 */
function blockNodemailerRawDns(): () => void {
  const orig4 = dns.Resolver.prototype.resolve4;
  const orig6 = dns.Resolver.prototype.resolve6;
  const refuse = (cb: (err: Error) => void) =>
    cb(Object.assign(new Error('query refused'), { code: 'ECONNREFUSED' }));
  dns.Resolver.prototype.resolve4 = function (
    _h: string,
    cb: (err: Error) => void,
  ) {
    refuse(cb);
  } as typeof orig4;
  dns.Resolver.prototype.resolve6 = function (
    _h: string,
    cb: (err: Error) => void,
  ) {
    refuse(cb);
  } as typeof orig6;
  return () => {
    dns.Resolver.prototype.resolve4 = orig4;
    dns.Resolver.prototype.resolve6 = orig6;
  };
}

describe('MailerService (R49 IPv4)', () => {
  const OLD_ENV = { ...process.env };
  let stub: SmtpStub;

  beforeEach(async () => {
    stub = new SmtpStub();
    await stub.start();
    process.env.MAIL_HOST = 'localhost';
    process.env.MAIL_PORT = String(stub.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_USER = 'test-user';
    process.env.MAIL_PASS = 'test-pass-never-real';
    process.env.MAIL_FROM = 'Diarb Negm <test@example.test>';
    process.env.MAIL_OUTBOX_DIR = '/tmp/r49-mail-outbox-test';
  });

  afterEach(async () => {
    process.env = { ...OLD_ENV };
    await stub.stop();
  });

  it('resolveSmtpIpv4 returns 127.0.0.1 for dual-stack localhost', async () => {
    const svc = new MailerService();
    await expect(svc.resolveSmtpIpv4('localhost')).resolves.toBe('127.0.0.1');
  });

  it('resolveSmtpIpv4 returns a literal IP unchanged', async () => {
    const svc = new MailerService();
    await expect(svc.resolveSmtpIpv4('127.0.0.1')).resolves.toBe('127.0.0.1');
  });

  it('SMTP failure is a 503, not a bare 500 (F26)', async () => {
    // Dead port on localhost: connection refused, fast and local.
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = '1';
    process.env.MAIL_SECURE = 'false';
    delete process.env.GMAIL_CLIENT_ID;
    delete process.env.GMAIL_CLIENT_SECRET;
    delete process.env.GMAIL_REFRESH_TOKEN;
    const svc = new MailerService();
    await expect503(
      svc.sendActivationCode(
        'f26-test@example.test',
        '123456',
        'اختبار اختبار',
      ),
    );
  });

  it('sends via the IPv4 stub when nodemailer raw DNS is blocked', async () => {
    // Simulate the sandboxed container: nodemailer's own
    // dns.Resolver queries fail. The fix must not depend on them.
    const restoreRawDns = blockNodemailerRawDns();
    try {
      const svc = new MailerService();
      const code = '123456';
      const res = await svc.sendActivationCode(
        'r49-test@example.test',
        code,
        'اختبار اختبار',
      );
      expect(res).toEqual({ sent: true, transport: 'smtp' });
      expect(stub.messages.length).toBe(1);
      expect(stub.messages[0]).toContain(code);
      expect(stub.messages[0]).toContain('r49-test@example.test');
    } finally {
      restoreRawDns();
    }
  });

  describe('MailerService (R50 Gmail API)', () => {
    const OLD_ENV = { ...process.env };
    const OLD_FETCH = globalThis.fetch;
    type FetchInit = {
      method?: string;
      headers: Record<string, string>;
      body?: string;
      signal: AbortSignal;
    };

    const gmailEnv = () => {
      delete process.env.MAIL_HOST;
      process.env.GMAIL_CLIENT_ID = 'test-client-id';
      process.env.GMAIL_CLIENT_SECRET = 'test-client-secret';
      process.env.GMAIL_REFRESH_TOKEN = 'test-refresh-token-never-real';
      process.env.MAIL_FROM = 'Diarb Negm <test@example.test>';
      process.env.MAIL_OUTBOX_DIR = '/tmp/r50-mail-outbox-test';
      process.env.NODE_ENV = 'test';
    };

    /** Fake fetch: token endpoint returns a token, send endpoint records. */
    const stubFetch = (
      opts: {
        tokenStatus?: number;
        sendStatus?: number;
        tokenBody?: Record<string, unknown>;
      } = {},
    ) => {
      const calls: { url: string; init: FetchInit }[] = [];
      globalThis.fetch = jest.fn((url: string, init: FetchInit) => {
        calls.push({ url, init });
        if (url.includes('oauth2.googleapis.com/token')) {
          return Promise.resolve({
            ok: (opts.tokenStatus ?? 200) < 300,
            status: opts.tokenStatus ?? 200,
            json: () =>
              Promise.resolve(
                opts.tokenBody ?? { access_token: 'tok-1', expires_in: 3600 },
              ),
          });
        }
        if (url.includes('gmail.googleapis.com')) {
          return Promise.resolve({
            ok: (opts.sendStatus ?? 200) < 300,
            status: opts.sendStatus ?? 200,
          });
        }
        return Promise.reject(new Error('unexpected fetch URL: ' + url));
      }) as unknown as typeof fetch;
      return calls;
    };

    afterEach(() => {
      process.env = { ...OLD_ENV };
      globalThis.fetch = OLD_FETCH;
    });

    it('sends via the Gmail API and returns transport gmail-api', async () => {
      gmailEnv();
      const calls = stubFetch();
      const svc = new MailerService();
      const code = '654321';
      const res = await svc.sendActivationCode(
        'r50-test@example.test',
        code,
        'اختبار اختبار',
      );
      expect(res).toEqual({ sent: true, transport: 'gmail-api' });
      expect(svc.isGmailApi()).toBe(true);
      expect(calls.length).toBe(2);
      expect(calls[0].url).toBe('https://oauth2.googleapis.com/token');
      expect(String(calls[0].init.body)).toContain('grant_type=refresh_token');
      expect(calls[1].url).toBe(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      );
      expect(calls[1].init.headers.Authorization).toBe('Bearer tok-1');
      const raw = (JSON.parse(calls[1].init.body ?? '{}') as { raw: string })
        .raw;
      const decoded = Buffer.from(raw, 'base64url').toString('utf8');
      expect(decoded).toContain('r50-test@example.test');
      expect(decoded).toContain(code);
      expect(decoded).toContain('كود تفعيل');
      expect(decoded).toContain('Content-Type: text/html');
    });

    it('caches the access token across sends', async () => {
      gmailEnv();
      const calls = stubFetch();
      const svc = new MailerService();
      await svc.sendActivationCode('a@example.test', '111111', 'ا ا');
      await svc.sendActivationCode('b@example.test', '222222', 'ا ا');
      const tokenCalls = calls.filter((c) =>
        c.url.includes('oauth2.googleapis.com/token'),
      );
      expect(tokenCalls.length).toBe(1);
      expect(calls.length).toBe(3); // 1 token refresh + 2 sends
    });

    it('Gmail API takes priority over SMTP when both are configured', async () => {
      gmailEnv();
      process.env.MAIL_HOST = 'localhost';
      process.env.MAIL_PORT = '2525';
      const calls = stubFetch();
      const svc = new MailerService();
      const res = await svc.sendActivationCode(
        'r50-test@example.test',
        '333333',
        'اختبار اختبار',
      );
      expect(res.transport).toBe('gmail-api');
      expect(calls.some((c) => c.url.includes('gmail.googleapis.com'))).toBe(
        true,
      );
    });

    it('token refresh failure fails closed with 503, not a bare 500 (F26)', async () => {
      gmailEnv();
      stubFetch({ tokenStatus: 400 });
      const svc = new MailerService();
      await expect503(
        svc.sendActivationCode('r50-test@example.test', '444444', 'ا ا'),
      );
      expect(
        fs.existsSync(path.join('/tmp/r50-mail-outbox-test', 'outbox.jsonl')),
      ).toBe(false);
    });

    it('Gmail send failure is a 503, not a bare 500, and never falls through to file (F26; SMTP fallback is reliability7 P1-5 when configured)', async () => {
      gmailEnv();
      stubFetch({ sendStatus: 403 });
      const svc = new MailerService();
      await expect503(
        svc.sendActivationCode('r50-test@example.test', '555555', 'ا ا'),
      );
    });

    it('isGmailApi is false when any Gmail var is missing', () => {
      gmailEnv();
      delete process.env.GMAIL_REFRESH_TOKEN;
      expect(new MailerService().isGmailApi()).toBe(false);
    });

    it('passes an AbortSignal to both Gmail API fetches (R51)', async () => {
      gmailEnv();
      const calls = stubFetch();
      const svc = new MailerService();
      await svc.sendActivationCode('r51-test@example.test', '777777', 'ا ا');
      expect(calls.length).toBe(2);
      for (const c of calls) {
        expect(c.init.signal).toBeInstanceOf(AbortSignal);
        expect(c.init.signal.aborted).toBe(false);
      }
    });

    it('a hung Gmail API send fails fast with a 503 timeout error (R51 + F26)', async () => {
      gmailEnv();
      jest.useFakeTimers();
      try {
        globalThis.fetch = jest.fn((url: string, init: FetchInit) => {
          if (url.includes('oauth2.googleapis.com/token')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () =>
                Promise.resolve({ access_token: 'tok-1', expires_in: 3600 }),
            });
          }
          // Hang until aborted, like a stalled Google endpoint.
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('This operation was aborted');
              e.name = 'AbortError';
              reject(e);
            });
          });
        }) as unknown as typeof fetch;
        const svc = new MailerService();
        const p = svc.sendActivationCode(
          'r51-test@example.test',
          '666666',
          'ا ا',
        );
        const assertion = expect503(p);
        // Reliability7 P1-5: 2 attempts x 15s timeout + backoff.
        await jest.advanceTimersByTimeAsync(31_000);
        await assertion;
      } finally {
        jest.useRealTimers();
      }
    });

    it('checkTransport reports reachable when the token refresh succeeds (F26)', async () => {
      gmailEnv();
      stubFetch();
      const svc = new MailerService();
      await expect(svc.checkTransport()).resolves.toEqual({
        transport: 'gmail-api',
        configured: true,
        reachable: true,
        stage: 'token-refresh',
      });
    });

    it('checkTransport reports unreachable when the token refresh fails (F26)', async () => {
      gmailEnv();
      stubFetch({ tokenStatus: 400 });
      const svc = new MailerService();
      await expect(svc.checkTransport()).resolves.toEqual({
        transport: 'gmail-api',
        configured: true,
        reachable: false,
        stage: 'token-refresh',
      });
    });

    it('checkTransport forces a fresh refresh and does not trust a cached token (F26)', async () => {
      gmailEnv();
      stubFetch();
      const svc = new MailerService();
      // First send caches a valid token…
      await svc.sendActivationCode('a@example.test', '111111', 'ا ا');
      // …then the stored refresh token goes bad: the diagnostic must
      // prove it with a fresh refresh, not report the cached token.
      stubFetch({ tokenStatus: 400 });
      await expect(svc.checkTransport()).resolves.toEqual({
        transport: 'gmail-api',
        configured: true,
        reachable: false,
        stage: 'token-refresh',
      });
    });

    it('checkTransport reports not-configured when no transport is set (F26)', async () => {
      gmailEnv();
      delete process.env.GMAIL_CLIENT_ID;
      delete process.env.GMAIL_CLIENT_SECRET;
      delete process.env.GMAIL_REFRESH_TOKEN;
      const svc = new MailerService();
      await expect(svc.checkTransport()).resolves.toEqual({
        transport: 'none',
        configured: false,
        reachable: false,
        stage: 'not-configured',
      });
    });
  });

  it('BASE behaviour fails under the same blocked-DNS condition', async () => {
    // The old code: plain nodemailer transport with the hostname.
    // With the Resolver blocked, nodemailer (6.10.1 then; re-verified
    // on 10.6.6 in slice C) falls back to
    // dns.lookup(host, { all: true }), drops address families the
    // machine has no external interface for, and connects to the
    // FIRST remaining address. That made this test environment-
    // dependent (D455, first real CircleCI run, pipeline #5):
    // with host 'localhost' this VM's lookup returns ::1 first and
    // an external IPv6 interface exists, so the base transport
    // dialled ::1 (nothing listening) and failed as intended; on
    // CircleCI (no external IPv6) ::1 was filtered out, 127.0.0.1
    // was dialled, the stub answered 250 OK, and the test failed.
    //
    // Pin the whole live condition instead of inheriting it from
    // the machine: raw DNS refused (same helper as the FIXED
    // test) AND getaddrinfo answering IPv6-only (::1, where the
    // IPv4-only stub does not listen) for a `.invalid` host that
    // can never resolve for real. Every branch then fails
    // deterministically: IPv6-capable machines dial ::1 and are
    // refused (ECONNREFUSED); IPv4-only machines filter ::1 out
    // and fall back to the unresolvable hostname
    // (ENOTFOUND/EAI_AGAIN, or the pinned lookup still yields
    // ::1); machines with no usable IPv6 loopback at all fail
    // the ::1 connect itself with EADDRNOTAVAIL (D455 delta,
    // CircleCI pipeline #7: `connect EADDRNOTAVAIL ::1:<port>`).
    // All four are connect/DNS failures before any SMTP bytes,
    // so accepting them does not weaken the proof: the send
    // must still reject and the stub must still receive
    // nothing. A unique host also keeps nodemailer's 5-minute
    // DNS cache out of the picture.
    const restoreRawDns = blockNodemailerRawDns();
    // Stub the REAL dns module exports: assigning to the
    // `import * as dns` namespace copy would not reach nodemailer.
    const dnsModule = createRequire(__filename)('dns') as typeof dns;
    const origLookup = dnsModule.lookup;
    dnsModule.lookup = ((
      _host: string,
      options:
        | dns.LookupOptions
        | ((err: Error | null, address: string, family: number) => void),
      cb?: (
        err: Error | null,
        address: string | dns.LookupAddress[],
        family?: number,
      ) => void,
    ) => {
      if (typeof options === 'function') {
        options(null, '::1', 6);
      } else if (options?.all) {
        cb?.(null, [{ address: '::1', family: 6 }]);
      } else {
        cb?.(null, '::1', 6);
      }
    }) as typeof origLookup;
    try {
      const before = stub.messages.length;
      const transport = nodemailer.createTransport({
        host: 'smtp-blocked-dns.invalid',
        port: stub.port,
        secure: false,
        auth: { user: 'u', pass: 'p' },
        connectionTimeout: 8000,
      });
      await expect(
        transport.sendMail({
          from: 'a@b.c',
          to: 'c@d.e',
          subject: 't',
          text: 'hi',
        }),
      ).rejects.toThrow(/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EADDRNOTAVAIL/);
      expect(stub.messages.length).toBe(before);
      transport.close();
    } finally {
      dnsModule.lookup = origLookup;
      restoreRawDns();
    }
  }, 15000);

  it('checkTransport reports reachable SMTP against the stub (F26)', async () => {
    delete process.env.GMAIL_CLIENT_ID;
    delete process.env.GMAIL_CLIENT_SECRET;
    delete process.env.GMAIL_REFRESH_TOKEN;
    const svc = new MailerService();
    await expect(svc.checkTransport()).resolves.toEqual({
      transport: 'smtp',
      configured: true,
      reachable: true,
      stage: 'smtp-connect',
    });
  });

  it('checkTransport reports unreachable SMTP on a dead port (F26)', async () => {
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = '1';
    delete process.env.GMAIL_CLIENT_ID;
    delete process.env.GMAIL_CLIENT_SECRET;
    delete process.env.GMAIL_REFRESH_TOKEN;
    const svc = new MailerService();
    await expect(svc.checkTransport()).resolves.toEqual({
      transport: 'smtp',
      configured: true,
      reachable: false,
      stage: 'smtp-connect',
    });
  });
});
