import {
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { redactLogString } from '../observability';
import * as nodemailer from 'nodemailer';
import * as dns from 'dns';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes, createHmac } from 'crypto';
import {} from '../common';
import { isUndeliverableEmailDomain } from '../email-domain';
import { isProductionLike, testAffordancesAllowed } from '../prod-env';
import { opsBool } from '../env-bool';
import {
  recordOpsOutcome,
  remainingDrainBudgetMs,
  sanitizeBoundedInt,
} from '../reliability';
import { createHash } from 'crypto';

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
 * IPv4 address. Passing a `lookup` option did NOT help then:
 * nodemailer 6.10.1 had no such transport option (it built its own
 * connect opts and resolved the host before net.connect).
 * nodemailer 10.6.6 (dependency remediation, slice C) does expose
 * `lookup`/`servername` in its bundled types, but the literal-IPv4
 * path below is retained unchanged and re-verified against 10.6.6
 * (mailer.service.spec.ts) rather than switching transport
 * strategy inside a dependency bump. So we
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
 * R50 — GMAIL API OVER HTTPS (2026-12-05): the migration off
 * Railway. Verified 2026-12-05: NO no-card free host allows
 * outbound SMTP to Gmail on 587 — Railway blocks SMTP on Free /
 * Trial / Hobby plans (our own live failure), Render blocks ports
 * 25/465/587 on free web services (official docs), Koyeb and
 * Fly.io both require a credit card for a sustained free tier
 * (Koyeb: $29 pre-auth hold; Fly.io: $1 starter credit only, $5/mo
 * credit needs a card), and Zeabur's shared cluster takes no new
 * projects since 15 Mar 2026. So the email fix CANNOT be "another
 * host + SMTP": it has to be an HTTPS email API, which travels on
 * port 443 and is never blocked. The Gmail API is the chosen one:
 * the sender is Ahmed's own Gmail (no custom domain, no card, no
 * third-party account approval — unlike Brevo/Mailjet, both closed),
 * and it needs only three env vars (GMAIL_CLIENT_ID /
 * GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN, from a Google Cloud
 * OAuth client — see backend/EMAIL.md). No new npm dependency:
 * Node 24's global fetch does the two HTTPS calls (token refresh +
 * messages.send). The code is the same activation email (same
 * subject, same text/html, same 10-minute code) — only the
 * transport changes.
 *
 * Transports, in order (R50):
 *  0. Gmail API — when GMAIL_CLIENT_ID + GMAIL_CLIENT_SECRET +
 *     GMAIL_REFRESH_TOKEN are all set. Used in production (Railway,
 *     since R50 — the Render move was abandoned: Render demands a
 *     card). It takes priority over SMTP whenever it is configured.
 *  1. SMTP — when MAIL_HOST is set. Fallback only (blocked on
 *     Railway Free/Trial and on Render free).
 *  2. File outbox — explicit local dev/test on a non-production-like
 *     env only (prod-env.ts). The email (including the code) is
 *     appended as one JSON line to <MAIL_OUTBOX_DIR>/outbox.jsonl so
 *     the E2E harness can retrieve it through the test-only endpoint
 *     GET /auth/_test/last-code. NEVER used in production-like envs
 *     (Railway markers count, NODE_ENV or not) or bare boots.
 *  3. Fail closed — no real transport outside local dev/test:
 *     sendActivationCode THROWS. The activation code must never fall
 *     back to being returned in an API response (the R34 behaviour
 *     this round removes).
 *
 * Secrets live ONLY in env vars (same pattern as DATABASE_URL on
 * Railway). Nothing here reads or logs a code, a password or a key.
 */
/** Audit-resilience (Team O): nodemailer's defaults are a 2-minute
 *  connect, 30s greeting and 10-minute socket timeout — an SMTP
 *  outage therefore hung registration/resend for minutes (the Gmail
 *  API path was already bounded at 15s). Bound SMTP the same way;
 *  the caller already maps any failure to a retryable 503 and the
 *  account survives for resend. */
export const SMTP_TIMEOUTS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
} as const;

/** Notify7 P2-3: env caps clamped to sane bounds — 10^9 must not
 *  delete the ceiling, a negative must not lock all mail. */
export function mailGlobalCaps(
  env: Record<string, string | undefined> = process.env,
): { hourCap: number; dayCap: number } {
  const clamp = (raw: string | undefined, dflt: number, max: number) => {
    const v = Number(raw);
    return Number.isFinite(v) && v > 0 && v <= max ? Math.floor(v) : dflt;
  };
  return {
    hourCap: clamp(env.MAIL_GLOBAL_HOUR_CAP, 200, 1000),
    dayCap: clamp(env.MAIL_GLOBAL_DAY_CAP, 450, 5000),
  };
}

/** Notify8 P1-3: a transport failure is CONFIRMED (provider
 *  answered and refused — Gmail 4xx except 408, SMTP reply code)
 *  or AMBIGUOUS (timeout / 5xx / network — the mail may already
 *  be delivered). Quota is released only on confirmed refusal;
 *  releasing on ambiguous let a retry loop resend delivered
 *  mail without ever burning the global cap. */
export function classifyMailFailure(e: unknown): 'confirmed' | 'ambiguous' {
  const err = e as { message?: string; responseCode?: number; code?: string };
  if (typeof err?.responseCode === 'number') return 'confirmed';
  const m = /HTTP (\d{3})/.exec(err?.message ?? '');
  if (m) {
    const status = Number(m[1]);
    return status >= 400 && status < 500 && status !== 408
      ? 'confirmed'
      : 'ambiguous';
  }
  return 'ambiguous';
}

/** P2-5: a send failure is AMBIGUOUS when the provider may have
 *  accepted the message before the error surfaced (timeout/abort/
 *  reset mid-flight). Ambiguous attempts keep their quota
 *  reservation — releasing it would undercount real sends and
 *  weaken the cap by the retry factor. Definitive failures
 *  (auth, validation, quota-store) release theirs. */
export function isAmbiguousMailSendError(e: unknown): boolean {
  const fallback = typeof e === 'string' ? e : '';
  const msg = `${(e as Error)?.name ?? ''} ${(e as Error)?.message ?? fallback} ${(e as { code?: string })?.code ?? ''}`;
  return /timed? ?out|abort|econnreset|econnaborted|etimedout|epipe|socket|network|fetch failed/i.test(
    msg,
  );
}

/** Fencing-union: ambiguous if EITHER classifier says so — quota
 *  is released only on a failure both sides call confirmed. */
export function mailFailureIsAmbiguous(e: unknown): boolean {
  return classifyMailFailure(e) === 'ambiguous' || isAmbiguousMailSendError(e);
}

@Injectable()
export class MailerService implements OnModuleDestroy {
  private readonly log = new Logger(MailerService.name);
  private readonly from: string;
  private readonly outboxDir: string;
  private readonly smtpHost: string | undefined;
  private readonly smtpPort: number;
  private readonly smtpSecure: boolean;
  private readonly smtpUser: string | undefined;
  private readonly smtpPass: string;
  // R50 — Gmail API (HTTPS) credentials. All three must be set for
  // the Gmail API transport to activate; any one missing falls back
  // to SMTP. Values live ONLY in env vars, never in git.
  private readonly gmailClientId: string | undefined;
  private readonly gmailClientSecret: string | undefined;
  private readonly gmailRefreshToken: string | undefined;
  private gmailAccessToken: { token: string; expiresAt: number } | null = null;
  // Coverage-mail P2-10: checkTransport forced a token refresh per
  // call with no rate limit; cache the diagnostic for 60s.
  private transportCheckCache: {
    at: number;
    result: {
      transport: 'gmail-api' | 'smtp' | 'none';
      configured: boolean;
      reachable: boolean;
      stage: 'token-refresh' | 'smtp-connect' | 'not-configured';
    };
  } | null = null;
  // Coverage-mail P2-10: global send ceiling (distinct-address
  // flood burns Gmail quota/reputation; per-mailbox caps in auth
  // do not bound distinct real addresses). Env-tunable.
  private sendLog: Array<{ at: number; to: string; id?: number }> = [];
  // Stage6 reliability audit: reserveQuota used ++this.sendSeq with
  // no declaration — a type error (tsc NOT RUN on the union) and, if
  // transpiled unchecked, NaN ids that quota release could never
  // match (x.id !== NaN is always true), burning the in-memory cap
  // on every failed send.
  private sendSeq = 0;
  /** Reliability7 P1-5: bounded background outbox for NON-code
   *  notice mail only (activation/reset codes are never queued —
   *  they expire in 10m and the user is waiting; codes get
   *  synchronous retry + transport fallback instead). */
  private noticeOutbox: Array<{
    email: string;
    subject: string;
    text: string;
    html: string;
    attempts: number;
    nextAt: number;
    dedupeKey: string;
    /** Stage6 reliability audit: quota/failure-cap deferrals were
     *  unbounded (attempts never grew on that path), so an entry
     *  could hold an outbox slot forever. Bounded separately. */
    deferrals?: number;
  }> = [];
  /** Dedupe keys currently being flushed (removed from the queue
   *  for the pass) — queueNoticeRetry must not duplicate them. */
  private noticeInFlightKeys = new Set<string>();
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeFlushInFlight: Promise<void> | null = null;
  // Reliability8 P1-2: provider-outage amplification guards —
  // concurrency semaphore, circuit breaker, failed-attempt cap.
  private sendRunning = 0;
  private sendWaiters: Array<{
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private failureLog: number[] = [];
  private circuit = { consecutiveFailures: 0, openUntil: 0, probing: false };
  private gmailTokenInFlight: Promise<string> | null = null;
  private shuttingDown = false;

  // R51 — the Gmail API calls have NO timeout by default: a hung
  // Google endpoint hangs the send forever server-side. The frontend
  // aborts at 15 s and retries twice, so a hung send looks like ~48 s
  // of dead UI and no email ever arrives (live R50 re-check 2026-12-05:
  // resend ×2, no new email, no toast). Bound both calls to 15 s so a
  // hung endpoint fails fast with a clear error the user can retry.
  private static readonly GMAIL_API_TIMEOUT_MS = 15_000;

  /** R51 — fetch with a hard timeout. On abort, throw a clear timeout
   *  error (no token, code or response body ever leaks into it). */
  private async gmailFetch(
    url: string,
    init: RequestInit,
    timeoutMs: number = MailerService.GMAIL_API_TIMEOUT_MS,
  ): Promise<Response> {
    const ctrl = new AbortController();
    const bounded = Math.max(
      1,
      Math.min(timeoutMs, MailerService.GMAIL_API_TIMEOUT_MS),
    );
    const timer = setTimeout(() => ctrl.abort(), bounded);
    try {
      // Adv5-sec P2-4: never follow redirects with the OAuth
      // bearer / refresh-token body (fixed Google hosts only).
      return await globalThis.fetch(url, {
        ...init,
        signal: ctrl.signal,
        redirect: 'error',
      });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') {
        const err = new Error('Gmail API request timed out');
        (err as { code?: string }).code = 'MAIL_TIMEOUT';
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // اختر النقل عند الإقلاع: Gmail API إن وُجدت بياناته، وإلا SMTP إن ضُبط، وإلا ملف محلي في التطوير فقط.
  constructor(
    @Optional() @InjectDataSource() private readonly ds?: DataSource,
  ) {
    this.from =
      process.env.MAIL_FROM ?? 'Diarb Negm <no-reply@diarb-negm.local>';
    this.outboxDir =
      process.env.MAIL_OUTBOX_DIR ?? path.join(process.cwd(), 'mail-outbox');
    this.smtpHost = process.env.MAIL_HOST || undefined;
    this.smtpPort = Number(process.env.MAIL_PORT ?? 587);
    // MAIL_SECURE=TRUE means secure (adv3 P2-1: literal 'true'
    // comparison silently downgraded TLS); typo throws, prod gate
    // refuses it at boot naming the variable.
    this.smtpSecure = opsBool(process.env, 'MAIL_SECURE');
    this.smtpUser = process.env.MAIL_USER || undefined;
    this.smtpPass = process.env.MAIL_PASS ?? '';
    this.gmailClientId = process.env.GMAIL_CLIENT_ID || undefined;
    this.gmailClientSecret = process.env.GMAIL_CLIENT_SECRET || undefined;
    this.gmailRefreshToken = process.env.GMAIL_REFRESH_TOKEN || undefined;
  }

  /** True when a real SMTP transport is configured. */
  // هل النقل الحالي SMTP (طريق احتياطي)؟
  isSmtp(): boolean {
    return this.smtpHost !== undefined;
  }

  /**
   * جولة إصلاح تدقيق الأدوار (F26) — تشخيص نقل البريد بلا إرسال
   * أي بريد. فشل إرسال كود التفعيل حيًا (3 مرات، عبر عناوين مختلفة)
   * مصدره طبقة الاعتماد لا كود النقل نفسه: النقل سليم برمجيًا،
   * والفشل الحتمي عبر كل العناوين يعني أن الـ refresh token المخزّن
   * غير صالح/منتهٍ أو أن Gmail API غير مفعّل لمشروع OAuth — أي
   * إعداد في Railway، لا عطل كود. هذا الفحص يميّز الحالات:
   * - gmail-api: يجدّد التوكن قسرًا (بلا كاش) فيثبت صلاحية الاعتماد
   *   المخزّن فعلًا؛ فشل التجديد = stage 'token-refresh'.
   * - smtp: يتحقق من الاتصال فقط (verify) بلا إرسال.
   * - لا شيء مهيأ: stage 'not-configured'.
   * لا يُعاد أي سر أو توكن أو نص استجابة أبدًا — النقل والمرحلة فقط.
   */
  async checkTransport(): Promise<{
    transport: 'gmail-api' | 'smtp' | 'none';
    configured: boolean;
    reachable: boolean;
    stage: 'token-refresh' | 'smtp-connect' | 'not-configured';
  }> {
    if (
      this.transportCheckCache &&
      Date.now() - this.transportCheckCache.at < 60_000
    ) {
      return this.transportCheckCache.result;
    }
    const result = await this.checkTransportUncached();
    this.transportCheckCache = { at: Date.now(), result };
    return result;
  }

  private async checkTransportUncached(): Promise<{
    transport: 'gmail-api' | 'smtp' | 'none';
    configured: boolean;
    reachable: boolean;
    stage: 'token-refresh' | 'smtp-connect' | 'not-configured';
  }> {
    if (this.isGmailApi()) {
      try {
        await this.getGmailAccessToken(true);
        return {
          transport: 'gmail-api',
          configured: true,
          reachable: true,
          stage: 'token-refresh',
        };
      } catch {
        return {
          transport: 'gmail-api',
          configured: true,
          reachable: false,
          stage: 'token-refresh',
        };
      }
    }
    if (this.smtpHost) {
      try {
        const transporter = await this.getTransporter();
        try {
          await transporter.verify();
        } finally {
          transporter.close();
        }
        return {
          transport: 'smtp',
          configured: true,
          reachable: true,
          stage: 'smtp-connect',
        };
      } catch {
        return {
          transport: 'smtp',
          configured: true,
          reachable: false,
          stage: 'smtp-connect',
        };
      }
    }
    return {
      transport: 'none',
      configured: false,
      reachable: false,
      stage: 'not-configured',
    };
  }

  /** R50 — true when the Gmail API transport is fully configured. */
  // هل النقل الحالي Gmail API (الطريق الحيّ على Railway/Render)؟
  isGmailApi(): boolean {
    return (
      this.gmailClientId !== undefined &&
      this.gmailClientSecret !== undefined &&
      this.gmailRefreshToken !== undefined
    );
  }

  /**
   * R50 — exchange the stored refresh token for a short-lived Gmail
   * access token (OAuth 2.0, HTTPS). The token is cached until
   * shortly before it expires so a registration burst does not
   * re-authenticate on every send. Only the HTTP status is ever put
   * in an error message — never a token, a code or a response body.
   * forceRefresh (F26): the mail-status diagnostic must prove the
   * STORED refresh token is still valid — a cached token would mask
   * a revoked/expired refresh token until it expires.
   */
  private async getGmailAccessToken(
    forceRefresh = false,
    timeoutMs?: number,
  ): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.gmailAccessToken &&
      this.gmailAccessToken.expiresAt > now + 60_000
    ) {
      return this.gmailAccessToken.token;
    }
    // P2-7 single-flight: a registration wave shares ONE refresh.
    if (this.gmailTokenInFlight) return this.gmailTokenInFlight;
    const work = (async (): Promise<string> => {
      const res = await this.gmailFetch(
        'https://oauth2.googleapis.com/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: this.gmailClientId as string,
            client_secret: this.gmailClientSecret as string,
            refresh_token: this.gmailRefreshToken as string,
          }).toString(),
        },
        timeoutMs,
      );
      if (!res.ok) {
        throw new Error(`Gmail API token refresh failed: HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (!data.access_token) {
        throw new Error('Gmail API token refresh failed: no access_token');
      }
      this.gmailAccessToken = {
        token: data.access_token,
        expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
      };
      return data.access_token;
    })();
    this.gmailTokenInFlight = work;
    try {
      return await work;
    } finally {
      if (this.gmailTokenInFlight === work) this.gmailTokenInFlight = null;
    }
  }

  /**
   * R50 — build the RFC 822 message (multipart/alternative,
   * text + HTML, same content as the SMTP path) and return it as a
   * base64url string for gmail.users.messages.send. The Subject is
   * Arabic, so it is encoded as an RFC 2047 encoded-word; everything
   * else in the headers is ASCII.
   */
  private buildGmailRaw(
    to: string,
    subject: string,
    text: string,
    html: string,
    messageId?: string,
  ): string {
    const boundary = 'diarb-negm-' + randomBytes(16).toString('hex');
    const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
    // Coverage-mail P2-11: never let CR/LF in From/To inject headers.
    const cleanHeader = (v: string) =>
      String(v)
        .replace(/[\r\n]+/g, ' ')
        .trim();
    const parts = [
      `From: ${cleanHeader(this.from)}`,
      `To: ${cleanHeader(to)}`,
      `Subject: ${encodedSubject}`,
      ...(messageId ? [`Message-ID: ${messageId}`] : []),
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      text,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      html,
      '',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return Buffer.from(parts, 'utf8').toString('base64url');
  }

  /**
   * R50 — send one message through the Gmail API (HTTPS, port 443).
   * Throws on any non-2xx response; the error carries only the HTTP
   * status, never the message content (which holds the code).
   */
  private async sendViaGmailApi(
    email: string,
    subject: string,
    text: string,
    html: string,
    opts: { deadlineAt?: number; messageId?: string } = {},
  ): Promise<void> {
    const remaining = () =>
      opts.deadlineAt === undefined
        ? undefined
        : Math.max(1, opts.deadlineAt - Date.now());
    const sendOnce = async (token: string): Promise<Response> => {
      try {
        return await this.gmailFetch(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              raw: this.buildGmailRaw(
                email,
                subject,
                text,
                html,
                opts.messageId,
              ),
            }),
          },
          remaining(),
        );
      } catch (e) {
        // Timeout AFTER the request left: provider may have
        // accepted — ambiguous, caller must not retry (duplicate).
        if ((e as { code?: string })?.code === 'MAIL_TIMEOUT')
          (e as { ambiguous?: boolean }).ambiguous = true;
        throw e;
      }
    };
    let token = await this.getGmailAccessToken(false, remaining());
    let res = await sendOnce(token);
    if (res.status === 401) {
      // P2-7: cached token rejected — invalidate and refresh once
      // instead of retrying the same dead token.
      this.gmailAccessToken = null;
      token = await this.getGmailAccessToken(true, remaining());
      res = await sendOnce(token);
    }
    if (!res.ok) {
      throw new Error(`Gmail API send failed: HTTP ${res.status}`);
    }
  }

  /**
   * R49 — resolve the SMTP host to an IPv4 address with getaddrinfo.
   * A literal IP as `host` makes nodemailer skip its own resolution
   * (it short-circuits for IPs) and connect straight to IPv4. An
   * already-literal host is returned unchanged. Throws when the host
   * has no IPv4 address — the send then fails closed instead of
   * timing out against an unreachable IPv6/gateway address.
   */
  // حلّ اسم مضيف SMTP إلى IPv4 صراحة (الخادم بلا IPv6) قبل الاتصال.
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
  private async getTransporter(
    timeoutMs?: number,
  ): Promise<nodemailer.Transporter> {
    const host = this.smtpHost as string;
    const ipv4 = await this.resolveSmtpIpv4(host);
    return nodemailer.createTransport({
      host: ipv4,
      port: this.smtpPort,
      secure: this.smtpSecure,
      // Coverage-mail P1-4: STARTTLS is MANDATORY on the plain
      // port — without requireTLS a MITM stripping the STARTTLS
      // advertisement downgrades credentials + codes to plaintext.
      // Loopback relay exception: credentials to 127.0.0.1/::1/
      // localhost never traverse a network a MITM can strip.
      requireTLS:
        !this.smtpSecure &&
        !['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase()),
      auth: this.smtpUser
        ? { user: this.smtpUser, pass: this.smtpPass }
        : undefined,
      // R49: `host` is a literal IP, so TLS SNI / certificate checks
      // must use the real hostname. nodemailer copies options.tls
      // into the TLS socket opts on BOTH the secure (465) and the
      // STARTTLS-upgrade (587) paths, so tls.servername covers both.
      // (nodemailer 10.6.6 bundles its own types — @types/nodemailer
      // was dropped — and also accepts a top-level `servername`;
      // tls.servername is kept as the proven R49 form.)
      tls: { servername: host },
      connectionTimeout: Math.min(
        SMTP_TIMEOUTS.connectionTimeout,
        timeoutMs ?? SMTP_TIMEOUTS.connectionTimeout,
      ),
      greetingTimeout: Math.min(
        SMTP_TIMEOUTS.greetingTimeout,
        timeoutMs ?? SMTP_TIMEOUTS.greetingTimeout,
      ),
      socketTimeout: Math.min(
        SMTP_TIMEOUTS.socketTimeout,
        timeoutMs ?? SMTP_TIMEOUTS.socketTimeout,
      ),
    });
  }

  // أرسل كود التفعيل المكوّن من 6 أرقام إلى إيميل المستخدم الحقيقي؛ فشل الإرسال لا يمنع إنشاء الحساب (يُفعَّل يدويًا من الإدارة).
  async sendActivationCode(
    email: string,
    code: string,
    fullName: string,
    kind: 'activation' | 'password_reset' = 'activation',
  ): Promise<{ sent: boolean; transport: 'smtp' | 'file' | 'gmail-api' }> {
    const reset = kind === 'password_reset';
    if (isProductionLike() && isUndeliverableEmailDomain(email)) {
      this.log.warn(
        `activation email suppressed for undeliverable domain: ${redactLogString(email)}`,
      );
      throw new ServiceUnavailableException(
        'البريد الإلكتروني غير صالح — أدخل بريدًا حقيقيًا يقدر يستقبل كود التفعيل',
      );
    }
    // P1-6: بريد ثنائي اللغة دائمًا (لغة الحساب قد لا تكون
    // معروفة وقت التفعيل) — لا عربي فقط.
    const subject = reset
      ? 'كود إعادة تعيين كلمة المرور في منصة ديرب نجم — Diarb Negm password reset code'
      : 'كود تفعيل حسابك في منصة ديرب نجم — Diarb Negm account activation code';
    const text =
      `أهلًا ${fullName || 'بك'}،\n\n` +
      (reset
        ? `كود إعادة تعيين كلمة مرور حسابك في «المنصة الخدمية - ديرب نجم» هو:\n\n${code}\n\n` +
          `الكود صالح لمدة 10 دقائق. دخّله في التطبيق مع كلمة المرور الجديدة.\n` +
          `ولو ماطلبتش إعادة تعيين كلمة المرور، تجاهل الرسالة دي وكلمة مرورك زي ما هي.`
        : `كود تفعيل حسابك في «المنصة الخدمية - ديرب نجم» هو:\n\n${code}\n\n` +
          `الكود صالح لمدة 10 دقائق. دخّله في التطبيق عشان تفعّل حسابك.\n` +
          `ولو ماطلبتش تعمل الحساب ده، تجاهل الرسالة دي.`) +
      `\n\n---\nHello ${fullName || 'there'},\n\n` +
      (reset
        ? `Your Diarb Negm password reset code is:\n\n${code}\n\n` +
          `The code is valid for 10 minutes. Enter it in the app with your new password.\n` +
          `If you did not request a password reset, ignore this message; your password is unchanged.`
        : `Your Diarb Negm account activation code is:\n\n${code}\n\n` +
          `The code is valid for 10 minutes. Enter it in the app to activate your account.\n` +
          `If you did not create this account, ignore this message.`);
    const html =
      `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8">` +
      `<p>أهلًا ${escapeHtml(fullName || 'بك')}،</p>` +
      `<p>${reset ? 'كود إعادة تعيين كلمة مرور حسابك' : 'كود تفعيل حسابك'} في «المنصة الخدمية - ديرب نجم» هو:</p>` +
      `<p dir="ltr" style="font-size:28px;font-weight:bold;letter-spacing:6px;text-align:center">${escapeHtml(code)}</p>` +
      `<p>الكود صالح لمدة 10 دقائق. ${reset ? 'دخّله في التطبيق مع كلمة المرور الجديدة.' : 'دخّله في التطبيق عشان تفعّل حسابك.'}</p>` +
      `<p style="color:#666;font-size:13px">${reset ? 'ولو ماطلبتش إعادة تعيين كلمة المرور، تجاهل الرسالة دي وكلمة مرورك زي ما هي.' : 'ولو ماطلبتش تعمل الحساب ده، تجاهل الرسالة دي.'}</p>` +
      `<hr /><div dir="ltr" lang="en" style="text-align:left">` +
      `<p>Hello ${escapeHtml(fullName || 'there')},</p>` +
      `<p>Your ${reset ? 'password reset' : 'account activation'} code for Diarb Negm is:</p>` +
      `<p style="font-size:28px;font-weight:bold;letter-spacing:6px;text-align:center">${escapeHtml(code)}</p>` +
      `<p>The code is valid for 10 minutes. ${reset ? 'Enter it in the app with your new password.' : 'Enter it in the app to activate your account.'}</p>` +
      `<p style="color:#666;font-size:13px">${reset ? 'If you did not request a password reset, ignore this message; your password is unchanged.' : 'If you did not create this account, ignore this message.'}</p></div>` +
      `</div>`;

    return this.deliver(email, subject, text, html, {
      code,
      label: 'activation email',
      failMessage: reset
        ? 'تعذّر إرسال كود إعادة تعيين كلمة المرور — خدمة البريد مش متاحة دلوقتي؛ حاول مرة أخرى بعد شوية'
        : 'تعذّر إرسال كود التفعيل — خدمة البريد مش متاحة دلوقتي؛ حسابك اتعمل وتقدر تطلب كود جديد من «إعادة إرسال الكود»',
      noTransportMessage: reset
        ? 'خدمة البريد مش مهيأة على الخادم — ماينفعش نبعت كود إعادة التعيين دلوقتي، كلّم إدارة المنصة'
        : 'خدمة البريد مش مهيأة على الخادم — ماينفعش نبعت بريد التفعيل دلوقتي، كلّم إدارة المنصة',
    });
  }

  /** إشعار بريدي عام بلا كود (adv-extra-admin P1-1: تنبيه وسيلة
   *  الاتصال القديمة/الجديدة عند تغيير بريد/هاتف حساب من الإدارة).
   *  نفس وسائل النقل ونفس الفشل المغلق؛ المتصل يعامله best-effort. */
  async sendNoticeEmail(
    email: string,
    subject: string,
    bodyText: string,
    fullName: string,
  ): Promise<{ sent: boolean; transport: 'smtp' | 'file' | 'gmail-api' }> {
    if (isProductionLike() && isUndeliverableEmailDomain(email)) {
      throw new ServiceUnavailableException(
        'البريد الإلكتروني غير صالح — أدخل بريدًا حقيقيًا يقدر يستقبل كود التفعيل',
      );
    }
    // Coverage-mail P2-1: admin notice mail is bilingual like the
    // activation mail (Arabic body + English footer note).
    const text =
      `أهلًا ${fullName || 'بك'}،\n\n${bodyText}` +
      `\n\n---\nHello ${fullName || 'there'}, this is an account notice from Diarb Negm. ` +
      `If you did not expect it, contact platform support.`;
    const html =
      `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8">` +
      `<p>أهلًا ${escapeHtml(fullName || 'بك')}،</p>` +
      `<p>${escapeHtml(bodyText).replace(/\n/g, '<br>')}</p>` +
      `</div>`;
    return this.deliver(email, subject, text, html, {
      label: 'notice email',
      failMessage:
        'تعذّر إرسال بريد الإشعار — خدمة البريد مش متاحة دلوقتي؛ حاول مرة أخرى بعد شوية',
      noTransportMessage:
        'خدمة البريد مش مهيأة على الخادم — ماينفعش نبعت بريد الإشعار دلوقتي، كلّم إدارة المنصة',
    });
  }

  /** Notify7 P2-3: durable cross-instance global mail ceiling in
   *  app_config (atomic counters + distinct-address claim), so
   *  replicas do not multiply the cap and restart does not reset
   *  it. Reservation is RELEASED when the transport fails — a
   *  Gmail/SMTP outage no longer burns the day's quota. Without a
   *  DataSource (unit fakes) the in-memory log is the fallback. */
  private async reserveMailQuota(email: string): Promise<() => Promise<void>> {
    const { hourCap, dayCap } = mailGlobalCaps();
    const capError = () =>
      new ServiceUnavailableException(
        'خدمة البريد وصلت لحد الإرسال المؤقت — حاول مرة أخرى بعد شوية',
      );
    const ds = this.ds as unknown as
      | {
          query?: (sql: string, params: unknown[]) => Promise<unknown>;
        }
      | undefined;
    if (!ds || typeof ds.query !== 'function') {
      // Stage6 reliability audit: both callers (deliver, outbox
      // flush) already took the in-memory reserveQuota slot, so
      // the old fallback pushed a SECOND sendLog entry per send —
      // halving the effective cap without a DataSource and leaving
      // an id-less entry quota release could not target. The
      // in-memory reservation is the count; nothing more to take.
      return () => Promise.resolve();
    }
    // bind()/call() return `any` in the TS lib; the guard above
    // proved ds.query is a function, so narrow it once here and
    // keep every call typed (method call preserves `this`).
    const qds = ds as {
      query: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    const q = (sql: string, params: unknown[]): Promise<unknown> =>
      qds.query(sql, params);
    const now = new Date();
    const hourKey = `mail-rate:h:${now.toISOString().slice(0, 13)}`;
    const day = now.toISOString().slice(0, 10);
    const dayKey = `mail-rate:d:${day}`;
    const distinctKey = `mail-rate:distinct-count:${day}`;
    // Notify8 P2-4: HMAC with a server-side key (dedicated env or
    // the transport secret, never stored) instead of a bare
    // SHA256 of the address — a leaked app_config/backup must not
    // be dictionary-reversible to the recipient list.
    const hashKey =
      process.env.MAIL_RATE_HASH_SECRET ||
      this.gmailClientSecret ||
      this.smtpPass ||
      'diarb-negm-mail-rate-v1';
    const addrKey = `mail-rate:distinct:${day}:${createHmac('sha256', hashKey).update(email.toLowerCase()).digest('hex').slice(0, 32)}`;
    // Notify8 P2-4: opportunistic expiry — mail-rate rows (incl.
    // address fingerprints) must not accumulate forever.
    if (Math.random() < 0.01) {
      void q(
        `DELETE FROM app_config WHERE key LIKE 'mail-rate:%'
          AND "updatedAt" < now() - interval '2 days'`,
        [],
      ).catch(() => undefined);
    }
    const bump = async (key: string): Promise<number> => {
      const rows = (await q(
        `INSERT INTO app_config (key, value, description)
         VALUES ($1, '{"n":1}'::jsonb, 'mail rate counter')
         ON CONFLICT (key) DO UPDATE
           SET value = jsonb_build_object('n', COALESCE((app_config.value->>'n')::int,0)+1),
               "updatedAt" = now()
         RETURNING (value->>'n')::int AS n`,
        [key],
      )) as Array<{ n?: number }>;
      return Number(rows?.[0]?.n ?? 1);
    };
    const dec = async (key: string): Promise<void> => {
      await q(
        `UPDATE app_config
            SET value = jsonb_build_object('n', GREATEST(COALESCE((value->>'n')::int,0)-1,0)),
                "updatedAt" = now()
          WHERE key = $1`,
        [key],
      ).catch((e: unknown) =>
        this.log.warn(
          `mail quota release failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
        ),
      );
    };
    // Stage5 reliability audit: every counter/claim taken is
    // tracked and released on ANY failure path — the old shape
    // only released on the cap-refusal branches, so a DB error
    // mid-reserve (after the hour bump, say) leaked the counters
    // and burned quota for a send that never happened; the
    // notice-outbox retries then leaked again per attempt.
    // The distinct-address claim is refcounted (value.n): two
    // concurrent sends to one address share one distinct slot,
    // and the slot is freed only when the last holder releases —
    // the old delete-on-release let a concurrent success go
    // uncounted when its twin failed first.
    let hourTaken = false;
    let dayTaken = false;
    let distinctTaken = false;
    let addrClaimed = false;
    let claimedRef = 0;
    let released = false;
    const releaseReservation = async (): Promise<void> => {
      if (released) return;
      released = true;
      if (addrClaimed) {
        const rows = (await q(
          `UPDATE app_config
              SET value = jsonb_build_object('n', GREATEST(COALESCE((value->>'n')::int,1)-1,0)),
                  "updatedAt" = now()
            WHERE key = $1
            RETURNING (value->>'n')::int AS n`,
          [addrKey],
        ).catch(() => [])) as Array<{ n?: number }>;
        if (Number(rows?.[0]?.n ?? 0) <= 0) {
          await q('DELETE FROM app_config WHERE key = $1', [addrKey]).catch(
            () => undefined,
          );
          // Whoever drops the refcount to zero frees the slot,
          // even if a twin holder took the distinct bump.
          if (distinctTaken || claimedRef > 1) await dec(distinctKey);
        }
      }
      if (dayTaken) await dec(dayKey);
      if (hourTaken) await dec(hourKey);
    };
    try {
      // Flags set only after the bump is known to have landed:
      // decrementing on an ambiguous bump failure would refund
      // another sender's quota (fail-open).
      const hourN = await bump(hourKey);
      hourTaken = true;
      if (hourN > hourCap) throw capError();
      const dayN = await bump(dayKey);
      dayTaken = true;
      if (dayN > dayCap) throw capError();
      const claimed = (await q(
        `INSERT INTO app_config (key, value, description)
         VALUES ($1, '{"n":1}'::jsonb, 'mail distinct address')
         ON CONFLICT (key) DO UPDATE
           SET value = jsonb_build_object('n', COALESCE((app_config.value->>'n')::int,1)+1),
               "updatedAt" = now()
         RETURNING (value->>'n')::int AS n`,
        [addrKey],
      )) as Array<{ n?: number }>;
      addrClaimed = true;
      claimedRef = Number(claimed?.[0]?.n ?? 1);
      if (claimedRef === 1) {
        const distinctN = await bump(distinctKey);
        distinctTaken = true;
        if (distinctN > dayCap) throw capError();
      }
    } catch (e) {
      await releaseReservation();
      if (e instanceof ServiceUnavailableException) throw e;
      // Cap store unreachable: fail closed for real transports —
      // an unbounded mail flood burns the owner's Gmail quota.
      this.log.warn(
        `mail quota store failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
      throw capError();
    }
    return releaseReservation;
  }

  /** Reliability7 P2-4: caps are bounded — negative/huge env can
   *  neither refuse all mail forever nor disable the ceiling. */
  private mailCaps(): { hourCap: number; dayCap: number } {
    // Stage5 union: notify7 caps are stricter (hour max 1000).
    return mailGlobalCaps();
  }

  /** P1-2 total synchronous deadline (env MAIL_SEND_DEADLINE_MS,
   *  default 25s, clamp 1s..60s) — a provider outage can no
   *  longer hold a registration request for 3-4 minutes. */
  private sendDeadlineMs(): number {
    return Math.max(
      1000,
      sanitizeBoundedInt(process.env.MAIL_SEND_DEADLINE_MS, 25_000, 60_000),
    );
  }
  private failureCapReached(now: number = Date.now()): boolean {
    this.failureLog = this.failureLog.filter((at) => now - at < 3600_000);
    const cap = sanitizeBoundedInt(
      process.env.MAIL_FAILURE_HOUR_CAP,
      120,
      2000,
    );
    return this.failureLog.length >= cap;
  }
  private async acquireSendSlot(deadlineAt: number): Promise<void> {
    const cap = sanitizeBoundedInt(process.env.MAIL_SEND_CONCURRENCY, 4, 32);
    if (this.sendRunning < cap && this.sendWaiters.length === 0) {
      this.sendRunning += 1;
      return;
    }
    if (this.sendWaiters.length >= 64)
      throw new Error('mail send queue full — shed');
    const waitMs = deadlineAt - Date.now();
    if (waitMs <= 0) throw new Error('mail send deadline exceeded in queue');
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.sendWaiters.indexOf(entry);
          if (i >= 0) this.sendWaiters.splice(i, 1);
          reject(new Error('mail send deadline exceeded in queue'));
        }, waitMs),
      };
      entry.timer.unref?.();
      this.sendWaiters.push(entry);
    });
    // Slot ownership transfers from the releaser (sendRunning is
    // unchanged) — incrementing here let a new caller that slipped
    // in between release and this resume push concurrency to cap+1.
  }
  private releaseSendSlot(): void {
    const next = this.sendWaiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(); // ownership transfer; sendRunning unchanged
    } else {
      this.sendRunning -= 1;
    }
  }

  /** Stage6 reliability audit: callers need the failure CLASS.
   *  'confirmed' = provider refused / never attempted (quota may
   *  be released, notice may queue); 'ambiguous' = mail may
   *  already be delivered (quota stays burned, no retry queue) —
   *  classifyMailFailure existed but no caller ever saw it. */
  private async tryTransports(
    email: string,
    subject: string,
    text: string,
    html: string,
    label: string,
    opts: {
      messageId?: string;
      reserveAttempt?: () => Promise<() => Promise<void>>;
    } = {},
  ): Promise<{
    sent: 'gmail-api' | 'smtp' | null;
    failureClass: 'confirmed' | 'ambiguous';
  }> {
    // P1-2 circuit breaker: after repeated provider failures,
    // fail fast for a cooldown instead of every request hammering
    // the provider; one half-open probe tests recovery.
    const now = Date.now();
    if (this.circuit.openUntil > now) {
      this.log.warn(`${label} refused — mail circuit open`);
      return { sent: null, failureClass: 'confirmed' };
    }
    const probing = this.circuit.openUntil !== 0;
    if (probing && this.circuit.probing)
      return { sent: null, failureClass: 'confirmed' };
    if (probing) this.circuit.probing = true;
    const deadlineAt = now + this.sendDeadlineMs();
    try {
      await this.acquireSendSlot(deadlineAt);
    } catch (e) {
      if (probing) this.circuit.probing = false;
      this.log.warn(`${label} shed: ${redactLogString((e as Error).message)}`);
      return { sent: null, failureClass: 'confirmed' };
    }
    try {
      const result = await this.tryTransportsInner(
        email,
        subject,
        text,
        html,
        label,
        deadlineAt,
        opts.messageId,
        opts.reserveAttempt,
      ).catch((e: unknown) => {
        // Per-attempt quota cap refusal before any attempt is a
        // caller-visible 503, not a transport failure.
        if (e instanceof ServiceUnavailableException) {
          if (probing) this.circuit.probing = false;
          throw e;
        }
        this.log.warn(
          `${label} transport error: ${redactLogString((e as Error)?.message ?? 'unknown')}`,
        );
        return {
          sent: null,
          failureClass: classifyMailFailure(e),
        } as const;
      });
      if (result.sent) {
        this.circuit = { consecutiveFailures: 0, openUntil: 0, probing: false };
      } else {
        this.circuit.consecutiveFailures += 1;
        this.circuit.probing = false;
        const threshold = sanitizeBoundedInt(
          process.env.MAIL_CIRCUIT_THRESHOLD,
          5,
          50,
        );
        if (this.circuit.consecutiveFailures >= threshold) {
          const openMs = Math.max(
            1000,
            sanitizeBoundedInt(
              process.env.MAIL_CIRCUIT_OPEN_MS,
              60_000,
              600_000,
            ),
          );
          this.circuit.openUntil = Date.now() + openMs;
          this.log.warn(
            `mail circuit opened for ${openMs}ms after ${this.circuit.consecutiveFailures} consecutive failures`,
          );
        }
      }
      return result;
    } finally {
      this.releaseSendSlot();
    }
  }

  private async tryTransportsInner(
    email: string,
    subject: string,
    text: string,
    html: string,
    label: string,
    deadlineAt: number,
    messageId?: string,
    reserveAttempt?: () => Promise<() => Promise<void>>,
  ): Promise<{
    sent: 'gmail-api' | 'smtp' | null;
    failureClass: 'confirmed' | 'ambiguous';
  }> {
    const attempts = sanitizeBoundedInt(process.env.MAIL_SEND_ATTEMPTS, 2, 3);
    const transports: Array<{
      name: 'gmail-api' | 'smtp';
      send: (remainingMs: number) => Promise<void>;
    }> = [];
    if (this.isGmailApi())
      transports.push({
        name: 'gmail-api',
        send: () =>
          this.sendViaGmailApi(email, subject, text, html, {
            deadlineAt,
            messageId,
          }),
      });
    if (this.smtpHost)
      transports.push({
        name: 'smtp',
        send: async (remainingMs: number) => {
          const transporter = await this.getTransporter(remainingMs);
          try {
            await transporter.sendMail({
              from: this.from,
              to: email,
              subject,
              text,
              html,
              ...(messageId ? { messageId } : {}),
            });
          } finally {
            // P2-7: explicit close — no socket leak under retries.
            transporter.close();
          }
        },
      });
    // P2-5 per-attempt quota: EVERY transport attempt reserves
    // its own slot (the old shape reserved 1 for up to
    // attempts x transports real sends, so the effective cap was
    // weaker by that factor and an ambiguous timeout + retry
    // double-sent uncounted). Definitive failures release their
    // slot; ambiguous ones (provider may have accepted) and the
    // successful attempt keep theirs — counted, never refunded.
    const held: Array<{
      release: () => Promise<void>;
      ambiguous: boolean;
    }> = [];
    const settleHeld = async (keepLast: boolean): Promise<void> => {
      for (let i = 0; i < held.length; i++) {
        if (held[i].ambiguous) continue;
        if (keepLast && i === held.length - 1) continue;
        await held[i].release().catch(() => undefined);
      }
    };
    let madeAttempt = false;
    let lastFailureClass: 'confirmed' | 'ambiguous' = 'confirmed';
    for (const tr of transports) {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          this.log.warn(`${label} deadline exceeded — stopping retries`);
          await settleHeld(false);
          // Deadline before any attempt on this transport: if an
          // earlier attempt already ran, its class stands.
          return { sent: null, failureClass: lastFailureClass };
        }
        if (reserveAttempt) {
          try {
            const release = await reserveAttempt();
            held.push({ release, ambiguous: false });
          } catch (e) {
            // Cap reached: before any attempt the caller must see
            // the cap refusal; mid-retries we simply stop trying.
            await settleHeld(false);
            if (!madeAttempt) throw e;
            return null;
          }
        }
        madeAttempt = true;
        try {
          await Promise.race([
            tr.send(remainingMs),
            new Promise<never>((_resolve, reject) => {
              const timer = setTimeout(() => {
                const err = new Error('mail send deadline exceeded');
                (err as { code?: string }).code = 'MAIL_TIMEOUT';
                (err as { ambiguous?: boolean }).ambiguous = true;
                reject(err);
              }, remainingMs);
              timer.unref?.();
            }),
          ]);
          this.log.log(
            `${label} sent via ${tr.name} to ${redactLogString(email)}`,
          );
          await settleHeld(true);
          return { sent: tr.name, failureClass: 'confirmed' as const };
        } catch (e) {
          this.failureLog.push(Date.now());
          if (held.length && mailFailureIsAmbiguous(e))
            held[held.length - 1].ambiguous = true;
          this.log.warn(
            `${label} via ${tr.name} attempt ${attempt}/${attempts} failed for ${redactLogString(email)}: ${redactLogString((e as Error)?.message ?? 'unknown error')}`,
          );
          // P2-7 ambiguous timeout: provider may have accepted;
          // retrying (same or fallback transport) risks a
          // duplicate — stop. Same Message-ID rides every
          // non-ambiguous retry for provider-side dedupe.
          const ambiguous =
            (e as { ambiguous?: boolean })?.ambiguous === true ||
            mailFailureIsAmbiguous(e);
          lastFailureClass = ambiguous ? 'ambiguous' : 'confirmed';
          // Any ambiguous class (timeout, 5xx, network) stops the
          // retry/fallback loop: the provider may have accepted,
          // so another attempt risks a duplicate delivery. Its
          // per-attempt quota slot stays burned (settleHeld skips
          // ambiguous); confirmed earlier slots release.
          if (ambiguous) {
            if (held.length) held[held.length - 1].ambiguous = true;
            await settleHeld(false);
            return { sent: null, failureClass: 'ambiguous' as const };
          }
          const backoff = Math.min(250 * attempt, deadlineAt - Date.now());
          if (attempt < attempts && backoff > 0)
            await new Promise((r) => setTimeout(r, backoff));
        }
      }
    }
    await settleHeld(false);
    return { sent: null, failureClass: lastFailureClass };
  }

  private queueNoticeRetry(entry: {
    email: string;
    subject: string;
    text: string;
    html: string;
  }): void {
    // P2-6 dedupe: caller re-invocation must not duplicate mail.
    const dedupeKey = createHash('sha256')
      .update(
        `${entry.email}
${entry.subject}
${entry.text}`,
      )
      .digest('hex');
    if (this.noticeOutbox.some((x) => x.dedupeKey === dedupeKey)) return;
    if (this.shuttingDown) {
      this.log.warn('mail notice retry dropped — shutting down');
      return;
    }
    if (
      this.noticeOutbox.some((x) => x.dedupeKey === dedupeKey) ||
      this.noticeInFlightKeys.has(dedupeKey)
    )
      return;
    if (this.noticeOutbox.length >= 100) {
      this.log.warn('mail notice outbox full (100) — retry dropped');
      return;
    }
    this.noticeOutbox.push({
      ...entry,
      attempts: 0,
      nextAt: Date.now() + 30_000,
      dedupeKey,
    });
    this.scheduleNoticeRetry();
  }
  private scheduleNoticeRetry(): void {
    if (this.shuttingDown) return;
    if (this.noticeTimer || !this.noticeOutbox.length) return;
    const delay = Math.max(
      1000,
      Math.min(...this.noticeOutbox.map((x) => x.nextAt)) - Date.now(),
    );
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      void this.flushNoticeOutbox();
    }, delay);
    this.noticeTimer.unref?.();
  }
  /** Test seam + timer body: one pass over due notice retries.
   *  Single-flight; entries process in parallel (send semaphore
   *  bounds provider concurrency) so one slow entry cannot
   *  head-of-line block the rest; quota + failure caps apply. */
  async flushNoticeOutbox(
    nowMs: number = Date.now(),
    forceAll = false,
  ): Promise<void> {
    if (this.noticeFlushInFlight) {
      // A drain (forceAll) must not report done while a timer
      // flush still holds entries outside the queue: wait for it,
      // then run the forced pass over whatever it requeued.
      await this.noticeFlushInFlight.catch(() => undefined);
      if (!forceAll) return;
      return this.flushNoticeOutbox(nowMs, true);
    }
    const work = this.flushNoticeOutboxInner(nowMs, forceAll);
    this.noticeFlushInFlight = work;
    try {
      await work;
    } finally {
      if (this.noticeFlushInFlight === work) this.noticeFlushInFlight = null;
    }
  }
  private async flushNoticeOutboxInner(
    nowMs: number,
    forceAll: boolean,
  ): Promise<void> {
    const due = this.noticeOutbox.filter((x) => forceAll || x.nextAt <= nowMs);
    this.noticeOutbox = this.noticeOutbox.filter(
      (x) => !forceAll && x.nextAt > nowMs,
    );
    for (const e of due) this.noticeInFlightKeys.add(e.dedupeKey);
    // Bounded deferral: quota/failure-cap waits requeue at most
    // 288 x 5m (~24h), then the entry is dropped loudly instead
    // of holding an outbox slot forever.
    const defer = (entry: (typeof due)[number]): void => {
      entry.deferrals = (entry.deferrals ?? 0) + 1;
      if (entry.deferrals > 288) {
        recordOpsOutcome('mail', false);
        this.log.warn(
          'mail notice outbox entry deferred >24h — dropped',
        );
        return;
      }
      entry.nextAt = nowMs + 5 * 60_000;
      this.noticeOutbox.push(entry);
    };
    try {
    await Promise.all(
      due.map(async (entry) => {
        if (this.failureCapReached(nowMs)) {
          defer(entry);
          return;
        }
        let reservationId: number;
        try {
          reservationId = this.reserveQuota(entry.email);
        } catch {
          defer(entry);
          return;
        }
        // Fencing-union: retries are real sends — durable quota
        // PER ATTEMPT inside tryTransports (ambiguous keeps,
        // confirmed releases); in-memory reservation above stays.
        const outcome = await this.tryTransports(
          entry.email,
          entry.subject,
          entry.text,
          entry.html,
          'notice email (outbox)',
          { reserveAttempt: () => this.reserveMailQuota(entry.email) },
        ).catch(() => ({
          sent: null,
          failureClass: 'ambiguous' as const,
        }));
        if (outcome.sent) {
          recordOpsOutcome('mail', true);
          return;
        }
        if (outcome.failureClass === 'ambiguous') {
          // May already be delivered: quota stays burned and the
          // entry is NOT requeued (a retry would duplicate it).
          recordOpsOutcome('mail', false);
          this.log.warn(
            'mail notice outbox ambiguous failure — not requeued',
          );
          return;
        }
        this.sendLog = this.sendLog.filter((x) => x.id !== reservationId);
        entry.attempts += 1;
        if (entry.attempts < 5) {
          entry.nextAt =
            nowMs + Math.min(30 * 60_000, 30_000 * 2 ** entry.attempts);
          this.noticeOutbox.push(entry);
        } else {
          recordOpsOutcome('mail', false);
          this.log.warn('mail notice outbox entry exhausted retries — dropped');
        }
      }),
    );
    } finally {
      for (const e of due) this.noticeInFlightKeys.delete(e.dedupeKey);
    }
    this.scheduleNoticeRetry();
  }
  noticeOutboxSize(): number {
    return this.noticeOutbox.length;
  }
  /** P2-3/P2-6 shutdown drain: attempt every queued notice now,
   *  bounded; whatever remains is logged (in-memory limit stays
   *  documented — durable outbox needs a table + migration). */
  async drainNoticeOutbox(timeoutMs: number): Promise<boolean> {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    if (!this.noticeOutbox.length && !this.noticeFlushInFlight)
      return true;
    let settled = false;
    await Promise.race([
      this.flushNoticeOutbox(Date.now(), true).then(() => {
        settled = true;
      }),
      new Promise((r) => setTimeout(r, Math.max(0, timeoutMs))),
    ]);
    if (!settled || this.noticeOutbox.length)
      this.log.warn(
        `mail notice outbox drain incomplete — ${this.noticeOutbox.length} entr(ies) may be lost on restart`,
      );
    return settled && this.noticeOutbox.length === 0;
  }
  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    await this.drainNoticeOutbox(Math.min(5000, remainingDrainBudgetMs())).catch(
      () => undefined,
    );
  }

  /** Reserve one quota slot or throw the cap 503. Shared by
   *  synchronous deliver and outbox flush (P2-6). */
  private reserveQuota(email: string): number {
    const now = Date.now();
    this.sendLog = this.sendLog.filter((x) => now - x.at < 24 * 3600_000);
    const { hourCap, dayCap } = this.mailCaps();
    const lastHour = this.sendLog.filter((x) => now - x.at < 3600_000);
    const distinctDay = new Set(this.sendLog.map((x) => x.to)).size;
    if (
      lastHour.length >= hourCap ||
      this.sendLog.length >= dayCap ||
      (distinctDay >= dayCap &&
        !this.sendLog.some((x) => x.to === email.toLowerCase()))
    ) {
      this.log.warn(
        `mail global cap reached (hour=${lastHour.length}/${hourCap} day=${this.sendLog.length}/${dayCap}) — send refused`,
      );
      throw new ServiceUnavailableException(
        'خدمة البريد وصلت لحد الإرسال المؤقت — حاول مرة أخرى بعد شوية',
      );
    }
    const id = ++this.sendSeq;
    this.sendLog.push({ at: now, to: email.toLowerCase(), id });
    return id;
  }

  private async deliver(
    email: string,
    subject: string,
    text: string,
    html: string,
    opts: {
      code?: string;
      label: string;
      failMessage: string;
      noTransportMessage: string;
    },
  ): Promise<{ sent: boolean; transport: 'smtp' | 'file' | 'gmail-api' }> {
    const hasTransport = this.isGmailApi() || !!this.smtpHost;
    // Fencing-union: reliability8 in-memory reservation +
    // failure-attempt cap here; notify7 durable cross-instance
    // quota PER ATTEMPT inside tryTransports (P2-5: definitive
    // failures release, ambiguous/success keep). Cap refusal
    // before the first attempt propagates as the cap 503.
    let reservationId: number | null = null;
    if (hasTransport) {
      if (this.failureCapReached()) {
        this.log.warn('mail failure-attempt cap reached — send refused');
        throw new ServiceUnavailableException(
          'خدمة البريد وصلت لحد الإرسال المؤقت — حاول مرة أخرى بعد شوية',
        );
      }
      reservationId = this.reserveQuota(email);
    }
    if (hasTransport) {
      let outcome: {
        sent: 'gmail-api' | 'smtp' | null;
        failureClass: 'confirmed' | 'ambiguous';
      };
      try {
        outcome = await this.tryTransports(
        email,
        subject,
        text,
        html,
        opts.label,
        {
          messageId: `<${randomBytes(16).toString('hex')}@diarb-negm.local>`,
          reserveAttempt: () => this.reserveMailQuota(email),
          },
        );
      } catch (e) {
        if (reservationId !== null)
          this.sendLog = this.sendLog.filter((x) => x.id !== reservationId);
        throw e;
      }
      if (outcome.sent) {
        recordOpsOutcome('mail', true);
        return { sent: true, transport: outcome.sent };
      }
      // Release quota ONLY on confirmed refusal / never attempted.
      // Ambiguous (timeout/5xx) may already be delivered: releasing
      // let a retry loop resend delivered mail without ever
      // burning the global cap (notify8 P1-3, unwired in union).
      if (outcome.failureClass === 'confirmed') {
        if (reservationId !== null)
          this.sendLog = this.sendLog.filter((x) => x.id !== reservationId);
      }
      recordOpsOutcome('mail', false);
      // Non-code notices retry from the bounded outbox; codes are
      // never queued (see noticeOutbox) and fail retryable-503.
      // Ambiguous notices are not queued either (duplicate risk).
      if (!opts.code && outcome.failureClass === 'confirmed')
        this.queueNoticeRetry({ email, subject, text, html });
      throw new ServiceUnavailableException(opts.failMessage);
    }
    if (!testAffordancesAllowed()) {
      throw new ServiceUnavailableException(opts.noTransportMessage);
    }
    fs.mkdirSync(this.outboxDir, { recursive: true, mode: 0o700 });
    const entry = {
      to: email,
      subject,
      ...(opts.code ? { code: opts.code } : {}),
      text,
      at: new Date().toISOString(),
    };
    fs.appendFileSync(
      path.join(this.outboxDir, 'outbox.jsonl'),
      JSON.stringify(entry) + '\n',
      { mode: 0o600 },
    );
    this.log.log(
      `${opts.label} written to file outbox for ${redactLogString(email)}`,
    );
    return { sent: true, transport: 'file' };
  }

  /**
   * Test-only helper: the latest file-outbox code for an email address.
   * Returns null when nothing was recorded (including whenever SMTP is
   * configured — the code then exists only in the real inbox).
   */
  // آخر كود تفعيل كُتب في ملف التطوير المحلي (للتطوير فقط — لا يُستخدم في الإنتاج).
  lastFileCode(email: string): string | null {
    // Never serve a stale outbox: not in production-like / bare
    // boots, and not when a real transport is configured (the code
    // then exists only in the real inbox).
    if (!testAffordancesAllowed()) return null;
    if (this.isGmailApi() || this.smtpHost) return null;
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

// هروب نص قبل وضعه في بريد HTML حتى لا يكسر التنسيق.
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
