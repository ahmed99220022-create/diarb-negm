import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import * as dns from 'dns';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';

/**
 * R35 — real email for activation codes (Ahmed 2026-12-02: «عاوز كل
 * حاجة حقيقية حتى الايميل يكون حقيقي مش وهمي»).
 *
 * Provider: Gmail SMTP via app password — smtp.gmail.com:587
 * (MAIL_HOST / MAIL_PORT / MAIL_SECURE / MAIL_USER / MAIL_PASS /
 * MAIL_FROM all live in Railway env vars only; see backend/EMAIL.md).
 * The transport is plain SMTP via nodemailer, so any other SMTP
 * provider works by changing env vars only — no code change.
 *
 * R49 — FORCE IPv4 (Ahmed's live failure 2026-12-05: POST
 * /auth/register-email returned 500 «Connection timeout» on both
 * 587 and 465; no activation email ever arrived). Root cause:
 * nodemailer resolves the SMTP host itself with raw DNS queries
 * (dns.Resolver.resolve4/resolve6) and connects to the FIRST
 * address its container DNS returns — in a sandboxed container
 * (Railway, and this VM's egress proxy too) that address can be an
 * IPv6 address with no route, or a gateway/proxy IP that drops raw
 * TCP, so the connect times out even though the host HAS a working
 * IPv4 address. Passing a `lookup` option does NOT help:
 * nodemailer 6.10.1 has no such transport option (it builds its own
 * connect opts and resolves the host before net.connect). So we
 * resolve the host to IPv4 OURSELVES with getaddrinfo
 * (dns.lookup family 4 — the same resolver the DB driver uses, and
 * the one that honours /etc/hosts) and hand nodemailer a literal
 * IPv4 address as `host`, with `tls.servername` set to the real
 * hostname so TLS SNI and certificate verification still use it.
 * Resolution is fresh on every send (no cached IP can go stale).
 * Verified locally: with a dual-stack hostname and an IPv4-only
 * SMTP stub, the old code connected to the container-DNS address
 * and failed, while the fixed code connected to 127.0.0.1 and sent.
 * If Railway still times out after this fix, the cause is outbound
 * SMTP being blocked at the network level (not DNS) — the only
 * remaining route then is an HTTPS email API, not more SMTP tuning.
 *
 * Transports, in order:
 *  1. SMTP — when MAIL_HOST is set. Used in production (Railway).
 *  2. File outbox — when MAIL_HOST is NOT set AND NODE_ENV is not
 *     'production'. The email (including the code) is appended as one
 *     JSON line to <MAIL_OUTBOX_DIR>/outbox.jsonl so the E2E harness
 *     can retrieve it through the test-only endpoint
 *     GET /auth/_test/last-code. NEVER used in production.
 *  3. Fail closed — MAIL_HOST unset AND NODE_ENV === 'production':
 *     sendActivationCode THROWS. The activation code must never fall
 *     back to being returned in an API response (the R34 behaviour
 *     this round removes).
 *
 * Secrets live ONLY in env vars (same pattern as DATABASE_URL on
 * Railway). Nothing here reads or logs a code, a password or a key.
 */
@Injectable()
export class MailerService {
  private readonly log = new Logger(MailerService.name);
  private readonly from: string;
  private readonly outboxDir: string;
  private readonly smtpHost: string | undefined;
  private readonly smtpPort: number;
  private readonly smtpSecure: boolean;
  private readonly smtpUser: string | undefined;
  private readonly smtpPass: string;

  constructor() {
    this.from = process.env.MAIL_FROM ?? 'Diarb Negm <no-reply@diarb-negm.local>';
    this.outboxDir =
      process.env.MAIL_OUTBOX_DIR ?? path.join(process.cwd(), 'mail-outbox');
    this.smtpHost = process.env.MAIL_HOST || undefined;
    this.smtpPort = Number(process.env.MAIL_PORT ?? 587);
    this.smtpSecure = process.env.MAIL_SECURE === 'true';
    this.smtpUser = process.env.MAIL_USER || undefined;
    this.smtpPass = process.env.MAIL_PASS ?? '';
  }

  /** True when a real SMTP transport is configured. */
  isSmtp(): boolean {
    return this.smtpHost !== undefined;
  }

  /**
   * R49 — resolve the SMTP host to an IPv4 address with getaddrinfo.
   * A literal IP as `host` makes nodemailer skip its own resolution
   * (it short-circuits for IPs) and connect straight to IPv4. An
   * already-literal host is returned unchanged. Throws when the host
   * has no IPv4 address — the send then fails closed instead of
   * timing out against an unreachable IPv6/gateway address.
   */
  async resolveSmtpIpv4(host: string): Promise<string> {
    if (net.isIP(host)) return host;
    const { address } = await dns.promises.lookup(host, { family: 4 });
    return address;
  }

  /**
   * R49 — build a transport for THIS send, against a freshly resolved
   * IPv4 address. `tls.servername` keeps TLS SNI / certificate
   * checks on the real hostname even though `host` is a literal IP.
   */
  private async getTransporter(): Promise<nodemailer.Transporter> {
    const host = this.smtpHost as string;
    const ipv4 = await this.resolveSmtpIpv4(host);
    return nodemailer.createTransport({
      host: ipv4,
      port: this.smtpPort,
      secure: this.smtpSecure,
      auth: this.smtpUser
        ? { user: this.smtpUser, pass: this.smtpPass }
        : undefined,
      // R49: `host` is a literal IP, so TLS SNI / certificate checks
      // must use the real hostname. nodemailer copies options.tls
      // into the TLS socket opts on BOTH the secure (465) and the
      // STARTTLS-upgrade (587) paths, so tls.servername covers both.
      // (A top-level `servername` option works at runtime too, but it
      // is missing from @types/nodemailer 6.4.17, so tls.servername
      // is the type-clean way to pass it.)
      tls: { servername: host },
    });
  }

  async sendActivationCode(
    email: string,
    code: string,
    fullName: string,
  ): Promise<{ sent: boolean; transport: 'smtp' | 'file' }> {
    const subject = 'كود تفعيل حسابك في منصة ديرب نجم';
    const text =
      `أهلًا ${fullName || 'بك'}،\n\n` +
      `كود تفعيل حسابك في «المنصة الخدمية - ديرب نجم» هو:\n\n${code}\n\n` +
      `الكود صالح لمدة 10 دقائق. أدخله في التطبيق لتفعيل حسابك.\n` +
      `إذا لم تطلب إنشاء هذا الحساب، تجاهل هذه الرسالة.`;
    const html =
      `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8">` +
      `<p>أهلًا ${escapeHtml(fullName || 'بك')}،</p>` +
      `<p>كود تفعيل حسابك في «المنصة الخدمية - ديرب نجم» هو:</p>` +
      `<p dir="ltr" style="font-size:28px;font-weight:bold;letter-spacing:6px;text-align:center">${escapeHtml(code)}</p>` +
      `<p>الكود صالح لمدة 10 دقائق. أدخله في التطبيق لتفعيل حسابك.</p>` +
      `<p style="color:#666;font-size:13px">إذا لم تطلب إنشاء هذا الحساب، تجاهل هذه الرسالة.</p>` +
      `</div>`;

    if (this.smtpHost) {
      // R49: resolve IPv4 fresh for this send (see getTransporter).
      const transporter = await this.getTransporter();
      await transporter.sendMail({
        from: this.from,
        to: email,
        subject,
        text,
        html,
      });
      // Log the recipient only — never the code.
      this.log.log(`activation email sent via SMTP to ${email}`);
      return { sent: true, transport: 'smtp' };
    }

    if (process.env.NODE_ENV === 'production') {
      throw new ServiceUnavailableException(
        'Email service is not configured (MAIL_HOST) — cannot send activation email',
      );
    }

    // Non-production only: file outbox for the E2E harness.
    fs.mkdirSync(this.outboxDir, { recursive: true });
    const entry = {
      to: email,
      subject,
      code,
      at: new Date().toISOString(),
    };
    fs.appendFileSync(
      path.join(this.outboxDir, 'outbox.jsonl'),
      JSON.stringify(entry) + '\n',
    );
    this.log.log(`activation email written to file outbox for ${email}`);
    return { sent: true, transport: 'file' };
  }

  /**
   * Test-only helper: the latest file-outbox code for an email address.
   * Returns null when nothing was recorded (including whenever SMTP is
   * configured — the code then exists only in the real inbox).
   */
  lastFileCode(email: string): string | null {
    const file = path.join(this.outboxDir, 'outbox.jsonl');
    if (!fs.existsSync(file)) return null;
    const lines = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]) as { to?: string; code?: string };
        if (e.to === email && e.code) return String(e.code);
      } catch {
        // Skip a corrupt line; keep scanning older entries.
      }
    }
    return null;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
