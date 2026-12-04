/**
 * R49 — MailerService IPv4 resolution.
 *
 * The live failure (2026-12-05): POST /auth/register-email -> 500
 * «Connection timeout» on Gmail SMTP (587 and 465), no email arrived.
 * nodemailer 6.10.1 has no `lookup` transport option and resolves the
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
 *     connect — the base defect, reproduced.
 *
 * No real credentials are used anywhere: the stub accepts any AUTH.
 */
import * as net from 'net';
import * as dns from 'dns';
import * as nodemailer from 'nodemailer';
import { MailerService } from './mailer.service';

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

  it('sends via the IPv4 stub when nodemailer raw DNS is blocked', async () => {
    // Simulate the sandboxed container: nodemailer's own
    // dns.Resolver queries fail. The fix must not depend on them.
    const orig4 = dns.Resolver.prototype.resolve4;
    const orig6 = dns.Resolver.prototype.resolve6;
    const refuse = (cb: (err: Error) => void) =>
      cb(Object.assign(new Error('query refused'), { code: 'ECONNREFUSED' }));
    dns.Resolver.prototype.resolve4 = function (_h: string, cb: (err: Error) => void) {
      refuse(cb);
    } as typeof orig4;
    dns.Resolver.prototype.resolve6 = function (_h: string, cb: (err: Error) => void) {
      refuse(cb);
    } as typeof orig6;
    try {
      const svc = new MailerService();
      const code = '123456';
      const res = await svc.sendActivationCode('r49-test@example.test', code, 'اختبار اختبار');
      expect(res).toEqual({ sent: true, transport: 'smtp' });
      expect(stub.messages.length).toBe(1);
      expect(stub.messages[0]).toContain(code);
      expect(stub.messages[0]).toContain('r49-test@example.test');
    } finally {
      dns.Resolver.prototype.resolve4 = orig4;
      dns.Resolver.prototype.resolve6 = orig6;
    }
  });

  it('BASE behaviour fails under the same blocked-DNS condition', async () => {
    // The old code: plain nodemailer transport with the hostname.
    // With the Resolver blocked it falls back to dns.lookup and
    // takes the FIRST address — ::1 on this VM — where nothing
    // listens (or a gateway IP that drops raw TCP). Either way the
    // send must fail: that is the live failure, reproduced.
    const orig4 = dns.Resolver.prototype.resolve4;
    const orig6 = dns.Resolver.prototype.resolve6;
    const refuse = (cb: (err: Error) => void) =>
      cb(Object.assign(new Error('query refused'), { code: 'ECONNREFUSED' }));
    dns.Resolver.prototype.resolve4 = function (_h: string, cb: (err: Error) => void) {
      refuse(cb);
    } as typeof orig4;
    dns.Resolver.prototype.resolve6 = function (_h: string, cb: (err: Error) => void) {
      refuse(cb);
    } as typeof orig6;
    try {
      const before = stub.messages.length;
      const transport = nodemailer.createTransport({
        host: 'localhost',
        port: stub.port,
        secure: false,
        auth: { user: 'u', pass: 'p' },
        connectionTimeout: 8000,
      });
      await expect(
        transport.sendMail({ from: 'a@b.c', to: 'c@d.e', subject: 't', text: 'hi' }),
      ).rejects.toThrow();
      expect(stub.messages.length).toBe(before);
      transport.close();
    } finally {
      dns.Resolver.prototype.resolve4 = orig4;
      dns.Resolver.prototype.resolve6 = orig6;
    }
  }, 15000);
});
