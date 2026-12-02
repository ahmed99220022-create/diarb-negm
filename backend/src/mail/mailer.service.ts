import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import * as fs from 'fs';
import * as path from 'path';

/**
 * R35 — real email for activation codes (Ahmed 2026-12-02: «عاوز كل
 * حاجة حقيقية حتى الايميل يكون حقيقي مش وهمي»).
 *
 * Provider: Brevo (free tier, no card, no phone) — SMTP relay
 * smtp-relay.brevo.com:587, sender = a single verified sender address
 * (Ahmed's Gmail), verified by clicking a link Brevo emails to it.
 * No custom domain is required. Free quota: 300 emails/day.
 * See backend/EMAIL.md for the Railway env vars and the exact
 * Brevo setup steps. The transport is plain SMTP via nodemailer, so
 * any other SMTP provider (e.g. Mailjet) works by changing env vars
 * only — no code change.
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
  private transporter: nodemailer.Transporter | null = null;
  private readonly from: string;
  private readonly outboxDir: string;

  constructor() {
    this.from = process.env.MAIL_FROM ?? 'Diarb Negm <no-reply@diarb-negm.local>';
    this.outboxDir =
      process.env.MAIL_OUTBOX_DIR ?? path.join(process.cwd(), 'mail-outbox');
    if (process.env.MAIL_HOST) {
      this.transporter = nodemailer.createTransport({
        host: process.env.MAIL_HOST,
        port: Number(process.env.MAIL_PORT ?? 587),
        secure: process.env.MAIL_SECURE === 'true',
        auth: process.env.MAIL_USER
          ? { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS ?? '' }
          : undefined,
      });
    }
  }

  /** True when a real SMTP transport is configured. */
  isSmtp(): boolean {
    return this.transporter !== null;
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

    if (this.transporter) {
      await this.transporter.sendMail({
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
