// بوابة دفع بالبطاقة — أساس مقفل ومخفي (أحمد 2026-12-16).
//
// القاعدة: طريقة الدفع دي ما تظهرش لحد وما تشتغلش أصلًا لحد ما
// أحمد نفسه يضغط «تفعيل» من لوحة المالك، وساعتها لازم تكون البوابة
// الحقيقية جاهزة وبياناتها في متغيرات البيئة. الافتراضي OFF،
// ومسارات الـ checkout والـ webhook ترجع 404 وهي مقفولة كأنها مش
// موجودة. الحالة والتفعيل وعدم التفعيل للمالك نفسه بس (دور admin
// في قاعدة البيانات) — صلاحية admin.config الممنوحة لموظف لا تكفي.
//
// الدفع hosted عند البوابة فقط: العميل يروح صفحة البوابة ويرجع،
// ولا رقم بطاقة ولا CVV يصل للمنصة أو يتخزن فيها أبدًا. الأسرار في
// البيئة بس ولا ترجع في أي رد. الـ webhook موقّع HMAC ويتكرر بأمان
// (dedupe دائم بالمزود+رقم الحدث)، وإنشاء الـ checkout له
// idempotency key لكل مستخدم.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Body,
  Param,
  Req,
  UseGuards,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
  Optional,
  Inject,
  HttpCode,
} from '@nestjs/common';
import {
  TypeOrmModule,
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import type { EntityTarget } from 'typeorm';
import {
  IsString,
  IsInt,
  IsOptional,
  IsObject,
  MaxLength,
  Min,
  Max,
  IsIn,
} from 'class-validator';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import {
  AppConfig,
  AuditLog,
  User,
  Vendor,
  Order,
  Booking,
  AdCampaign,
  AdPayment,
  SubscriptionPayment,
  SubscriptionPaymentReceipt,
  CardGatewayCheckoutSession,
  CardGatewayWebhookEvent,
  CardGatewayRefund,
  CardGatewayDispute,
  RefundRequest,
  WalletLedgerEntry,
  Vendor as VendorEntity,
} from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  isPlatformOwnerRow,
} from '../rbac';
import { assertStepUpFor } from '../auth/session-revoke';

import {
  CARD_GATEWAY_SETTINGS_KEY,
  CARD_GATEWAY_PROVIDER_GENERIC,
  CARD_GATEWAY_TRANSACTIONS_INTEGRATED,
  CARD_GATEWAY_PROVIDERS,
  cardGatewayEnvReady,
  cardGatewayEnvCredentials,
  cardGatewayCredentialsComplete,
  cardGatewayAdapterReady,
} from './card-gateway-state';
import { expansionCardPaymentFrozen } from '../expansion-center/expansion-center.module';
import { assertProbeRateLimit } from '../probe-rate-limit';
import {
  encryptCardGatewayCredentials,
  decryptCardGatewayCredentials,
  cardGatewayCredentialsFingerprint,
  cardGatewayMasterKey,
} from './card-gateway-credentials';
import type { CardGatewayCredentials } from './card-gateway-credentials';
import { PeopleModule, PeopleService } from '../people/people.module';
import { runReceiptSerialized } from '../receipt-atomicity';
import {
  refundParentLockKey,
  commissionPayLockKey,
  lockCommissionPay,
  currentMoneyEm,
  withAdvisoryMoneyLock,
  auditMarkerExists,
  auditRowsByDetail,
  walletLockKey,
  snapshotAfterMoneyCommit,
  rollbackAfterMoneyCommit,
  type AuditLike,
} from '../money-locks';
import {
  fetchPinnedPublicUrl,
  isPrivateOrReservedIp,
  readResponseBodyCapped,
  type DnsLookupFn,
} from '../ssrf-guard';
export {
  CARD_GATEWAY_SETTINGS_KEY,
  CARD_GATEWAY_PROVIDER_GENERIC,
  CARD_GATEWAY_TRANSACTIONS_INTEGRATED,
  cardGatewayEnvReady,
  cardGatewayEffectivelyActive,
} from './card-gateway-state';

export interface CardGatewaySettings {
  enabled: boolean;
  provider: string | null;
  mode: 'test' | 'live';
  activatedAt?: string | null;
  activatedBy?: string | null;
  /** بيانات البوابة مشفّرة AES-256-GCM — لا ترجع للمتصفح أبدًا. */
  credentialsEncrypted?: string | null;
  credentialMeta?: {
    provider: string;
    mode: 'test' | 'live';
    merchantId?: string | null;
    integrationId?: string | null;
    publicKey?: string | null;
    checkoutBaseUrl?: string | null;
    fieldsPresent: string[];
    fingerprint: string;
    savedAt: string;
  } | null;
  lastTest?: {
    ok: boolean;
    at: string;
    fingerprint: string;
    messageAr: string;
  } | null;
  /** P1-5: previous credential sets (encrypted, never returned)
   *  so refunds/reconciliation/webhooks for sessions created
   *  under an older provider/key keep using THAT gateway. */
  credentialArchive?: Array<{
    provider: string;
    fingerprint: string;
    credentialsEncrypted: string;
    archivedAt: string;
  }> | null;
}

export const CARD_GATEWAY_DEFAULT_SETTINGS: CardGatewaySettings = {
  enabled: false,
  provider: null,
  mode: 'test',
  activatedAt: null,
  activatedBy: null,
};

/** Money-adversarial-3 P1-2: a refund row stuck at 'requested'
 *  may ALREADY have executed at the gateway (timeout after the
 *  gateway ran it, crash before saving 'pending'). Releasing its
 *  reserve after a TTL let a second refund pay the same money
 *  again. 'requested' therefore reserves FOREVER until it is
 *  resolved (same-idempotency-key retry re-asks the gateway, or
 *  its webhook lands); the TTL below only flags it stale for
 *  reconciliation surfacing, never for reserve release. */
export const CARD_REFUND_REQUESTED_TTL_MS = 60 * 60 * 1000;
export function isStaleRequestedCardRefund(
  r: { status?: string | null; createdAt?: Date | string | null },
  now: number = Date.now(),
): boolean {
  if (r.status !== 'requested' || !r.createdAt) return false;
  const t = new Date(r.createdAt).getTime();
  return Number.isFinite(t) && now - t > CARD_REFUND_REQUESTED_TTL_MS;
}
/** Minor units reserved by in-flight card refunds (requested
 *  fresh + pending) — the cap a new refund must respect. */
export function reservedCardRefundMinor(
  rows: Array<{
    status?: string | null;
    amountMinor?: number | null;
    createdAt?: Date | string | null;
  }>,
  _now: number = Date.now(),
): number {
  void _now;
  return rows
    .filter((r) => r.status === 'pending' || r.status === 'requested')
    .reduce((sum, r) => sum + Math.max(0, Number(r.amountMinor ?? 0)), 0);
}

/** Money-adv7 P1-1/P1-2/P2-7: settle-time due re-checks (pure,
 *  unit-tested). A deposit session opened AFTER a partial wallet
 *  cover charges only the NET deposit remainder, so depositPaid>0
 *  is expected — reject only when the deposit is already complete
 *  or this amount would push past the vendor deposit. */
export function cardDepositSettleExcess(input: {
  stage?: string | null;
  amount: number;
  depositPaid?: number | string | null;
  vendorDepositAmount?: number | string | null;
}): boolean {
  if (input.stage !== 'deposit') return false;
  const dep = Number(input.vendorDepositAmount ?? 0);
  const paid = Number(input.depositPaid ?? 0);
  if (!(dep > 0)) return paid > 0.005;
  return paid + input.amount > dep + 0.005;
}
/** Money-adv8 P1-2: booking card-checkout stage plan (pure).
 *  A deposit session that settled LESS than the deposit remainder
 *  (price/vendor-deposit change, partial cover) left the booking
 *  partially_paid, and checkout then treated ANY reopen as the
 *  full balance stage — refused outright when balanceMethod was
 *  not 'online', so the deposit remainder was orphaned with no
 *  card path. An incomplete deposit is its own stage again:
 *  due = deposit remainder only, whatever paymentStatus says.
 *  Only a COMPLETE deposit moves reopening to the balance stage. */
export function cardBookingCheckoutPlan(b: {
  totalPrice?: number | string | null;
  paidAmount?: number | string | null;
  paymentStatus?: string | null;
  paymentMode?: string | null;
  vendorDepositAmount?: number | string | null;
  depositPaid?: number | string | null;
}): { stage: 'deposit' | 'balance' | 'full'; dueEgp: number } {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const remaining = r2(
    Math.max(0, Number(b.totalPrice ?? 0) - Number(b.paidAmount ?? 0)),
  );
  const depositRemaining =
    b.paymentMode === 'online_full' || b.paymentMode === 'cash_full'
      ? 0
      : r2(
          Math.max(
            0,
            Number(b.vendorDepositAmount ?? 0) - Number(b.depositPaid ?? 0),
          ),
        );
  if (depositRemaining > 0.005 && depositRemaining < remaining - 0.005)
    return { stage: 'deposit', dueEgp: depositRemaining };
  if (b.paymentStatus === 'partially_paid')
    return { stage: 'balance', dueEgp: remaining };
  return { stage: 'full', dueEgp: remaining };
}
/** Money-adv8 P2-6: receiptAmount on the order/booking snapshot is
 *  the cumulative confirmed receipt money, never just the last
 *  card leg — a balance settle overwriting the deposit leg made
 *  every report reading receiptAmount understate collections. */
export function cardSettleReceiptAmount(input: {
  previousReceiptAmount?: number | string | null;
  previousReceiptStatus?: string | null;
  amount: number;
  capTotal?: number | string | null;
}): number {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const prev =
    input.previousReceiptStatus === 'confirmed'
      ? Math.max(0, Number(input.previousReceiptAmount ?? 0))
      : 0;
  const sum = r2(prev + input.amount);
  const cap = Number(input.capTotal ?? 0);
  return cap > 0 ? Math.min(sum, r2(Math.max(cap, input.amount))) : sum;
}
/** Current amount due on an order at settle time — same formula
 *  resolveDue used at checkout creation, recomputed on the live
 *  row so a reprice between page-open and webhook cannot settle
 *  more than is owed now (excess = exception for gateway refund)
 *  nor mark a raised total paid on a smaller card amount. */
export function cardOrderCurrentDue(o: {
  stage?: string | null;
  total?: number | string | null;
  amountDueNow?: number | string | null;
  balanceDue?: number | string | null;
  walletCreditApplied?: number | string | null;
}): number {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  if (o.stage === 'balance') return r2(Math.max(0, Number(o.balanceDue ?? 0)));
  const dueNow =
    Number(o.amountDueNow ?? 0) > 0
      ? Number(o.amountDueNow)
      : Number(o.total ?? 0);
  return r2(Math.max(0, dueNow - Number(o.walletCreditApplied ?? 0)));
}

export interface HostedCheckoutInput {
  sessionId: string;
  userId: string;
  purpose: string;
  referenceId: string;
  amountMinor: number;
  currency: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
  metadata: Record<string, string | number | boolean>;
}

export interface HostedCheckoutResult {
  providerSessionId: string;
  hostedCheckoutUrl: string;
  expiresAt?: string | null;
}

/** واجهة أي بوابة مستقبلية — التنفيذ الحقيقي يتبدل من غير لمس باقي النظام. */
export interface CardGatewayAdapter {
  provider: string;
  createHostedCheckout(
    input: HostedCheckoutInput,
  ): Promise<HostedCheckoutResult>;
  createRefund?(input: {
    sessionId: string;
    providerSessionId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
    reason?: string;
  }): Promise<{ providerRefundId: string; status: string }>;
  getPaymentStatus?(
    providerSessionId: string,
  ): Promise<{ status: string; amountMinor?: number; currency?: string }>;
}
export const CARD_GATEWAY_PURPOSES = [
  'order',
  'booking',
  'subscription',
  'commission',
  'advertisement',
  'company_subscription',
  'company_commission',
] as const;

export const CARD_GATEWAY_ADAPTER_TOKEN = 'CARD_GATEWAY_ADAPTER';

type FetchFn = typeof fetch;

/** حراس unknown لردود البوابة والـ webhook — بلا any وبلا تغيير
 *  سلوك للقيم السليمة: النص/الرقم/المنطقي يتحول كما كان String/Number
 *  يحوّله، وأي شكل تاني يبقى فارغ/NaN فيفشل التحقق بأمان. */
type UnknownRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is UnknownRecord =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const textValue = (v: unknown, fallback = ''): string =>
  typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean'
      ? String(v)
      : fallback;
const numberValue = (v: unknown): number =>
  typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'
    ? Number(v)
    : NaN;
const recordValue = (v: unknown): UnknownRecord => (isRecord(v) ? v : {});
/** P2-3: a provider-returned hosted checkout URL must be a
 *  public https URL — no embedded credentials, no private/
 *  reserved IP literal, no localhost/internal host. */
export function hostedCheckoutUrlOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !host.includes('.') ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    )
      return false;
    if (/^[0-9.]+$/.test(host) || host.includes(':'))
      return !isPrivateOrReservedIp(host);
    return true;
  } catch {
    return false;
  }
}

/** P2-4: exact event-type classification. Substring matching
 *  settled 'checkout.unpaid' as paid; unknown types are ignored,
 *  never guessed. */
export function classifyCardEvent(
  eventType: string,
): 'paid' | 'failed' | 'expired' | 'cancelled' | 'refund' | 'dispute' | null {
  const t = eventType.trim().toLowerCase();
  if (
    [
      'checkout.paid',
      'payment.paid',
      'checkout.succeeded',
      'payment.succeeded',
      'checkout.completed',
      'payment.completed',
      'checkout.session.completed',
      'paid',
      'succeeded',
      'success',
      'completed',
    ].includes(t)
  )
    return 'paid';
  if (
    [
      'checkout.failed',
      'payment.failed',
      'checkout.declined',
      'payment.declined',
      'failed',
      'declined',
    ].includes(t)
  )
    return 'failed';
  if (['checkout.expired', 'payment.expired', 'expired'].includes(t))
    return 'expired';
  if (
    [
      'checkout.cancelled',
      'checkout.canceled',
      'payment.cancelled',
      'cancelled',
      'canceled',
    ].includes(t)
  )
    return 'cancelled';
  if (t.startsWith('refund.') || t === 'refund') return 'refund';
  if (
    t.startsWith('dispute.') ||
    t.startsWith('chargeback.') ||
    t === 'dispute'
  )
    return 'dispute';
  return null;
}

/** Adapter عام لصفحة دفع مستضافة: POST {base}/checkout/sessions.
 *  لا يُستخدم إلا بعد تفعيل المالك ووجود كل متغيرات البيئة.
 *  Audit3 P2-4: checkoutBaseUrl is owner-supplied, so every call
 *  goes through fetchPinnedPublicUrl (resolve once, every answer
 *  public, IP pinned, redirects never followed, body capped) —
 *  raw fetch followed a 302 to an internal host WITH the Bearer
 *  apiKey and accepted https://169.254.169.254. The opts seam is
 *  for tests only (loopback fake gateway / stub DNS); production
 *  construction passes none. */
export class GenericHostedCheckoutAdapter implements CardGatewayAdapter {
  provider = CARD_GATEWAY_PROVIDER_GENERIC;
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private pinnedOpts: {
      allowLoopback?: boolean;
      lookupFn?: DnsLookupFn;
    } = {},
  ) {}

  private async request(
    pathSuffix: string,
    method: string,
    bodyObj?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<UnknownRecord> {
    const res = await fetchPinnedPublicUrl(
      this.baseUrl.replace(/\/+$/, '') + pathSuffix,
      {
        timeoutMs: 10_000,
        maxBytes: 256 * 1024,
        method,
        body: bodyObj ? JSON.stringify(bodyObj) : undefined,
        headers: {
          ...(bodyObj ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${this.apiKey}`,
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        ...this.pinnedOpts,
      },
    );
    if (!res.ok) throw new Error('provider-http-' + res.status);
    try {
      return recordValue(JSON.parse(res.body.toString('utf8')) as unknown);
    } catch {
      return {};
    }
  }

  async createHostedCheckout(
    input: HostedCheckoutInput,
  ): Promise<HostedCheckoutResult> {
    const data = await this.request(
      '/checkout/sessions',
      'POST',
      {
        client_reference_id: input.sessionId,
        purpose: input.purpose,
        reference_id: input.referenceId,
        amount_minor: input.amountMinor,
        currency: input.currency,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        metadata: input.metadata,
      },
      input.idempotencyKey,
    );
    const providerSessionId = textValue(data.id ?? data.sessionId).trim();
    const hostedCheckoutUrl = textValue(
      data.url ?? data.checkoutUrl ?? data.hostedCheckoutUrl,
    ).trim();
    if (!providerSessionId || !hostedCheckoutUrlOk(hostedCheckoutUrl)) {
      throw new Error('provider-invalid-response');
    }
    return {
      providerSessionId,
      hostedCheckoutUrl,
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null,
    };
  }
  async createRefund(input: {
    sessionId: string;
    providerSessionId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
    reason?: string;
  }) {
    const data = await this.request(
      '/refunds',
      'POST',
      {
        checkout_session_id: input.providerSessionId,
        client_reference_id: input.sessionId,
        amount_minor: input.amountMinor,
        currency: input.currency,
        reason: input.reason ?? null,
      },
      input.idempotencyKey,
    );
    const providerRefundId = textValue(data.id ?? data.refundId).trim();
    if (!providerRefundId) throw new Error('provider-invalid-response');
    return { providerRefundId, status: textValue(data.status, 'pending') };
  }
  async getPaymentStatus(providerSessionId: string) {
    const data = await this.request(
      '/checkout/sessions/' + encodeURIComponent(providerSessionId),
      'GET',
    );
    return {
      status: textValue(data.status, 'unknown'),
      amountMinor:
        numberValue(data.amountMinor ?? data.amount_minor) || undefined,
      currency: typeof data.currency === 'string' ? data.currency : undefined,
    };
  }
}

export class CreateCardCheckoutDto {
  @IsIn([
    'order',
    'booking',
    'subscription',
    'commission',
    'advertisement',
    'company_subscription',
    'company_commission',
  ])
  purpose!: string;
  @IsString() @MaxLength(128) referenceId!: string;
  @IsOptional() @IsInt() @Min(1) @Max(100000000) amountMinor?: number;
  @IsOptional() @IsString() @MaxLength(3) currency?: string;
  @IsString() @MaxLength(2048) successUrl!: string;
  @IsString() @MaxLength(2048) cancelUrl!: string;
  @IsString() @MaxLength(191) idempotencyKey!: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

export class CreateCardRefundDto {
  @IsOptional() @IsInt() @Min(1) @Max(100000000) amountMinor?: number;
  @IsString() @MaxLength(191) idempotencyKey!: string;
  @IsOptional() @IsString() @MaxLength(255) reason?: string;
}
export class SaveCardGatewayCredentialsDto {
  @IsIn(['kashier', 'paymob', 'generic_hosted']) provider!: string;
  @IsOptional() @IsIn(['test', 'live']) mode?: string;
  @IsOptional() @IsString() @MaxLength(128) merchantId?: string;
  @IsOptional() @IsString() @MaxLength(64) integrationId?: string;
  @IsOptional() @IsString() @MaxLength(512) publicKey?: string;
  @IsOptional() @IsString() @MaxLength(1024) apiKey?: string;
  @IsOptional() @IsString() @MaxLength(1024) secretKey?: string;
  @IsOptional() @IsString() @MaxLength(1024) webhookSecret?: string;
  @IsOptional() @IsString() @MaxLength(2048) checkoutBaseUrl?: string;
}

/** Kashier (مصر): جلسة دفع مستضافة بمفتاح سري + Payment API Key،
 *  والـ webhook موقّع بـ Payment API Key (x-kashier-signature). */
export class KashierCheckoutAdapter implements CardGatewayAdapter {
  provider = 'kashier';
  constructor(
    private creds: CardGatewayCredentials,
    private fetchFn: FetchFn = fetch,
  ) {}
  private base() {
    return this.creds.mode === 'live'
      ? 'https://api.kashier.io'
      : 'https://test-api.kashier.io';
  }
  /** P2-2: fixed provider host, but still timeout + body cap +
   *  no redirects (the api-key header must never ride a 302 to
   *  another host). */
  private async call(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; data: UnknownRecord }> {
    const res = await this.fetchFn(this.base() + path, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 300 && res.status < 400)
      throw new Error('provider-redirect-refused');
    const buf = await readResponseBodyCapped(res, 256 * 1024);
    if (buf === null) throw new Error('provider-response-too-large');
    let data: UnknownRecord = {};
    try {
      data = recordValue(JSON.parse(buf.toString('utf8')) as unknown);
    } catch {
      data = {};
    }
    return { status: res.status, data };
  }
  async createHostedCheckout(
    input: HostedCheckoutInput,
  ): Promise<HostedCheckoutResult> {
    const res = await this.call('/v3/payment/sessions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: String(this.creds.secretKey ?? ''),
        'api-key': String(this.creds.apiKey ?? ''),
      },
      body: JSON.stringify({
        expireAt: new Date(Date.now() + 30 * 60000).toISOString(),
        maxFailureAttempts: 3,
        paymentType: 'credit',
        amount: (input.amountMinor / 100).toFixed(2),
        currency: input.currency,
        order: input.sessionId,
        merchantRedirect: input.successUrl,
        display: 'ar',
        type: 'one-time',
        allowedMethods: 'card',
        defaultMethod: 'card',
        merchantId: this.creds.merchantId,
        failureRedirect: false,
        enable3DS: true,
        metaData: { purpose: input.purpose, referenceId: input.referenceId },
      }),
    });
    if (res.status < 200 || res.status >= 300)
      throw new Error('provider-http-' + res.status);
    const data = res.data;
    const nested = recordValue(data.data);
    const url = textValue(data.sessionUrl ?? nested.sessionUrl).trim();
    const id = textValue(data.sessionId ?? nested.sessionId ?? data._id).trim();
    if (!url || !hostedCheckoutUrlOk(url))
      throw new Error('provider-invalid-response');
    return { providerSessionId: id || input.sessionId, hostedCheckoutUrl: url };
  }
  async getPaymentStatus(providerSessionId: string) {
    const res = await this.call(
      '/v3/payment/sessions/' +
        encodeURIComponent(providerSessionId) +
        '/payment',
      {
        headers: {
          Authorization: String(this.creds.secretKey ?? ''),
          'api-key': String(this.creds.apiKey ?? ''),
        },
      },
    );
    if (res.status < 200 || res.status >= 300)
      throw new Error('provider-http-' + res.status);
    const data = res.data;
    const nested = recordValue(data.data);
    const st = textValue(data.status ?? nested.status, 'unknown').toUpperCase();
    return {
      // P2-4: unknown/in-flight Kashier statuses stay unknown —
      // never translated to failed.
      status:
        st === 'SUCCESS' || st === 'PAID' || st === 'COMPLETED'
          ? 'paid'
          : st === 'FAILED' || st === 'DECLINED'
            ? 'failed'
            : st === 'EXPIRED'
              ? 'expired'
              : st === 'CANCELLED' || st === 'CANCELED'
                ? 'cancelled'
                : 'unknown',
      amountMinor:
        data.amount != null
          ? Math.round(numberValue(data.amount) * 100)
          : undefined,
      currency: typeof data.currency === 'string' ? data.currency : undefined,
    };
  }
}

function envValue(name: string): string {
  return (process.env[name] ?? '').trim();
}

function httpsUrlReady(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

@Injectable()
export class CardGatewayService {
  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(CardGatewayCheckoutSession)
    private sessions: Repository<CardGatewayCheckoutSession>,
    @InjectRepository(CardGatewayWebhookEvent)
    private events: Repository<CardGatewayWebhookEvent>,
    @InjectDataSource() private ds: DataSource,
    @Optional()
    @Inject(CARD_GATEWAY_ADAPTER_TOKEN)
    private injectedAdapter?: CardGatewayAdapter,
    @Optional() private people?: PeopleService,
  ) {}

  private async readSettings(): Promise<CardGatewaySettings> {
    return (await this.readSettingsCas()).settings;
  }

  /** P1-3: settings + the exact stored value as CAS token.
   *  Every mutator reads through this pair and writes with the
   *  token, so a slow connection test can no longer resurrect
   *  enabled:true / old credentials over a concurrent save. */
  private async readSettingsCas(): Promise<{
    settings: CardGatewaySettings;
    expected: string;
  }> {
    const row = await this.config.findOne({
      where: { key: CARD_GATEWAY_SETTINGS_KEY },
    });
    const v = recordValue(row?.value) as Partial<CardGatewaySettings>;
    const settings: CardGatewaySettings = {
      ...CARD_GATEWAY_DEFAULT_SETTINGS,
      ...v,
      enabled: v.enabled === true,
      provider:
        typeof v.provider === 'string' && v.provider ? v.provider : null,
      mode: v.mode === 'live' ? 'live' : 'test',
      credentialsEncrypted:
        typeof v.credentialsEncrypted === 'string'
          ? v.credentialsEncrypted
          : null,
      credentialMeta: v.credentialMeta ?? null,
      lastTest: v.lastTest ?? null,
      credentialArchive: Array.isArray(v.credentialArchive)
        ? v.credentialArchive
        : null,
    };
    return { settings, expected: canonicalJson(row?.value ?? null) };
  }

  private async writeSettings(
    s: CardGatewaySettings,
    expected: string,
  ): Promise<void> {
    const conflict = () =>
      new ConflictException(
        'إعدادات بوابة البطاقة اتغيرت من مكان تاني — حدّث الصفحة وحاول تاني، ومفيش حاجة اتفعّلت',
      );
    const ds = this.ds as DataSource & {
      transaction?: DataSource['transaction'];
    };
    if (ds && typeof ds.transaction === 'function') {
      await ds.transaction(async (mgr) => {
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'card_gateway_settings',
        ]);
        const locked = await mgr.query<Array<{ id: string; value: unknown }>>(
          'SELECT id, value FROM app_config WHERE key = $1 FOR UPDATE',
          [CARD_GATEWAY_SETTINGS_KEY],
        );
        if (canonicalJson(locked[0]?.value ?? null) !== expected)
          throw conflict();
        const repo = mgr.getRepository(AppConfig);
        if (locked.length) {
          for (const row of locked)
            await repo.update({ id: row.id }, { value: s });
        } else {
          await repo.save(
            repo.create({ key: CARD_GATEWAY_SETTINGS_KEY, value: s }),
          );
        }
      });
      return;
    }
    // Legacy unit fakes without a transaction: still CAS-check
    // against the current row before saving.
    const existing = await this.config.findOne({
      where: { key: CARD_GATEWAY_SETTINGS_KEY },
    });
    if (canonicalJson(existing?.value ?? null) !== expected) throw conflict();
    if (existing) await this.config.save(Object.assign(existing, { value: s }));
    else {
      await this.config.save(
        this.config.create({ key: CARD_GATEWAY_SETTINGS_KEY, value: s }),
      );
    }
  }

  /** Archive a credential set being replaced (P1-5), deduped by
   *  fingerprint, capped at the 5 most recent. */
  private archiveCredentials(
    s: CardGatewaySettings,
    creds: CardGatewayCredentials | null,
    encrypted: string | null,
  ): CardGatewaySettings['credentialArchive'] {
    const archive = [...(s.credentialArchive ?? [])];
    if (creds && encrypted) {
      const fingerprint = cardGatewayCredentialsFingerprint(creds);
      if (!archive.some((a) => a.fingerprint === fingerprint)) {
        archive.unshift({
          provider: creds.provider,
          fingerprint,
          credentialsEncrypted: encrypted,
          archivedAt: new Date().toISOString(),
        });
      }
    }
    return archive.slice(0, 5);
  }

  /** Every credential set that may still own live sessions:
   *  current stored, archived previous, env. */
  private allCredentialSets(s: CardGatewaySettings): CardGatewayCredentials[] {
    const out: CardGatewayCredentials[] = [];
    const seen = new Set<string>();
    const push = (c: CardGatewayCredentials | null) => {
      if (!c) return;
      const fp = cardGatewayCredentialsFingerprint(c);
      if (seen.has(fp)) return;
      seen.add(fp);
      out.push(c);
    };
    push(this.storedCredentials(s));
    for (const a of s.credentialArchive ?? [])
      push(decryptCardGatewayCredentials(a.credentialsEncrypted));
    push(cardGatewayEnvCredentials());
    return out;
  }

  private adapterForCreds(
    creds: CardGatewayCredentials,
  ): CardGatewayAdapter | null {
    if (!cardGatewayCredentialsComplete(creds)) return null;
    if (creds.provider === 'kashier') return new KashierCheckoutAdapter(creds);
    if (creds.provider === CARD_GATEWAY_PROVIDER_GENERIC)
      return new GenericHostedCheckoutAdapter(
        String(creds.checkoutBaseUrl),
        String(creds.apiKey),
      );
    return null;
  }

  /** P1-5: the adapter for a SESSION's own gateway — matched by
   *  the credential fingerprint stamped at mint, else by
   *  provider among current+archived sets. Null when the
   *  session's gateway credentials are gone (manual path). */
  private adapterForSession(
    s: CardGatewaySettings,
    session: { provider: string; metadata?: Record<string, unknown> | null },
  ): CardGatewayAdapter | null {
    if (this.injectedAdapter)
      return this.injectedAdapter.provider === session.provider
        ? this.injectedAdapter
        : null;
    const sets = this.allCredentialSets(s).filter(
      (c) => c.provider === session.provider,
    );
    const rawFp = session.metadata?.credentialFingerprint;
    const fp = typeof rawFp === 'string' ? rawFp : '';
    const exact = fp
      ? sets.find((c) => cardGatewayCredentialsFingerprint(c) === fp)
      : undefined;
    const creds = exact ?? (fp ? undefined : sets[0]);
    return creds ? this.adapterForCreds(creds) : null;
  }

  /** المالك نفسه بهويته بس (admin + بريد المالك، 2026-12-21) —
   *  لا موظف ممنوح admin.config ولا أدمن تاني ولا أي دور تاني.
   *  بيانات اعتماد بوابة دفع = حساس/مالي، فمستوى Platform Owner. */
  private async assertOwner(user: AuthedUser): Promise<void> {
    const db = user?.id
      ? await this.users.findOne({ where: { id: user.id } })
      : null;
    if (!isPlatformOwnerRow(db)) {
      throw new ForbiddenException('الإجراء ده لمالك المنصة بس');
    }
  }

  private providerFromEnv(): string | null {
    const p = envValue('CARD_GATEWAY_PROVIDER').toLowerCase();
    return p || null;
  }

  private modeFromEnv(): 'test' | 'live' {
    return (process.env.CARD_GATEWAY_MODE ?? '').trim().toLowerCase() === 'live'
      ? 'live'
      : 'test';
  }

  private storedCredentials(
    s?: CardGatewaySettings,
  ): CardGatewayCredentials | null {
    return s ? decryptCardGatewayCredentials(s.credentialsEncrypted) : null;
  }

  /** جاهزية التفعيل بأسماء الخطوات وحالتها بس — بلا أي قيمة سرية.
   *  البيانات إما ملصوقة في خانات المالك ومشفّرة، أو في البيئة. */
  readiness(s?: CardGatewaySettings) {
    const creds = this.storedCredentials(s);
    const envReady = cardGatewayEnvReady();
    const provider = creds?.provider ?? this.providerFromEnv();
    const mode = creds?.mode ?? this.modeFromEnv();
    const complete = !!creds && cardGatewayCredentialsComplete(creds);
    const adapterReady =
      !!this.injectedAdapter || cardGatewayAdapterReady(provider);
    const envCreds = creds ? null : cardGatewayEnvCredentials();
    const effectiveCreds = creds ?? envCreds;
    const fingerprint = effectiveCreds
      ? cardGatewayCredentialsFingerprint(effectiveCreds)
      : null;
    // P1-7: env credentials need the same fingerprint-bound
    // passing test as pasted ones — no env exemption.
    const tested =
      !!this.injectedAdapter ||
      (!!fingerprint &&
        s?.lastTest?.ok === true &&
        s.lastTest.fingerprint === fingerprint);
    const checklist = [
      { key: 'provider', labelAr: 'اختيار بوابة الدفع', ready: !!provider },
      {
        key: 'credentials',
        labelAr: 'لصق بيانات البوابة في الخانات وحفظها مشفّرة',
        ready: complete || envReady,
      },
      {
        key: 'encryption',
        labelAr: 'تشفير البيانات على الخادم',
        ready: !!cardGatewayMasterKey() || envReady,
      },
      {
        key: 'adapter',
        labelAr: 'ربط البوابة المختارة بالدفع والإشعارات',
        ready: adapterReady,
      },
      {
        key: 'connectionTest',
        labelAr: 'نجاح اختبار الاتصال بنفس البيانات',
        ready: tested,
      },
      {
        key: 'liveMode',
        labelAr:
          'الوضع الحقيقي (Live) بمفاتيح حقيقية — التجريبي للاختبار بس ومش بيفتح التفعيل',
        ready: mode === 'live',
      },
      {
        key: 'transactionsIntegrated',
        labelAr: 'ربط البطاقة بكل المعاملات',
        ready: CARD_GATEWAY_TRANSACTIONS_INTEGRATED || !!this.injectedAdapter,
      },
    ];
    return {
      provider,
      mode,
      fingerprint,
      ready: checklist.every((c) => c.ready),
      checklist,
    };
  }

  private adapter(s?: CardGatewaySettings): CardGatewayAdapter | null {
    if (this.injectedAdapter) return this.injectedAdapter;
    const creds = this.storedCredentials(s) ?? cardGatewayEnvCredentials();
    return creds ? this.adapterForCreds(creds) : null;
  }

  private async log(
    actorId: string,
    action: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = actorId
      ? await this.repo(User).findOne({ where: { id: actorId } })
      : null;
    const audit = this.repo(AuditLog);
    await audit.save(
      audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType: 'card_gateway',
        resourceId: 'card_gateway',
        details,
      }),
    );
  }

  private effectivelyEnabled(s: CardGatewaySettings): boolean {
    return s.enabled && this.readiness(s).ready && !!this.adapter(s);
  }

  private statusView(s: CardGatewaySettings, frozen = false) {
    const r = this.readiness(s);
    const credentialsReadable =
      !s.credentialsEncrypted || !!this.storedCredentials(s);
    return {
      enabled: !frozen && this.effectivelyEnabled(s),
      configuredEnabled: s.enabled,
      visibleToCustomers: !frozen && this.effectivelyEnabled(s),
      ready: r.ready,
      canActivate: r.ready && r.mode === 'live' && !!this.adapter(s),
      provider: s.provider ?? r.provider,
      mode: s.enabled ? s.mode : r.mode,
      checklist: r.checklist,
      webhookPath: '/card-gateway/webhook',
      providers: [...CARD_GATEWAY_PROVIDERS],
      // P2-14: publicKey + credential fingerprint stay server-
      // side (offline verification oracle); the panel needs
      // provider/mode/ids only.
      credentialMeta: s.credentialMeta
        ? {
            provider: s.credentialMeta.provider,
            mode: s.credentialMeta.mode,
            merchantId: s.credentialMeta.merchantId ?? null,
            integrationId: s.credentialMeta.integrationId ?? null,
            checkoutBaseUrl: s.credentialMeta.checkoutBaseUrl ?? null,
            fieldsPresent: s.credentialMeta.fieldsPresent,
            savedAt: s.credentialMeta.savedAt,
          }
        : null,
      lastTest: s.lastTest ?? null,
      credentialsSaved: !!s.credentialsEncrypted,
      credentialsReadable,
      expansionFrozen: frozen,
      hostedCheckoutOnly: true,
      cardDataStored: false,
      activatedAt: s.activatedAt ?? null,
      messageAr: frozen
        ? 'الدفع بالبطاقة مجمّد من سيرفرات التحكم — صفحات دفع جديدة واقفة لحد ما تفك التجميد من هناك.'
        : !credentialsReadable
          ? 'بيانات البوابة المحفوظة مش قابلة للفك (مفتاح التشفير اتغير غالبًا) — الصقها من جديد واحفظ واختبر، والطريقة مقفلة ومخفية لحد كده.'
          : this.effectivelyEnabled(s)
            ? 'الدفع بالبطاقة مفعّل من المالك.'
            : 'الدفع بالبطاقة مقفل ومخفي عن كل المستخدمين لحد ما تفعّله بنفسك بعد تجهيز البوابة.',
    };
  }

  async getStatus(user: AuthedUser) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const frozen = await expansionCardPaymentFrozen(this.config).catch(
      () => false,
    );
    return this.statusView(await this.readSettings(), frozen);
  }

  async enable(user: AuthedUser) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const { settings: s, expected } = await this.readSettingsCas();
    const r = this.readiness(s);
    const frozen = await expansionCardPaymentFrozen(this.config).catch(
      () => false,
    );
    if (frozen) {
      return {
        ...this.statusView({ ...s, enabled: false }, true),
        needsConnection: true,
        messageAr:
          'الدفع بالبطاقة مجمّد من سيرفرات التحكم — فك التجميد من هناك الأول، وبعدها فعّل. الطريقة فضلت مقفولة ومخفية.',
      };
    }
    if (!r.ready || !this.adapter(s)) {
      return {
        ...this.statusView({ ...s, enabled: false }),
        needsConnection: true,
        messageAr:
          r.mode !== 'live'
            ? 'انت في الوضع التجريبي (Test) — ده للاختبار بس والتفعيل مقفول فيه. بدّل للوضع الحقيقي (Live) والصق المفاتيح الحقيقية واختبر الاتصال، وبعدها فعّل. الطريقة فضلت مقفولة ومخفية.'
            : 'لسه البوابة مش جاهزة — اختر البوابة والصق بياناتها في الخانات واختبر الاتصال، وبعدها اضغط تفعيل. الطريقة فضلت مقفولة ومخفية.',
      };
    }
    if (!s.enabled) {
      // P1-5: archive env credentials (encrypted) at activation
      // so a later env rotation cannot orphan live sessions.
      const envCreds = this.storedCredentials(s)
        ? null
        : cardGatewayEnvCredentials();
      const next: CardGatewaySettings = {
        ...s,
        enabled: true,
        provider: r.provider,
        mode: r.mode,
        activatedAt: new Date().toISOString(),
        activatedBy: user.id,
        credentialArchive:
          envCreds && cardGatewayMasterKey()
            ? this.archiveCredentials(
                s,
                envCreds,
                encryptCardGatewayCredentials(envCreds),
              )
            : s.credentialArchive,
      };
      await this.writeSettings(next, expected);
      await this.log(user.id, 'card_gateway.enabled', {
        provider: next.provider,
        mode: next.mode,
      });
      return { ...this.statusView(next), needsConnection: false };
    }
    return { ...this.statusView(s), needsConnection: false };
  }

  async disable(user: AuthedUser) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const { settings: s, expected } = await this.readSettingsCas();
    if (s.enabled) {
      const next = { ...s, enabled: false };
      await this.writeSettings(next, expected);
      await this.log(user.id, 'card_gateway.disabled', {
        provider: s.provider,
        mode: s.mode,
      });
      return { ...this.statusView(next), needsConnection: false };
    }
    return { ...this.statusView(s), needsConnection: !this.readiness(s).ready };
  }

  private normalizeCredentials(
    dto: SaveCardGatewayCredentialsDto,
    existing?: CardGatewayCredentials | null,
  ): CardGatewayCredentials {
    const clean = (v?: string) => {
      const t = String(v ?? '').trim();
      return t ? t.slice(0, 1024) : undefined;
    };
    // P2-10: blank secret fields keep the saved value ONLY for
    // the same provider+mode (the panel placeholder promises
    // exactly that); a provider/mode change with blank secrets
    // is refused below as incomplete instead of silently
    // reusing the old gateway's secrets.
    const keep =
      existing &&
      existing.provider === dto.provider &&
      existing.mode === (dto.mode === 'live' ? 'live' : 'test')
        ? existing
        : null;
    const creds: CardGatewayCredentials = {
      provider: dto.provider,
      mode: dto.mode === 'live' ? 'live' : 'test',
      merchantId: clean(dto.merchantId) ?? keep?.merchantId,
      integrationId: clean(dto.integrationId) ?? keep?.integrationId,
      publicKey: clean(dto.publicKey) ?? keep?.publicKey,
      apiKey: clean(dto.apiKey) ?? keep?.apiKey,
      secretKey: clean(dto.secretKey) ?? keep?.secretKey,
      webhookSecret: clean(dto.webhookSecret) ?? keep?.webhookSecret,
      checkoutBaseUrl:
        clean(dto.checkoutBaseUrl)?.replace(/\/+$/, '') ??
        keep?.checkoutBaseUrl,
    };
    if (!cardGatewayCredentialsComplete(creds)) {
      throw new BadRequestException(
        'بيانات البوابة ناقصة أو شكلها مش مظبوط — راجع الخانات المطلوبة للبوابة المختارة',
      );
    }
    return creds;
  }

  /** حفظ بيانات البوابة مشفّرة — المالك نفسه + تأكيد كلمة مرور.
   *  الحفظ لا يفعّل شيئًا: الطريقة تفضل مخفية لحد ضغط «تفعيل». */
  async saveCredentials(user: AuthedUser, dto: SaveCardGatewayCredentialsDto) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const { settings: s, expected } = await this.readSettingsCas();
    const creds = this.normalizeCredentials(dto, this.storedCredentials(s));
    if (!cardGatewayMasterKey()) {
      throw new ServiceUnavailableException(
        'مفتاح تشفير الخادم مش مضبوط — البيانات ما اتحفظتش',
      );
    }
    const fields: string[] = (
      [
        'merchantId',
        'integrationId',
        'publicKey',
        'apiKey',
        'secretKey',
        'webhookSecret',
        'checkoutBaseUrl',
      ] as const
    ).filter((k) => !!creds[k]);
    const next: CardGatewaySettings = {
      ...s,
      enabled: false,
      provider: creds.provider,
      mode: creds.mode,
      credentialsEncrypted: encryptCardGatewayCredentials(creds),
      credentialMeta: {
        provider: creds.provider,
        mode: creds.mode,
        merchantId: creds.merchantId ?? null,
        integrationId: creds.integrationId ?? null,
        publicKey: creds.publicKey ?? null,
        checkoutBaseUrl: creds.checkoutBaseUrl ?? null,
        fieldsPresent: fields,
        fingerprint: cardGatewayCredentialsFingerprint(creds),
        savedAt: new Date().toISOString(),
      },
      lastTest: null,
      // P1-5: the replaced set stays available (encrypted) for
      // sessions created under it.
      credentialArchive: this.archiveCredentials(
        s,
        this.storedCredentials(s) ??
          (s.credentialsEncrypted ? null : cardGatewayEnvCredentials()),
        s.credentialsEncrypted ??
          (cardGatewayEnvCredentials()
            ? encryptCardGatewayCredentials(cardGatewayEnvCredentials()!)
            : null),
      ),
    };
    await this.writeSettings(next, expected);
    await this.log(user.id, 'card_gateway.credentials_saved', {
      provider: creds.provider,
      mode: creds.mode,
      fields,
    });
    return this.statusView(next);
  }

  /** اختبار اتصال بلا دفع وبلا تفعيل — نتيجة مربوطة ببصمة البيانات. */
  async testConnection(user: AuthedUser, dto?: SaveCardGatewayCredentialsDto) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    assertProbeRateLimit('card-test-connection', user.id);
    const { settings: s, expected } = await this.readSettingsCas();
    const stored = this.storedCredentials(s);
    const hasDraft =
      !!dto?.provider &&
      (['apiKey', 'secretKey', 'webhookSecret', 'publicKey'] as const).some(
        (k) => !!dto[k],
      );
    // P2-10: changing the provider/mode selector without new
    // secrets must not silently test the OLD saved gateway.
    if (
      dto?.provider &&
      !hasDraft &&
      stored &&
      (dto.provider !== stored.provider ||
        (dto.mode === 'live' ? 'live' : 'test') !== stored.mode)
    ) {
      throw new BadRequestException(
        'غيّرت البوابة أو الوضع من غير ما تلصق بيانات جديدة — الاختبار كان هيجرب البوابة المحفوظة القديمة. الصق بيانات الاختيار الجديد واحفظها الأول',
      );
    }
    const creds =
      hasDraft && dto
        ? this.normalizeCredentials(dto, stored)
        : (stored ?? cardGatewayEnvCredentials());
    if (!creds) {
      throw new BadRequestException(
        'الصق بيانات البوابة واحفظها الأول، وبعدها اختبر الاتصال',
      );
    }
    let ok = false;
    let messageAr = '';
    try {
      if (this.injectedAdapter) {
        ok = true;
        messageAr = 'الاتصال التجريبي ناجح.';
      } else if (creds.provider === 'kashier') {
        const base =
          creds.mode === 'live'
            ? 'https://api.kashier.io'
            : 'https://test-api.kashier.io';
        // P1-7: send BOTH keys (secret + payment api-key, the
        // webhook signing key) and accept only the authenticated
        // "session not found" answer. 401/403 = rejected keys,
        // 429/5xx/redirect = NOT a pass (they used to pass).
        // merchantId shape + ksk_ prefix/mode are validated in
        // completeness; a wrong merchantId still needs the real
        // gateway check at activation (NOT RUN here).
        const res = await fetch(
          base + '/v3/payment/sessions/connection-test/payment',
          {
            headers: {
              Authorization: String(creds.secretKey ?? ''),
              'api-key': String(creds.apiKey ?? ''),
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(10000),
          },
        );
        await readResponseBodyCapped(res, 64 * 1024).catch(() => null);
        ok = res.status === 404 || res.status === 200;
        messageAr = ok
          ? 'البوابة ردت وقبلت المفاتيح (جلسة الاختبار غير موجودة زي المتوقع).'
          : res.status === 401 || res.status === 403
            ? 'البوابة رفضت المفاتيح — راجع Secret Key وPayment API Key والوضع (تجريبي/حقيقي).'
            : `البوابة ردت بحالة ${res.status} — ده مش نجاح اختبار، حاول تاني بعد شوية. الطريقة فضلت مقفلة.`;
      } else if (creds.provider === CARD_GATEWAY_PROVIDER_GENERIC) {
        // Audit3 P2-4: owner-supplied base URL — pinned SSRF guard,
        // no redirects, Bearer key never leaves to a private host.
        const res = await fetchPinnedPublicUrl(
          String(creds.checkoutBaseUrl).replace(/\/+$/, '') + '/health',
          {
            timeoutMs: 10_000,
            maxBytes: 64 * 1024,
            headers: {
              Authorization: 'Bearer ' + String(creds.apiKey ?? ''),
            },
          },
        );
        // P1-7: any 2xx is not proof (an SPA answers 200 to
        // every path). The generic gateway contract is
        // GET /health -> JSON {status:'ok'} with the Bearer key.
        let healthy = false;
        try {
          const body = JSON.parse(res.body.toString('utf8')) as {
            status?: unknown;
          };
          healthy = body?.status === 'ok';
        } catch {
          healthy = false;
        }
        ok = res.ok && healthy;
        messageAr = ok
          ? 'البوابة ردت بصحة سليمة وقبلت مفتاح الربط.'
          : 'البوابة ما ردتش بصحة سليمة ({status: ok}) على اختبار الاتصال — راجع الرابط والمفتاح.';
      } else {
        messageAr =
          'بيانات Paymob اتحفظت، وربطها بالدفع والإشعارات لسه بيكمل — التفعيل هيفتح بعد اكتماله واختباره.';
      }
    } catch {
      ok = false;
      messageAr = 'ماقدرناش نوصل للبوابة دلوقتي — راجع البيانات وحاول تاني.';
    }
    const fingerprint = cardGatewayCredentialsFingerprint(creds);
    const savedFingerprint = stored
      ? cardGatewayCredentialsFingerprint(stored)
      : cardGatewayEnvCredentials()
        ? cardGatewayCredentialsFingerprint(cardGatewayEnvCredentials()!)
        : undefined;
    if (!hasDraft || savedFingerprint === fingerprint) {
      const next = {
        ...s,
        lastTest: {
          ok,
          at: new Date().toISOString(),
          fingerprint,
          messageAr,
        },
      };
      await this.writeSettings(next, expected);
      await this.log(user.id, 'card_gateway.connection_tested', {
        provider: creds.provider,
        mode: creds.mode,
        ok,
      });
      return { ...this.statusView(next), testOk: ok, testMessageAr: messageAr };
    }
    return { ...this.statusView(s), testOk: ok, testMessageAr: messageAr };
  }

  private sanitizeMetadata(
    input?: Record<string, unknown>,
  ): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(input ?? {}).slice(0, 20)) {
      if (/card|pan|cvv|cvc|expiry|password|secret|token/i.test(k)) {
        throw new BadRequestException(
          'ممنوع إرسال بيانات بطاقة أو أسرار للمنصة',
        );
      }
      if (typeof v === 'string') {
        // P2-3: a card number in a VALUE (note=4111...) was
        // stored and forwarded — scan digit runs, Luhn-checked.
        const digits = v.replace(/[\s-]/g, '');
        const pan = digits.match(/\d{13,19}/)?.[0];
        if (pan) {
          let sum = 0;
          let dbl = false;
          for (let i = pan.length - 1; i >= 0; i--) {
            let d = pan.charCodeAt(i) - 48;
            if (dbl) {
              d *= 2;
              if (d > 9) d -= 9;
            }
            sum += d;
            dbl = !dbl;
          }
          if (sum % 10 === 0)
            throw new BadRequestException(
              'ممنوع إرسال بيانات بطاقة أو أسرار للمنصة',
            );
        }
        out[k.slice(0, 64)] = v.slice(0, 255);
      } else if (typeof v === 'number' && Number.isFinite(v))
        out[k.slice(0, 64)] = v;
      else if (typeof v === 'boolean') out[k.slice(0, 64)] = v;
    }
    return out;
  }

  private sessionView(s: CardGatewayCheckoutSession) {
    return {
      id: s.id,
      purpose: s.purpose,
      referenceId: s.referenceId,
      amountMinor: s.amountMinor,
      currency: s.currency,
      status: s.status,
      provider: s.provider,
      hostedCheckoutUrl: s.hostedCheckoutUrl ?? null,
      expiresAt: s.expiresAt ?? null,
      paidAt: s.paidAt ?? null,
      createdAt: s.createdAt,
    };
  }

  private repo<T extends object>(entity: EntityTarget<T>): Repository<T> {
    // Money-adversarial-4 P1-1: inside a money transition every
    // read/write rides the ONE ambient transaction — the marker,
    // the effect and the session save commit or roll back
    // together (a crash can no longer strand refundedMinor
    // without its applied-marker).
    const em = currentMoneyEm();
    if (em) return em.getRepository(entity);
    // Injected repos keep working for legacy unit fakes whose ds
    // has no getRepository for these entities.
    if (entity === CardGatewayCheckoutSession)
      return this.sessions as Repository<T>;
    if (entity === CardGatewayWebhookEvent) return this.events as Repository<T>;
    if (entity === AuditLog) return this.audit as Repository<T>;
    if (entity === User) return this.users as Repository<T>;
    if (entity === AppConfig) return this.config as Repository<T>;
    return this.ds.getRepository(entity);
  }
  private sessionsRepo(): Repository<CardGatewayCheckoutSession> {
    return this.repo(CardGatewayCheckoutSession);
  }
  private eventsRepo(): Repository<CardGatewayWebhookEvent> {
    return this.repo(CardGatewayWebhookEvent);
  }
  private minor(egp: unknown): number {
    return Math.round((Number(egp) || 0) * 100);
  }
  private egp(minor: number): number {
    return Math.round(minor) / 100;
  }

  /** Money-adversarial-2: serialize a money transition per key —
   *  in-process mutex + a Postgres advisory xact lock held for the
   *  callback (effects run on the normal repos; the lock tx only
   *  excludes other processes). Legacy unit fakes without
   *  ds.transaction get the in-process mutex alone. */
  private async withMoneyLock<T>(
    key: string | string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const keys = [
      ...new Set((Array.isArray(key) ? key : [key]).filter(Boolean)),
    ];
    return runReceiptSerialized(keys, () =>
      withAdvisoryMoneyLock(this.ds, keys, () => fn()),
    );
  }

  /** Money-adversarial-3: shared lock keys for a session's money
   *  exits, in global order settlement -> commission-pay ->
   *  refund-parent -> card-refund (see money-locks.ts).
   *  commission-pay joins the set because a commission-purpose
   *  refund/dispute-lost RE-RAISES owed (negative ledger row +
   *  statement re-open) — without it that raise could commit
   *  inside auto-unfreeze's locked recheck and unfreeze a debtor.
   *  FAIL-CLOSED (2026-12-24): a parent/receipt lookup ERROR no
   *  longer catch-swallows to null and silently drops the
   *  settlement/commission-pay keys — it propagates, so the
   *  refund/dispute door does not run unlocked. A subscription/
   *  commission session whose receipt row is missing or names no
   *  vendor likewise throws instead of dropping the keys (the
   *  receipt is the vendor whose owed a reversal re-raises).
   *  Order/booking with a genuinely vendor-less parent row still
   *  get parent+session locks; company purposes carry no vendorId
   *  and take no commission-pay (company dues are not vendor
   *  commission owed / activity freeze). Card stays OFF until
   *  owner activation — no gate/default changes here. */
  private async sessionMoneyLockKeys(
    session: CardGatewayCheckoutSession,
  ): Promise<string[]> {
    const keys: string[] = [];
    // D24-07: whitespace-only metadata vendorId is truthy and
    // skipped both lookups, dropping settlement/commission-pay
    // keys. Trim first so blank resolves exactly like missing.
    let vendorId = String(session.metadata?.vendorId ?? '').trim();
    if (
      !vendorId &&
      (session.purpose === 'order' || session.purpose === 'booking')
    ) {
      const parent = await this.repo(
        session.purpose === 'order' ? Order : Booking,
      ).findOne({ where: { id: session.referenceId } });
      vendorId = String(
        (parent as { vendorId?: string | null } | null)?.vendorId ?? '',
      );
    }
    if (
      !vendorId &&
      (session.purpose === 'subscription' || session.purpose === 'commission')
    ) {
      // Legacy session without metadata.vendorId: the receipt row
      // names the vendor. Missing receipt/vendor = unresolved =
      // fail closed, never a silently shorter key set.
      const receipt = await this.repo(SubscriptionPaymentReceipt).findOne({
        where: { id: session.referenceId },
      });
      vendorId = String(receipt?.vendorId ?? '');
      if (!vendorId) throw new Error('card-session-vendor-unresolved');
    }
    if (vendorId) {
      keys.push(`settlement:${vendorId}`);
      keys.push(commissionPayLockKey(vendorId));
    }
    if (session.purpose === 'order' || session.purpose === 'booking')
      keys.push(refundParentLockKey(session.purpose, session.referenceId));
    keys.push(`card-refund:${session.id}`);
    return keys;
  }

  /** المبلغ المستحق يُحسب من السيرفر من المعاملة نفسها — العميل
   *  لا يحدد المبلغ أبدًا. كل أنواع المعاملات: طلب/حجز/اشتراك/
   *  عمولة/إعلان مدفوع. اشتراك وعمولة شركة التوصيل يمران كنشاط
   *  تاجر بنفس المسار. */
  /** adv5 classifieds P1-2: an ad may take card money only while
   *  pending review, unpaid (no manual receipt in flight either),
   *  nothing already paid, and its period has not ended. */
  private adCardPayable(a: AdCampaign): boolean {
    if (a.status !== 'pending') return false;
    if (a.paymentStatus !== 'unpaid') return false;
    if (!(Number(a.price) > 0)) return false;
    if (a.paidAmount != null && Number(a.paidAmount) > 0) return false;
    if (a.endsAt) {
      const end = String(a.endsAt).slice(0, 10);
      const today = new Date().toISOString().slice(0, 10);
      if (end < today) return false;
    }
    return true;
  }

  private async resolveDue(
    user: AuthedUser,
    dto: CreateCardCheckoutDto,
  ): Promise<{
    amountMinor: number;
    meta: Record<string, string | number | boolean>;
  }> {
    const bad = (m: string): never => {
      throw new BadRequestException(m);
    };
    if (dto.purpose === 'order') {
      const o = await this.repo(Order).findOne({
        where: { id: dto.referenceId },
      });
      if (!o || o.userId !== user.id) throw new NotFoundException();
      if (
        o.status === 'cancelled' ||
        o.paymentStatus === 'paid' ||
        o.paymentStatus === 'refunded'
      )
        bad('الطلب ده مش مستني دفع');
      const v = o.vendorId
        ? await this.repo(Vendor).findOne({ where: { id: o.vendorId } })
        : null;
      if (!v?.enabledPaymentMethods?.includes('card_gateway'))
        bad('النشاط ده مش بيوفّر الدفع بالبطاقة');
      const balanceStage =
        o.paymentStatus === 'partially_paid' && Number(o.balanceDue) > 0;
      if (!balanceStage && o.paymentMethod !== 'card_gateway')
        bad('طريقة دفع الطلب مش بطاقة');
      if (balanceStage && o.balanceMethod !== 'online')
        bad('باقي الطلب ده كاش عند الاستلام');
      const dueEgp = balanceStage
        ? Number(o.balanceDue)
        : Math.max(
            0,
            (Number(o.amountDueNow) > 0
              ? Number(o.amountDueNow)
              : Number(o.total)) - Number(o.walletCreditApplied || 0),
          );
      return {
        amountMinor: this.minor(dueEgp),
        meta: {
          vendorId: o.vendorId ?? '',
          stage: balanceStage ? 'balance' : 'initial',
        },
      };
    }
    if (dto.purpose === 'booking') {
      const b = await this.repo(Booking).findOne({
        where: { id: dto.referenceId },
      });
      if (!b || b.userId !== user.id) throw new NotFoundException();
      if (
        b.status === 'cancelled' ||
        b.paymentStatus === 'paid' ||
        b.paymentStatus === 'refunded'
      )
        bad('الحجز ده مش مستني دفع');
      const v = b.vendorId
        ? await this.repo(Vendor).findOne({ where: { id: b.vendorId } })
        : null;
      if (!v?.enabledPaymentMethods?.includes('card_gateway'))
        bad('النشاط ده مش بيوفّر الدفع بالبطاقة');
      // Money-adv8 P1-2: stage from the plan — an incomplete
      // deposit reopens as a deposit session for its remainder
      // (collectible by card, the booking's payment method), not
      // as the full balance and not refused for a cash balance.
      const plan = cardBookingCheckoutPlan(b);
      if (plan.stage === 'balance' && b.balanceMethod !== 'online')
        bad('باقي الحجز ده كاش عند الحضور');
      if (plan.stage !== 'balance' && b.paymentMethod !== 'card_gateway')
        bad('طريقة دفع الحجز مش بطاقة');
      if (!(plan.dueEgp > 0.005)) bad('الحجز ده مش مستني دفع');
      return {
        amountMinor: this.minor(plan.dueEgp),
        meta: {
          vendorId: b.vendorId ?? '',
          stage: plan.stage,
        },
      };
    }
    if (dto.purpose === 'subscription' || dto.purpose === 'commission') {
      const r = await this.repo(SubscriptionPaymentReceipt).findOne({
        where: { id: dto.referenceId },
      });
      if (!r || r.kind !== dto.purpose) throw new NotFoundException();
      const v = await this.repo(Vendor).findOne({ where: { id: r.vendorId } });
      if (!v || v.ownerId !== user.id) throw new NotFoundException();
      if (!v.enabledPaymentMethods?.includes('card_gateway'))
        bad('النشاط ده مش بيوفّر الدفع بالبطاقة');
      if (r.status !== 'pending' || r.method !== 'card_gateway')
        bad('المستحق ده مش مستني دفع بالبطاقة');
      return {
        amountMinor: this.minor(r.amount),
        meta: { vendorId: r.vendorId },
      };
    }
    if (dto.purpose === 'advertisement') {
      const a = await this.repo(AdCampaign).findOne({
        where: { id: dto.referenceId },
      });
      if (!a) throw new NotFoundException();
      const v = await this.repo(Vendor).findOne({ where: { id: a.vendorId } });
      if (a.createdById !== user.id && (!v || v.ownerId !== user.id))
        throw new NotFoundException();
      // adv5 classifieds P1-2: only a PENDING, unpaid, in-period ad
      // may open a card session. A rejected/banned/stopped/expired
      // ad used to take card money and book a ledger row for an ad
      // that can never serve, with no automatic refund.
      if (!this.adCardPayable(a)) bad('الإعلان ده مش مستني دفع');
      if (v && !v.enabledPaymentMethods?.includes('card_gateway'))
        bad('النشاط ده مش بيوفّر الدفع بالبطاقة');
      if (a.paymentStatus !== 'unpaid' || !(Number(a.price) > 0))
        bad('الإعلان ده مش مستني دفع');
      return {
        amountMinor: this.minor(a.price),
        meta: { vendorId: a.vendorId },
      };
    }
    if (
      dto.purpose === 'company_subscription' ||
      dto.purpose === 'company_commission'
    ) {
      if (!this.people)
        throw new ServiceUnavailableException(
          'مسار فوترة الشركة غير متاح دلوقتي',
        );
      const kind =
        dto.purpose === 'company_subscription' ? 'subscription' : 'commission';
      const due = await this.people.cardGatewayCompanyCheckout(
        dto.referenceId,
        user.id,
        kind,
        dto.amountMinor,
      );
      // P1-6: stage names the actual obligation (month /
      // cumulative commission counters), so next month's due is
      // a NEW stage instead of colliding with the first settled
      // session forever. P2-15: linked vendor exclusion applies.
      if (!due.cardAllowed) bad('نشاط الشركة مش بيوفّر الدفع بالبطاقة');
      return {
        amountMinor: due.amountMinor,
        meta: { companyId: dto.referenceId, kind, stage: due.stage },
      };
    }
    return bad('نوع معاملة غير معروف');
  }

  /** تسوية داخلية بعد تأكيد webhook فقط — مرة واحدة لكل جلسة.
   *  Money-adversarial-2 P1: two sessions for the same transaction
   *  settling concurrently both passed the sibling read-then-write
   *  check and credited twice — the whole settle (sibling check +
   *  claim + effect) now runs under one per-transaction lock. */
  private async settlePaid(session: CardGatewayCheckoutSession): Promise<void> {
    return this.withMoneyLock(
      `card-settle:${session.purpose}:${session.referenceId}`,
      () => this.settlePaidLocked(session),
    );
  }

  private async settlePaidLocked(
    staleSession: CardGatewayCheckoutSession,
  ): Promise<void> {
    // Money-adversarial-3 P1-1: re-read inside the lock — the
    // caller's copy was loaded before it and may already be
    // settled/refunded by the racer that held the lock first.
    const session =
      (await this.sessionsRepo().findOne({ where: { id: staleSession.id } })) ??
      staleSession;
    if (session.settlementStatus === 'settled') return;
    // Collection-accrual lock (2026-12-24, fail-closed): an
    // order/booking card settle is a COLLECTION write — it flips
    // the parent to paid/partially_paid (+confirmed) and raises
    // derived commission owed at commit, exactly like the commerce
    // receipt/cash doors. It must therefore commit under
    // commission-pay:<vendor>, the key auto-unfreeze holds across
    // its eligibility recheck + claim; taking only
    // card-settle:<purpose>:<ref> let a card collection committing
    // inside the unfreeze transaction unfreeze a debtor. Taken
    // here, before the sibling check / settling claim / effect, on
    // the ambient money transaction (withMoneyLock opened it; the
    // webhook paid door holds card-settle the same way), so the
    // accrual and the lock commit together. Order: card-settle ->
    // commission-pay -> parent rows; nobody takes commission-pay
    // then card-settle — no cycle (money-locks.ts).
    // FAIL-CLOSED: a parent lookup ERROR propagates (no
    // catch-to-null), and a missing vendorId makes
    // lockCommissionPay throw — the settle does NOT complete
    // unlocked; the session stays pending for a retry/reconcile
    // instead of booking an unguarded accrual. Other purposes
    // raise no vendor commission owed here: commission settle
    // LOWERS it and already runs under commission-pay in
    // PeopleService.settleCardGatewayReceipt; subscription/
    // company/advertisement dues are not commissionOwed. Card
    // gateway stays OFF until owner activation.
    if (session.purpose === 'order' || session.purpose === 'booking') {
      let vendorId = String(session.metadata?.vendorId ?? '').trim();
      if (!vendorId) {
        const parent = await this.repo(
          session.purpose === 'order' ? Order : Booking,
        ).findOne({ where: { id: session.referenceId } });
        vendorId = String(
          (parent as { vendorId?: string | null } | null)?.vendorId ?? '',
        );
      }
      await lockCommissionPay(currentMoneyEm(), vendorId);
    }
    // Money-adversarial 2026-12-21: multiple checkout sessions for
    // the SAME transaction/stage must settle ONCE. A sibling session
    // already settled (customer opened two hosted pages and paid
    // both) makes this one an exception for owner reconciliation —
    // its money is a duplicate charge to refund at the gateway,
    // never a second internal credit.
    const stage = String(session.metadata?.stage ?? '');
    const siblings = await this.sessionsRepo().find({
      where: { purpose: session.purpose, referenceId: session.referenceId },
    });
    const settledSibling = siblings.find(
      (x) =>
        x.purpose === session.purpose &&
        x.referenceId === session.referenceId &&
        x.id !== session.id &&
        x.settlementStatus === 'settled' &&
        // A fully-refunded settled sibling no longer blocks a
        // fresh payment for the same obligation (ad re-pay).
        (x.refundedMinor || 0) < x.amountMinor &&
        String(x.metadata?.stage ?? '') === stage,
    );
    if (settledSibling) {
      session.settlementStatus = 'exception';
      await this.sessionsRepo().save(session);
      // Money-adversarial-3 P1-7: a duplicate charge is money to
      // return at the gateway — audit it loudly; reconciliation
      // lists it under paidNotSettled until the owner refunds it
      // via createRefund (session status is 'paid').
      await this.log(session.userId, 'card_gateway.duplicate_charge', {
        sessionId: session.id,
        settledSiblingId: settledSibling.id,
        amountMinor: session.amountMinor,
        purpose: session.purpose,
        referenceId: session.referenceId,
      }).catch(() => undefined);
      return;
    }
    // Atomic claim pending -> settling: a concurrent duplicate
    // webhook for THIS session loses here instead of settling twice
    // (the event dedupe row is also claimed before effects now).
    const claimRepo =
      this.sessionsRepo() as Repository<CardGatewayCheckoutSession> & {
        update?: (
          criteria: Record<string, unknown>,
          partial: Record<string, unknown>,
        ) => Promise<{ affected?: number }>;
      };
    if (claimRepo.update) {
      const claim = await claimRepo.update(
        { id: session.id, settlementStatus: 'pending' },
        { settlementStatus: 'settling' },
      );
      if ((claim.affected ?? 0) !== 1) {
        // A 'settling' claim abandoned by a crashed process must
        // not strand the money forever: reclaim it once stale.
        const fresh = await this.sessionsRepo().findOne({
          where: { id: session.id },
        });
        const staleAt = fresh?.updatedAt
          ? new Date(fresh.updatedAt).getTime()
          : 0;
        if (
          fresh?.settlementStatus !== 'settling' ||
          Date.now() - staleAt < 5 * 60 * 1000
        )
          return;
        const reclaim = await claimRepo.update(
          { id: session.id, settlementStatus: 'settling' },
          { settlementStatus: 'settling' },
        );
        if ((reclaim.affected ?? 0) !== 1) return;
      }
      session.settlementStatus = 'settling';
    }
    const amount = this.egp(session.amountMinor);
    const now = new Date();
    // Money-adversarial-4 P1-4: durable settle-applied marker,
    // written in the SAME transaction as the effect and the
    // session's settled save. A crash-retry (stale 'settling'
    // reclaim, or a legacy half-applied row) that finds the
    // marker skips the effect — booking paidAmount and the
    // AdPayment row used to credit twice on reclaim.
    const settleMarker = `card-session:${session.id}:settle`;
    const alreadyApplied = await auditMarkerExists(
      this.repo(AuditLog) as never,
      'card_gateway.settle_applied',
      settleMarker,
    ).catch(() => false);
    const effect = async (): Promise<void> => {
      if (alreadyApplied) return;
      if (session.purpose === 'order') {
        const repo = this.repo(Order);
        const o = await repo.findOne({ where: { id: session.referenceId } });
        if (!o) throw new Error('order-missing');
        // Money-adversarial-2 P1: card money landing on a
        // cancelled/refunded order must NOT resurrect it to
        // confirmed/paid — it stays an exception for owner
        // reconciliation and the card-refund path returns it to
        // the customer (session status is 'paid', so createRefund
        // accepts it; reconciliation lists paidNotSettled).
        if (o.status === 'cancelled' || o.paymentStatus === 'refunded')
          throw new Error('order-cancelled-card-exception');
        // P1-4: paid by another method while the hosted page
        // was open — this card money is a duplicate charge for
        // owner refund (exception), never a second settlement
        // overwriting the first receipt.
        if (session.metadata.stage === 'balance') {
          if (o.paymentStatus === 'paid' || o.balancePaidAt)
            throw new Error('order-already-paid-card-exception');
        } else if (
          o.paymentStatus === 'paid' ||
          o.paymentStatus === 'partially_paid' ||
          (o.receiptStatus === 'confirmed' &&
            o.receiptMethod &&
            o.receiptMethod !== 'card_gateway')
        ) {
          throw new Error('order-already-paid-card-exception');
        }
        // Money-adv7 P1-2: re-verify against the CURRENT due. A
        // reprice down after the hosted page opened made this
        // amount an over-collection with no exception/refund; a
        // reprice up marked the order paid on too little.
        const currentDue = cardOrderCurrentDue({
          stage: String(session.metadata.stage ?? ''),
          total: o.total,
          amountDueNow: o.amountDueNow,
          balanceDue: o.balanceDue,
          walletCreditApplied: o.walletCreditApplied,
        });
        if (amount > currentDue + 0.005)
          throw new Error('order-overpaid-card-exception');
        const shortfall =
          Math.round(Math.max(0, currentDue - amount) * 100) / 100;
        if (session.metadata.stage === 'balance') {
          if (shortfall > 0.005) {
            // Price rose after the balance page opened: collect
            // what arrived, keep the rest as an online balance.
            o.balanceDue = shortfall;
            o.balanceMethod = 'online';
            o.paymentStatus = 'partially_paid';
          } else {
            o.balanceDue = 0;
            o.balancePaidMethod = 'online';
            o.balancePaidAt = now;
            o.paymentStatus = 'paid';
          }
        } else {
          if (shortfall > 0.005) {
            o.balanceDue =
              Math.round((Number(o.balanceDue || 0) + shortfall) * 100) / 100;
            if (!o.balanceMethod) o.balanceMethod = 'online';
          }
          o.paymentStatus =
            Number(o.balanceDue) > 0 ? 'partially_paid' : 'paid';
          if (o.status === 'awaiting_payment_confirmation')
            o.status = 'confirmed';
        }
        o.receiptAmount = cardSettleReceiptAmount({
          previousReceiptAmount: o.receiptAmount,
          previousReceiptStatus: o.receiptStatus,
          amount,
          capTotal: o.total,
        });
        o.receiptMethod = 'card_gateway';
        o.receiptStatus = 'confirmed';
        o.receiptConfirmedAt = now;
        // Money-adversarial-3 P2-4: balance settle must not move
        // the deposit's paidAt day in paidByDay reports.
        if (!o.paidAt) o.paidAt = now;
        await repo.save(o);
      } else if (session.purpose === 'booking') {
        const repo = this.repo(Booking);
        const b = await repo.findOne({ where: { id: session.referenceId } });
        if (!b) throw new Error('booking-missing');
        if (
          b.status === 'cancelled' ||
          b.status === 'no_show' ||
          b.paymentStatus === 'refunded'
        )
          throw new Error('booking-cancelled-card-exception');
        // P1-4: remaining due re-checked at settle time — a
        // booking already paid (cash/wallet) or with less
        // remaining than this card amount is a duplicate charge
        // exception, not a capped silent credit.
        const remainingDue =
          Math.round(
            (Number(b.totalPrice || 0) - Number(b.paidAmount || 0)) * 100,
          ) / 100;
        if (
          b.paymentStatus === 'paid' ||
          remainingDue + 0.005 < amount ||
          (session.metadata.stage === 'balance' && b.balancePaidAt) ||
          cardDepositSettleExcess({
            stage: String(session.metadata.stage ?? ''),
            amount,
            depositPaid: b.depositPaid,
            vendorDepositAmount: b.vendorDepositAmount,
          }) ||
          (session.metadata.stage !== 'balance' &&
            b.receiptStatus === 'confirmed' &&
            b.receiptMethod &&
            b.receiptMethod !== 'card_gateway')
        )
          throw new Error('booking-already-paid-card-exception');
        // Cap at the booking total: a legacy reclaim whose first
        // credit already landed must not push paidAmount past
        // what was ever due (refund/commission caps read it).
        const capTotal = Math.max(
          Number(b.totalPrice || 0),
          Number(b.paidAmount || 0),
        );
        b.paidAmount = Math.min(
          capTotal,
          Math.round((Number(b.paidAmount || 0) + amount) * 100) / 100,
        );
        b.paidOnlineAmount = Math.min(
          capTotal,
          Math.round((Number(b.paidOnlineAmount || 0) + amount) * 100) / 100,
        );
        if (session.metadata.stage === 'deposit')
          // Cumulative, capped at the vendor deposit — replacing
          // it erased the wallet-covered part of the deposit.
          b.depositPaid = Math.min(
            Number(b.vendorDepositAmount || 0) ||
              Number(b.depositPaid || 0) + amount,
            Math.round((Number(b.depositPaid || 0) + amount) * 100) / 100,
          );
        const bookingShortfall =
          Math.round(
            Math.max(0, Number(b.totalPrice || 0) - b.paidAmount) * 100,
          ) / 100;
        if (session.metadata.stage === 'balance') {
          if (bookingShortfall <= 0.005) {
            b.balancePaidMethod = 'online';
            b.balancePaidAt = now;
          } else if (!b.balanceMethod) {
            // Money-adv7 P2-7: price rose after the page opened —
            // the remainder stays collectible online (balance
            // checkout/receipt read balanceMethod), never a
            // silently-paid booking with an orphan remainder.
            b.balanceMethod = 'online';
          }
        } else if (
          bookingShortfall > 0.005 &&
          session.metadata.stage === 'full' &&
          !b.balanceMethod
        ) {
          b.balanceMethod = 'online';
        }
        b.paymentStatus =
          b.paidAmount + 0.005 >= Number(b.totalPrice)
            ? 'paid'
            : 'partially_paid';
        if (b.status === 'awaiting_payment_confirmation')
          b.status = 'confirmed';
        // Money-adv8 P1-2: a deposit settle below the deposit
        // remainder leaves depositPaid incomplete on purpose —
        // cardBookingCheckoutPlan reopens a deposit session for
        // exactly the remainder; balanceMethod (the post-deposit
        // balance terms) is NOT rewritten here.
        b.receiptAmount = cardSettleReceiptAmount({
          previousReceiptAmount: b.receiptAmount,
          previousReceiptStatus: b.receiptStatus,
          amount,
          capTotal: b.totalPrice,
        });
        b.receiptMethod = 'card_gateway';
        b.receiptStatus = 'confirmed';
        b.receiptConfirmedAt = now;
        if (!b.paidAt) b.paidAt = now;
        await repo.save(b);
      } else if (
        session.purpose === 'subscription' ||
        session.purpose === 'commission'
      ) {
        // P1-4: a receipt no longer pending card payment (paid
        // cash / confirmed manually while the page was open) is
        // a duplicate charge — exception for owner refund.
        const receiptRow = await this.repo(SubscriptionPaymentReceipt).findOne({
          where: { id: session.referenceId },
        });
        if (
          receiptRow &&
          (receiptRow.status !== 'pending' ||
            receiptRow.method !== 'card_gateway')
        )
          throw new Error('receipt-already-paid-card-exception');
        // التسوية عبر finalize الأصلية في PeopleService (نافذة متدحرجة،
        // شروط معلّقة، فك إيقاف/تجميد، كشوف عمولة، إشعارات) — لا نسخة موازية.
        if (this.people)
          await this.people.settleCardGatewayReceipt(session.referenceId);
        else {
          const rRepo = this.repo(SubscriptionPaymentReceipt);
          const r = await rRepo.findOne({ where: { id: session.referenceId } });
          if (!r) throw new Error('receipt-missing');
          if (r.status === 'pending') {
            r.status = 'confirmed';
            r.confirmedAt = now;
            await rRepo.save(r);
            await this.repo(SubscriptionPayment).save(
              this.repo(SubscriptionPayment).create({
                vendorId: r.vendorId,
                subscriptionId: r.subscriptionId ?? null,
                kind: r.kind,
                amount,
                method: 'card_gateway',
                paidAt: now,
                source: 'live',
              }),
            );
          }
        }
      } else if (
        session.purpose === 'company_subscription' ||
        session.purpose === 'company_commission'
      ) {
        if (!this.people) throw new Error('people-missing');
        // P1-4: re-validate against CURRENT company due — cash
        // recorded while the page was open shrinks it; over-due
        // card money becomes an exception, not a second credit.
        // (recordDeliveryCompanyPayment also caps, defence in depth.)
        await this.people.cardGatewayCompanyCheckout(
          session.referenceId,
          session.userId,
          session.purpose === 'company_subscription'
            ? 'subscription'
            : 'commission',
          session.amountMinor,
        );
        await this.people.settleCardGatewayCompanyPayment(
          session.referenceId,
          session.purpose === 'company_subscription'
            ? 'subscription'
            : 'commission',
          amount,
          session.userId,
          'card-session:' + session.id,
        );
      } else if (session.purpose === 'advertisement') {
        const repo = this.repo(AdCampaign);
        const a = await repo.findOne({ where: { id: session.referenceId } });
        if (!a) throw new Error('ad-missing');
        // adv5 P1-2: re-check at settlement. The ad may have been
        // rejected/banned/expired, or paid manually by receipt and
        // approved, while the hosted page was open. Settling then
        // double-charged and stomped paidAmount. Throwing lands
        // the session in 'exception' — paidNotSettled, refundable
        // via createRefund — instead of booking revenue.
        if (!this.adCardPayable(a))
          throw new Error('ad-not-payable-card-exception');
        if (Math.abs(amount - Number(a.price)) > 0.005)
          throw new Error('ad-amount-mismatch-card-exception');
        // P1-4: already verified/paid by another method.
        if (
          a.paymentStatus === 'verified' ||
          a.paymentStatus === 'paid' ||
          Number(a.paidAmount || 0) > 0
        )
          throw new Error('ad-already-paid-card-exception');
        a.paymentStatus = 'verified';
        a.paidAmount = amount;
        a.paidAt = now;
        a.paymentMethod = 'card_gateway';
        await repo.save(a);
        // Classifieds-extra P1-4: دفتر الإعلان مرة واحدة فقط
        // (تسوية مكررة لا تصطدم بالقيد الفريد ولا تضاعف الإيراد)؛
        // الاعتماد يقبل verified بديلًا عن الإيصال، والاسترداد
        // يعكس الدفتر بنفس القيمة تحت.
        const pRepo = this.repo(AdPayment);
        // One ledger row per card-paid ad (classifieds-extra),
        // which also covers the money-adv4 legacy reclaim heal:
        // an AdPayment row for this ad already present while the
        // session was still 'settling' is the first attempt's
        // row — never insert a second.
        const priorAdPayments = await pRepo
          .find({ where: { adId: a.id } })
          .catch(() => []);
        if (priorAdPayments.length === 0) {
          await pRepo.save(
            pRepo.create({
              adId: a.id,
              vendorId: a.vendorId,
              amount,
              paidAt: now,
              source: 'live',
            }),
          );
        }
      }
      if (!alreadyApplied)
        await this.log(session.userId, 'card_gateway.settle_applied', {
          marker: settleMarker,
          sessionId: session.id,
          amountMinor: session.amountMinor,
          purpose: session.purpose,
          referenceId: session.referenceId,
        });
    };
    const afterSnapshot = snapshotAfterMoneyCommit();
    try {
      // Savepoint around the effect: a failing effect rolls back
      // to here so the exception mark below can still commit in
      // the outer transaction (a plain catch inside an aborted
      // Postgres tx would fail every later statement).
      const em = currentMoneyEm();
      if (em && typeof em.transaction === 'function')
        await em.transaction(async () => effect());
      else await effect();
      session.settlementStatus = 'settled';
      session.settledAt = now;
    } catch (e) {
      rollbackAfterMoneyCommit(afterSnapshot);
      session.settlementStatus = 'exception';
      // P1-4: duplicate-charge exceptions are audited loudly so
      // reconciliation/owner refund is not left to chance.
      const reason = (e as Error)?.message ?? '';
      if (reason.includes('already-paid') || reason.includes('cancelled'))
        await this.log(session.userId, 'card_gateway.duplicate_charge', {
          sessionId: session.id,
          amountMinor: session.amountMinor,
          purpose: session.purpose,
          referenceId: session.referenceId,
          reason,
        }).catch(() => undefined);
    }
    await this.sessionsRepo().save(session);
  }

  /** Money-adversarial-3 P1-4: durable applied-marker for a
   *  refund/dispute event, for EVERY purpose (order/booking use
   *  the RefundRequest originalReference; the rest use an audit
   *  row PeopleService writes atomically with its ledger entry).
   *  A crash-retry that finds the marker must not re-apply. */
  private async refundEventApplied(
    session: CardGatewayCheckoutSession,
    eventKey: string,
  ): Promise<boolean> {
    const marker = `card-session:${session.id}:event:${eventKey}`;
    if (session.purpose === 'order' || session.purpose === 'booking') {
      const row = await this.repo(RefundRequest)
        .findOne({ where: { originalReference: marker } })
        .catch(() => null);
      if (row) return true;
    }
    return auditMarkerExists(
      this.repo(AuditLog) as never,
      'card_gateway.refund_applied',
      marker,
    ).catch(() => false);
  }

  /** Money-adversarial-4 P1-1: minor units whose refund effect
   *  is DURABLY applied for this session (settled_customer rows
   *  for order/booking, refund_applied markers otherwise). The
   *  gap refundedMinor - appliedMinor is money a pre-adv4 crash
   *  counted on the session but never applied — a retry applies
   *  exactly that gap instead of capping at 0 (full refund) or
   *  double-counting refundedMinor (partial). */
  private async appliedRefundMinor(
    session: CardGatewayCheckoutSession,
  ): Promise<number> {
    if (session.purpose === 'order' || session.purpose === 'booking') {
      const rows = await this.repo(RefundRequest)
        .find({
          where:
            session.purpose === 'order'
              ? { orderId: session.referenceId }
              : { bookingId: session.referenceId },
        })
        .catch(() => [] as RefundRequest[]);
      return rows
        .filter((r) =>
          String(r.originalReference ?? '').startsWith(
            `card-session:${session.id}:event:`,
          ),
        )
        .reduce((sum, r) => sum + Math.round(Number(r.amount ?? 0) * 100), 0);
    }
    const markers: AuditLike[] = await auditRowsByDetail(
      this.repo(AuditLog) as never,
      'card_gateway.refund_applied',
      'sessionId',
      session.id,
    ).catch(() => []);
    // Legacy markers (people paths) carry amount in EGP and no
    // sessionId detail; those sessions heal via the marker check
    // on the exact event instead of this sum.
    return markers.reduce((sum: number, a: AuditLike) => {
      const d = a.details ?? {};
      const minor =
        d.amountMinor != null
          ? Number(d.amountMinor)
          : Math.round(Number(d.amount ?? 0) * 100);
      return sum + (Number.isFinite(minor) ? minor : 0);
    }, 0);
  }

  /** Split a refund/dispute-lost event amount into the part a
   *  crashed earlier attempt already counted in refundedMinor
   *  (apply only, do not re-count) and the fresh part (count +
   *  apply). Total applied for the event never exceeds amt and
   *  cumulative refunded never exceeds the session amount. */
  private async refundEventSplit(
    session: CardGatewayCheckoutSession,
    amt: number,
    eventKey: string,
  ): Promise<{ applyMinor: number; countMinor: number }> {
    if (await this.refundEventApplied(session, eventKey))
      return { applyMinor: 0, countMinor: 0 };
    const applied = await this.appliedRefundMinor(session);
    const countedUnapplied = Math.max(
      0,
      (session.refundedMinor || 0) - applied,
    );
    const heal = Math.min(amt, countedUnapplied);
    const fresh = Math.max(
      0,
      Math.min(amt - heal, session.amountMinor - (session.refundedMinor || 0)),
    );
    return { applyMinor: heal + fresh, countMinor: fresh };
  }

  /** Money-adversarial-4 P2-9: a card refund that FAILS after a
   *  cancel auto-approve had reduced the wallet credit by its
   *  reserve leaves the customer short. Compensate automatically
   *  in this same transaction: entitlement (the cancel audit's
   *  entitlementAmount) minus refund rows already approved/
   *  settled minus other in-flight card reserves, capped at the
   *  failed amount, credited to the refunds wallet as an
   *  approved RefundRequest (idempotent per failed row). No
   *  entitlement audit (owner-initiated refund, no cancel) = no
   *  compensation: releasing the reserve is the whole effect. */
  private async compensateFailedCardRefund(
    session: CardGatewayCheckoutSession,
    failed: CardGatewayRefund,
  ): Promise<void> {
    if (session.purpose !== 'order' && session.purpose !== 'booking') return;
    const reference = `card-refund-failed:${failed.id}`;
    const refundsRepo = this.repo(RefundRequest);
    const existing = await refundsRepo
      .findOne({ where: { originalReference: reference } })
      .catch(() => null);
    if (existing) return;
    const parentId = session.referenceId;
    const audits: AuditLike[] = await auditRowsByDetail(
      this.repo(AuditLog) as never,
      'refund.request_created',
      session.purpose === 'order' ? 'orderId' : 'bookingId',
      parentId,
    ).catch(() => []);
    const entitlement = Math.max(
      0,
      ...audits.map((a) => Number((a.details ?? {}).entitlementAmount ?? 0)),
    );
    if (!(entitlement > 0)) return;
    const rows = await refundsRepo.find({
      where:
        session.purpose === 'order'
          ? { orderId: parentId }
          : { bookingId: parentId },
    });
    const already = rows
      .filter((r) =>
        [
          'approved',
          'cash_pending_admin',
          'settled_cash',
          'settled_wallet',
          'settled_customer',
          'disputed',
        ].includes(r.status),
      )
      .reduce((sum, r) => sum + Number(r.amount ?? 0), 0);
    const sessions = await this.sessionsRepo().find({
      where: { purpose: session.purpose, referenceId: parentId },
    });
    let otherInFlightMinor = 0;
    for (const cs of sessions) {
      const inFlight = await this.repo(CardGatewayRefund).find({
        where: { checkoutSessionId: cs.id },
      });
      otherInFlightMinor += inFlight
        .filter(
          (r) =>
            r.id !== failed.id &&
            (r.status === 'requested' || r.status === 'pending'),
        )
        .reduce((sum, r) => sum + Number(r.amountMinor ?? 0), 0);
    }
    const shortfall =
      Math.round(
        Math.min(
          entitlement - already - otherInFlightMinor / 100,
          failed.amountMinor / 100,
        ) * 100,
      ) / 100;
    if (!(shortfall > 0)) return;
    const parent = await this.repo(
      session.purpose === 'order' ? Order : Booking,
    ).findOne({ where: { id: parentId } });
    const vendorId =
      (parent as { vendorId?: string | null } | null)?.vendorId ??
      String(session.metadata?.vendorId ?? '').trim();
    if (!vendorId) return;
    const vendor = await this.repo(VendorEntity)
      .findOne({ where: { id: vendorId } })
      .catch(() => null);
    const request = await refundsRepo.save(
      refundsRepo.create({
        requestNumber: `RF-CARDFAIL-${failed.id.slice(0, 8)}`,
        userId: session.userId,
        vendorId,
        vendorName: vendor?.nameAr ?? null,
        kind: session.purpose,
        orderId: session.purpose === 'order' ? parentId : null,
        bookingId: session.purpose === 'booking' ? parentId : null,
        amount: shortfall,
        deliveryFeeIncluded: false,
        originalMethod: 'card_gateway',
        originalReference: reference,
        rule: 'admin_direct',
        ruleLabelAr: 'تعويض تلقائي — فشل استرداد البطاقة بعد الإلغاء',
        reason: 'card_gateway_refund_failed_compensation',
        status: 'approved',
        cashHold: false,
        reviewedAt: new Date(),
      } as RefundRequest),
    );
    // Wallet credit under the shared wallet lock, idempotent per
    // request (same shape as commerce creditWalletForApproved).
    const em = currentMoneyEm();
    if (em && typeof em.query === 'function')
      await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        walletLockKey(session.userId, vendorId),
      ]);
    const ledger = this.repo(WalletLedgerEntry);
    const alreadyCredited = await ledger
      .findOne({
        where: { refundRequestId: request.id, kind: 'refund_credit' },
      })
      .catch(() => null);
    if (!alreadyCredited) {
      const entries = await ledger
        .find({ where: { userId: session.userId, vendorId } })
        .catch(() => [] as WalletLedgerEntry[]);
      const balance =
        Math.round(
          entries.reduce((sum, e) => sum + Number(e.amount ?? 0), 0) * 100,
        ) / 100;
      await ledger.save(
        ledger.create({
          userId: session.userId,
          vendorId,
          refundRequestId: request.id,
          vendorName: vendor?.nameAr ?? null,
          requestNumber: request.requestNumber,
          kind: 'refund_credit',
          amount: shortfall,
          balanceAfter: Math.max(
            0,
            Math.round((balance + shortfall) * 100) / 100,
          ),
          note: `تعويض تلقائي عن فشل استرداد بطاقة ${request.requestNumber}`,
        } as WalletLedgerEntry),
      );
    }
    await this.log(session.userId, 'card_gateway.refund_failed_compensated', {
      sessionId: session.id,
      refundRequestId: request.id,
      amount: shortfall,
      entitlement,
    });
  }

  private async applyRefundToTransaction(
    session: CardGatewayCheckoutSession,
    amountMinor: number,
    eventKey?: string,
  ) {
    const amount = this.egp(amountMinor);
    const now = new Date();
    const full = session.refundedMinor >= session.amountMinor;
    const marker = eventKey
      ? `card-session:${session.id}:event:${eventKey}`
      : null;
    if (eventKey && (await this.refundEventApplied(session, eventKey))) return;
    if (session.purpose === 'order' || session.purpose === 'booking') {
      // Money-adversarial 2026-12-21: a card refund enters the ONE
      // refund ledger as a settled RefundRequest (no wallet credit
      // — the gateway already returned the money to the card), so
      // the wallet-refund cap, commission (net of approved refunds)
      // and settlements all see it. Without this row the customer
      // could ALSO take a full wallet refund for the same money,
      // and a partial card refund never reached commission.
      const repo = this.repo(
        session.purpose === 'order' ? Order : Booking,
      ) as Repository<Order & Booking>;
      const parent = await repo.findOne({
        where: { id: session.referenceId },
      });
      const vendorId =
        (parent as { vendorId?: string | null } | null)?.vendorId ??
        String(session.metadata?.vendorId ?? '').trim();
      if (parent && vendorId) {
        const refundsRepo = this.repo(RefundRequest);
        const reference = eventKey
          ? `card-session:${session.id}:event:${eventKey}`
          : `card-session:${session.id}:${session.refundedMinor}`;
        const existing = await refundsRepo.findOne({
          where: { originalReference: reference },
        });
        if (!existing) {
          await refundsRepo.save(
            refundsRepo.create({
              requestNumber: `RF-CARD-${session.id.slice(0, 8)}-${session.refundedMinor}`,
              userId: session.userId,
              vendorId,
              kind: session.purpose,
              orderId: session.purpose === 'order' ? session.referenceId : null,
              bookingId:
                session.purpose === 'booking' ? session.referenceId : null,
              amount,
              deliveryFeeIncluded: false,
              originalMethod: 'card_gateway',
              originalReference: reference,
              rule: 'admin_direct',
              ruleLabelAr: 'استرداد بطاقة عبر بوابة الدفع',
              reason: 'card_gateway_refund',
              status: 'settled_customer',
              cashHold: false,
            } as RefundRequest),
          );
        }
      }
      if (session.purpose === 'order') {
        const o = parent as Order | null;
        if (o) {
          o.refundAmount =
            Math.round((Number(o.refundAmount || 0) + amount) * 100) / 100;
          o.refundedAt = now;
          if (full) o.paymentStatus = 'refunded';
          await this.repo(Order).save(o);
        }
      } else {
        const b = parent as Booking | null;
        if (b) {
          // paidAmount stays the collected amount; the refund row
          // above is the deduction (bookingMoney nets it once).
          // Reducing paidAmount too would subtract the refund twice.
          if (full) b.paymentStatus = 'refunded';
          await this.repo(Booking).save(b);
        }
      }
    } else if (session.purpose === 'advertisement') {
      const repo = this.repo(AdCampaign);
      const a = await repo.findOne({ where: { id: session.referenceId } });
      if (a) {
        // Money-adversarial-3 P1-4: partial ad refund reduces the
        // paid amount (it used to stay 'verified' at full price);
        // only a full refund un-verifies the ad.
        a.paidAmount = Math.max(
          0,
          Math.round((Number(a.paidAmount || 0) - amount) * 100) / 100,
        );
        if (full || a.paidAmount <= 0) {
          a.paymentStatus = 'unpaid';
          a.paidAmount = 0;
        }
        await repo.save(a);
        // Classifieds-extra P1-4: عكس دفتر الإعلان بنفس قيمة
        // الاسترداد — كان revenuePaidTotal يبقى مضخَّمًا بالمسترد.
        const pRepo = this.repo(AdPayment);
        const ledger = await pRepo.findOne({ where: { adId: a.id } });
        if (ledger) {
          const remaining =
            Math.round((Number(ledger.amount) - amount) * 100) / 100;
          if (remaining <= 0) await pRepo.remove(ledger);
          else {
            ledger.amount = remaining;
            await pRepo.save(ledger);
          }
        }
      }
      if (marker)
        await this.log(session.userId, 'card_gateway.refund_applied', {
          marker,
          sessionId: session.id,
          amountMinor,
        });
    } else if (
      session.purpose === 'subscription' ||
      session.purpose === 'commission'
    ) {
      if (this.people)
        await this.people.reverseCardGatewayReceiptRefund(
          session.referenceId,
          amount,
          { marker, full, cumulativeMinor: session.refundedMinor },
        );
      else {
        const pRepo = this.repo(SubscriptionPayment);
        const r = await this.repo(SubscriptionPaymentReceipt).findOne({
          where: { id: session.referenceId },
        });
        if (r)
          await pRepo.save(
            pRepo.create({
              vendorId: r.vendorId,
              subscriptionId: r.subscriptionId ?? null,
              kind: r.kind,
              amount: -amount,
              method: 'card_gateway_refund',
              paidAt: now,
              source: 'live',
            }),
          );
        if (marker)
          await this.log(session.userId, 'card_gateway.refund_applied', {
            marker,
            sessionId: session.id,
            amountMinor,
          });
      }
    } else if (
      session.purpose === 'company_subscription' ||
      session.purpose === 'company_commission'
    ) {
      if (this.people)
        await this.people.reverseCardGatewayCompanyPayment(
          session.referenceId,
          session.purpose === 'company_subscription'
            ? 'subscription'
            : 'commission',
          amount,
          session.userId,
          { marker, full },
        );
    }
  }

  /** استرداد مالك فقط + step-up؛ لا يُنجز إلا بتأكيد webhook.
   *  Money-adversarial-2 P0: in-flight refunds (requested/pending)
   *  RESERVE against the cap — two different idempotency keys for
   *  the full amount used to both pass and the gateway executed
   *  both. The reserve row is inserted under a per-session lock
   *  before the gateway call, so a concurrent create always sees
   *  it. Money-adversarial-3: the reserve runs under the SHARED
   *  settlement -> refund-parent -> card-refund locks (approve /
   *  cancel / settlement re-read inside the same locks), and an
   *  ambiguous gateway failure keeps the row 'requested'
   *  (reserving) instead of 'failed' — it may have executed. */
  async createRefund(
    user: AuthedUser,
    sessionId: string,
    dto: CreateCardRefundDto,
  ) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const settings = await this.readSettings();
    const preSessionForAdapter = await this.sessionsRepo().findOne({
      where: { id: sessionId },
    });
    // P1-5: refund through the SESSION's gateway (current or
    // archived credentials), never whatever gateway is current
    // now. When that gateway's credentials are gone, fall to a
    // manual reserve instead of sending a foreign
    // providerSessionId to another provider/merchant.
    const adapter = preSessionForAdapter
      ? this.adapterForSession(settings, preSessionForAdapter)
      : this.adapter(settings);
    const sessionProvider =
      preSessionForAdapter?.provider ?? adapter?.provider ?? 'unknown';
    // Money-adversarial-4 P1-6: Kashier has no documented refund
    // API in this tree (activation must verify the real one).
    // Instead of refusing outright — which left manual dashboard
    // refunds unreserved while settlement/wallet could pay the
    // same money — a provider without createRefund gets a MANUAL
    // reserve: the requested row holds every cap from now, the
    // owner executes the refund in the provider dashboard, and
    // the signed webhook matches this in-flight row to settle it.
    const manualReserve = !adapter?.createRefund;
    const preSession = await this.sessionsRepo().findOne({
      where: { id: sessionId },
    });
    const lockKeys = preSession
      ? await this.sessionMoneyLockKeys(preSession)
      : [`card-refund:${sessionId}`];
    const reserved = await this.withMoneyLock(lockKeys, async () => {
      const session = await this.sessionsRepo().findOne({
        where: { id: sessionId },
      });
      // P1-8 heal: a settled/paidAt session downgraded to
      // failed by a racing webhook is still refundable money.
      if (
        session &&
        ['failed', 'expired', 'cancelled'].includes(session.status) &&
        (session.paidAt ||
          session.settlementStatus === 'settled' ||
          session.settlementStatus === 'exception')
      ) {
        session.status =
          (session.refundedMinor || 0) >= session.amountMinor
            ? 'refunded'
            : (session.refundedMinor || 0) > 0
              ? 'partially_refunded'
              : 'paid';
        if (!session.paidAt) session.paidAt = new Date();
        await this.sessionsRepo().save(session);
      }
      if (
        !session ||
        // P2-10: a disputed session may still refund its
        // UNDISPUTED part — disputedMinor is in `taken` below.
        !['paid', 'partially_refunded', 'disputed'].includes(session.status)
      ) {
        throw new BadRequestException('الجلسة دي مش مدفوعة عشان تسترد');
      }
      const refunds = this.repo(CardGatewayRefund);
      const existing = await refunds.findOne({
        where: {
          checkoutSessionId: sessionId,
          idempotencyKey: dto.idempotencyKey,
        },
      });
      if (existing) return { session, row: existing, replay: true };
      // Money already refunded through the wallet ledger for this
      // order/booking (excluding this session's own card-refund
      // rows) reserves against the card refund — one pot, one exit.
      let walletRefundedMinor = 0;
      if (session.purpose === 'order' || session.purpose === 'booking') {
        const rows = await this.repo(RefundRequest).find({
          where:
            session.purpose === 'order'
              ? { orderId: session.referenceId }
              : { bookingId: session.referenceId },
        });
        walletRefundedMinor = rows
          .filter(
            (r) =>
              [
                'approved',
                'cash_pending_admin',
                'settled_cash',
                'settled_wallet',
                'settled_customer',
                'disputed',
              ].includes(r.status) &&
              // P2-2: card-refund rows of a SIBLING session
              // (deposit refunded, balance session now) are that
              // session's money, already counted in its own
              // refundedMinor — counting them here shrank this
              // session's cap by the sibling's refund.
              !String(r.originalReference ?? '').startsWith('card-session:'),
          )
          .reduce((sum, r) => sum + Math.round(Number(r.amount ?? 0) * 100), 0);
      }
      const inFlight = reservedCardRefundMinor(
        await refunds.find({ where: { checkoutSessionId: sessionId } }),
      );
      const taken =
        (session.refundedMinor || 0) +
        (session.disputedMinor || 0) +
        walletRefundedMinor +
        inFlight;
      const amountMinor = dto.amountMinor ?? session.amountMinor - taken;
      if (amountMinor <= 0 || taken + amountMinor > session.amountMinor) {
        throw new BadRequestException('مبلغ الاسترداد أكبر من المدفوع المتبقي');
      }
      const row = await refunds.save(
        refunds.create({
          checkoutSessionId: sessionId,
          requestedBy: user.id,
          amountMinor,
          currency: session.currency,
          status: 'requested',
          provider: sessionProvider,
          providerRefundId: null,
          idempotencyKey: dto.idempotencyKey,
          reason: dto.reason?.slice(0, 255) ?? null,
          succeededAt: null,
        }),
      );
      return { session, row, replay: false };
    });
    // Money-adversarial-3 P1-2: replay of a 'requested' row (the
    // gateway answer was lost) RETRIES the gateway call with the
    // SAME idempotency key — the gateway dedupes by key, so this
    // resolves the ambiguity instead of forcing a new key that
    // could pay twice. Any other replay returns as-is.
    if (reserved.replay && reserved.row.status !== 'requested')
      return reserved.row;
    const { session } = reserved;
    let row = reserved.row;
    if (manualReserve) {
      await this.log(user.id, 'card_gateway.refund_manual_reserved', {
        sessionId,
        amountMinor: row.amountMinor,
        provider: sessionProvider,
      });
      return Object.assign(row, {
        manual: true,
        manualInstructionsAr:
          'اتحجز مبلغ الاسترداد في المنصة — نفّذ الاسترداد دلوقتي من لوحة تحكم مزود الدفع بنفس المبلغ، وهيتسوى تلقائيًا لما يوصل إشعار المزود. لحد ما يوصل، المبلغ محجوز ومش هيتصرف من أي مسار تاني',
      });
    }
    try {
      const out = await adapter.createRefund!({
        sessionId,
        providerSessionId: session.providerSessionId ?? '',
        amountMinor: row.amountMinor,
        currency: session.currency,
        idempotencyKey: dto.idempotencyKey,
        reason: dto.reason,
      });
      row.providerRefundId = out.providerRefundId;
      row.status = 'pending';
      row = await this.repo(CardGatewayRefund).save(row);
    } catch {
      // Ambiguous: the gateway may have executed and the answer
      // was lost. Keep 'requested' (it keeps reserving against
      // every cap) — marking 'failed' released the reserve and a
      // retry under a new key paid the same money twice (P1-2).
      // Retry with the SAME idempotency key to resolve it.
      throw new ServiceUnavailableException(
        'ماقدرناش نأكد طلب الاسترداد من البوابة — الطلب محجوز ومش هيتكرر، حاول تاني بنفس مفتاح منع التكرار',
      );
    }
    await this.log(user.id, 'card_gateway.refund_requested', {
      sessionId,
      amountMinor: row.amountMinor,
    });
    return row;
  }

  /** مطابقة للمالك: إجماليات + استثناءات تحتاج متابعة. */
  async reconciliation(user: AuthedUser) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const sessions = await this.sessionsRepo().find({
      order: { createdAt: 'DESC' },
      take: 1000,
    });
    const refunds = await this.repo(CardGatewayRefund).find({
      order: { createdAt: 'DESC' },
      take: 1000,
    });
    const disputes = await this.repo(CardGatewayDispute).find({
      order: { createdAt: 'DESC' },
      take: 1000,
    });
    const events = await this.eventsRepo().find({
      order: { createdAt: 'DESC' },
      take: 1000,
    });
    const sum = <T>(rows: T[], f: (r: T) => number) =>
      rows.reduce((a, r) => a + (f(r) || 0), 0);
    const staleBefore = Date.now() - 60 * 60 * 1000;
    // Money-adversarial-3 P2-7: the 1000-row window used to cut
    // silently — totals shrank and old exceptions (duplicate
    // charge / paidNotSettled) vanished with no signal. Report
    // true counts + a truncated flag, and fetch exceptions with
    // targeted queries so an old exception is never windowed out
    // by newer healthy rows.
    const countOf = async (
      repo: { count?: () => Promise<number> },
      fallback: number,
    ) => {
      try {
        return typeof repo.count === 'function' ? await repo.count() : fallback;
      } catch {
        return fallback;
      }
    };
    const [sessionCount, refundCount, disputeCount, eventCount] =
      await Promise.all([
        countOf(this.sessionsRepo(), sessions.length),
        countOf(this.repo(CardGatewayRefund), refunds.length),
        countOf(this.repo(CardGatewayDispute), disputes.length),
        countOf(this.eventsRepo(), events.length),
      ]);
    const targeted = async <T>(
      load: () => Promise<T[]>,
      fallback: T[],
    ): Promise<T[]> => {
      try {
        const rows = await load();
        return Array.isArray(rows) && rows.length ? rows : fallback;
      } catch {
        return fallback;
      }
    };
    const exceptionSessions = await targeted(
      () =>
        this.sessionsRepo().find({
          where: [
            { settlementStatus: 'exception' },
            { settlementStatus: 'pending', status: 'paid' },
            { settlementStatus: 'pending', status: 'partially_refunded' },
            { settlementStatus: 'pending', status: 'refunded' },
            { settlementStatus: 'pending', status: 'disputed' },
            { settlementStatus: 'settling' },
            // P1-8: settled money downgraded to failed/expired
            // by a racing webhook must surface, not vanish.
            { settlementStatus: 'settled', status: 'failed' },
            { settlementStatus: 'settled', status: 'expired' },
            { settlementStatus: 'settled', status: 'cancelled' },
            { settlementStatus: 'exception', status: 'failed' },
          ],
          order: { createdAt: 'ASC' },
          take: 1000,
        }),
      sessions,
    );
    const openDisputes = await targeted(
      () =>
        this.repo(CardGatewayDispute).find({
          where: { status: 'open' },
          order: { createdAt: 'ASC' },
          take: 1000,
        }),
      disputes.filter((d) => d.status === 'open'),
    );
    const inFlightRefunds = await targeted(
      () =>
        this.repo(CardGatewayRefund).find({
          where: [{ status: 'pending' }, { status: 'requested' }],
          order: { createdAt: 'ASC' },
          take: 1000,
        }),
      refunds.filter((r) => r.status === 'pending' || r.status === 'requested'),
    );
    // Money-adversarial-4 P2-10: the targeted exception lists
    // are themselves capped at 1000 oldest — count each category
    // truly so >1000 exceptions report truncated instead of the
    // newest exceptions vanishing silently.
    const countWhere = async (
      repo: { count?: (opts?: unknown) => Promise<number> },
      where: unknown,
      fallback: number,
    ) => {
      try {
        return typeof repo.count === 'function'
          ? await repo.count({ where })
          : fallback;
      } catch {
        return fallback;
      }
    };
    const [exceptionSessionCount, openDisputeCount, inFlightRefundCount] =
      await Promise.all([
        countWhere(
          this.sessionsRepo(),
          [
            { settlementStatus: 'exception' },
            { settlementStatus: 'pending', status: 'paid' },
            { settlementStatus: 'pending', status: 'partially_refunded' },
            { settlementStatus: 'pending', status: 'refunded' },
            { settlementStatus: 'pending', status: 'disputed' },
            { settlementStatus: 'settling' },
            // P1-8: settled money downgraded to failed/expired
            // by a racing webhook must surface, not vanish.
            { settlementStatus: 'settled', status: 'failed' },
            { settlementStatus: 'settled', status: 'expired' },
            { settlementStatus: 'settled', status: 'cancelled' },
            { settlementStatus: 'exception', status: 'failed' },
          ],
          exceptionSessions.length,
        ),
        countWhere(
          this.repo(CardGatewayDispute),
          { status: 'open' },
          openDisputes.length,
        ),
        countWhere(
          this.repo(CardGatewayRefund),
          [{ status: 'pending' }, { status: 'requested' }],
          inFlightRefunds.length,
        ),
      ]);
    const exceptionsTruncated =
      exceptionSessionCount > exceptionSessions.length ||
      openDisputeCount > openDisputes.length ||
      inFlightRefundCount > inFlightRefunds.length;
    const truncated =
      sessionCount > sessions.length ||
      refundCount > refunds.length ||
      disputeCount > disputes.length ||
      eventCount > events.length ||
      exceptionsTruncated;
    return {
      window: {
        limit: 1000,
        truncated,
        counts: {
          sessions: sessionCount,
          refunds: refundCount,
          disputes: disputeCount,
          events: eventCount,
        },
        totalsAreWindowOnly: truncated,
        exceptionsTruncated,
        exceptionCounts: {
          sessions: exceptionSessionCount,
          openDisputes: openDisputeCount,
          inFlightRefunds: inFlightRefundCount,
        },
      },
      totalsMinor: {
        paid: sum(
          sessions.filter((s) =>
            ['paid', 'partially_refunded', 'refunded', 'disputed'].includes(
              s.status,
            ),
          ),
          (s) => s.amountMinor,
        ),
        refunded: sum(sessions, (s) => s.refundedMinor),
        disputedOpen: sum(
          disputes.filter((d) => d.status === 'open'),
          (d) => d.amountMinor,
        ),
        pending: sum(
          sessions.filter((s) => s.status === 'pending'),
          (s) => s.amountMinor,
        ),
      },
      byPurpose: CARD_GATEWAY_PURPOSES.map((purpose) => ({
        purpose,
        sessions: sessions.filter((s) => s.purpose === purpose).length,
        paidMinor: sum(
          sessions.filter((s) => s.purpose === purpose && s.paidAt),
          (s) => s.amountMinor,
        ),
      })),
      exceptions: {
        paidNotSettled: exceptionSessions
          .filter(
            (s) =>
              (s.paidAt && s.settlementStatus !== 'settled') ||
              (s.settlementStatus === 'settled' &&
                ['failed', 'expired', 'cancelled'].includes(s.status)),
          )
          .map((s) => s.id),
        stalePending: sessions
          .filter(
            (s) =>
              s.status === 'pending' &&
              new Date(s.createdAt).getTime() < staleBefore,
          )
          .map((s) => s.id),
        refundPending: inFlightRefunds
          .filter(
            (r) =>
              r.status === 'pending' ||
              (r.status === 'requested' && !isStaleRequestedCardRefund(r)),
          )
          .map((r) => r.id),
        // Stale 'requested' rows still RESERVE (P1-2) — surfaced
        // here so the owner resolves them at the gateway with the
        // same idempotency key.
        refundRequestedStale: inFlightRefunds
          .filter((r) => isStaleRequestedCardRefund(r))
          .map((r) => r.id),
        disputesOpen: openDisputes
          .filter((d) => d.status === 'open')
          .map((d) => d.id),
        ignoredEvents: events
          .filter((e) => e.status === 'ignored')
          .map((e) => ({ id: e.id, reason: e.reason })),
      },
    };
  }

  /** استعلام حالة من البوابة لجلسة واحدة (مطابقة يدوية للمالك). */
  async reconcileOne(user: AuthedUser, sessionId: string) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const session = await this.sessionsRepo().findOne({
      where: { id: sessionId },
    });
    if (!session) throw new NotFoundException();
    // P1-5: query the session's own gateway, not the current one.
    const adapter = this.adapterForSession(await this.readSettings(), session);
    if (!adapter?.getPaymentStatus || !session.providerSessionId) {
      return {
        id: sessionId,
        localStatus: session.status,
        providerStatus: null,
        match: null,
      };
    }
    const remote = await adapter.getPaymentStatus(session.providerSessionId);
    const remotePaid =
      classifyCardEvent(remote.status) === 'paid' || remote.status === 'paid';
    return {
      id: sessionId,
      localStatus: session.status,
      providerStatus: remote.status,
      amountMatch:
        remote.amountMinor === undefined
          ? null
          : remote.amountMinor === session.amountMinor,
      match: remotePaid === !!session.paidAt,
    };
  }

  /** إنشاء جلسة دفع مستضافة — 404 وهي مقفولة، فلا تظهر أصلًا.
   *  Money-adversarial-2: serialized per transaction — two
   *  concurrent creates both passed the live-sibling check and
   *  minted two payable pages for the same stage. */
  async createCheckout(user: AuthedUser, dto: CreateCardCheckoutDto) {
    // Money-adversarial-4 P2-10: the gateway HTTP call used to
    // run INSIDE the money lock + DB transaction, holding a pool
    // connection for the whole HTTP timeout and serialising every
    // checkout for the transaction behind it. Now: prepare/reserve
    // under the lock, call the gateway outside it, finalise under
    // the lock. A crash between reserve and finalise leaves a
    // 'created' session the same idempotency key heals by
    // re-calling the gateway with that key (gateway dedupes).
    const lockKey = `card-settle:${dto.purpose}:${dto.referenceId}`;
    for (let attempt = 0; attempt < 4; attempt++) {
      const phase = await this.withMoneyLock(lockKey, () =>
        this.prepareCheckout(user, dto),
      );
      if (phase.kind === 'view') return phase.view;
      if (phase.kind === 'zombie-check') {
        const verdicts = await Promise.all(
          phase.zombies.map(async (z) => {
            let remoteStatus: string | null = null;
            // P1-5: ask the zombie session's OWN gateway.
            const zAdapter =
              this.adapterForSession(await this.readSettings(), z) ??
              phase.adapter;
            if (zAdapter.getPaymentStatus && z.providerSessionId) {
              const remote = await zAdapter
                .getPaymentStatus(z.providerSessionId)
                .catch(() => null);
              remoteStatus = remote?.status ?? null;
            }
            return { id: z.id, remoteStatus };
          }),
        );
        await this.withMoneyLock(lockKey, async () => {
          for (const v of verdicts) {
            const z = await this.sessionsRepo().findOne({
              where: { id: v.id },
            });
            if (!z || !['created', 'pending'].includes(z.status)) continue;
            const remoteClass = v.remoteStatus
              ? classifyCardEvent(v.remoteStatus)
              : null;
            if (remoteClass === 'paid')
              throw new ConflictException('المعاملة دي اتدفعت بالفعل');
            if (
              remoteClass === 'expired' ||
              remoteClass === 'failed' ||
              remoteClass === 'cancelled'
            ) {
              z.status = remoteClass;
              await this.sessionsRepo().save(z);
              continue;
            }
            // Adapter without status, or an unrecognised remote
            // status: the page is certainly dead once its expiry
            // plus a 24h grace has passed (a duplicate charge
            // after that still lands as a reconciliation
            // exception, never a second credit). Before that,
            // refuse rather than mint a parallel payable page.
            const expiry = z.expiresAt ? new Date(z.expiresAt).getTime() : NaN;
            if (
              Number.isFinite(expiry) &&
              Date.now() > expiry + 24 * 3600_000
            ) {
              z.status = 'expired';
              await this.sessionsRepo().save(z);
              continue;
            }
            throw new ConflictException(
              'في صفحة دفع سابقة لسه مفتوحة للمعاملة دي عند البوابة — كمّلها أو استنى تأكيد انتهائها قبل ما تفتح صفحة جديدة، عشان ما تدفعش مرتين',
            );
          }
        });
        continue;
      }
      // mint: gateway call OUTSIDE the lock/transaction.
      let result: HostedCheckoutResult;
      try {
        result = await phase.adapter.createHostedCheckout(phase.input);
      } catch {
        await this.withMoneyLock(lockKey, async () => {
          const z = await this.sessionsRepo().findOne({
            where: { id: phase.sessionId },
          });
          if (z && z.status === 'created' && !z.hostedCheckoutUrl) {
            z.status = 'failed';
            await this.sessionsRepo()
              .save(z)
              .catch(() => undefined);
          }
        }).catch(() => undefined);
        throw new ServiceUnavailableException(
          'ماقدرناش نفتح صفحة الدفع دلوقتي — حاول تاني',
        );
      }
      return this.withMoneyLock(lockKey, async () => {
        const z = await this.sessionsRepo().findOne({
          where: { id: phase.sessionId },
        });
        if (!z) throw new NotFoundException();
        if (z.status === 'created' || !z.hostedCheckoutUrl) {
          z.providerSessionId = result.providerSessionId;
          z.hostedCheckoutUrl = result.hostedCheckoutUrl;
          z.status = 'pending';
          if (result.expiresAt) {
            const exp = new Date(result.expiresAt);
            if (!Number.isNaN(exp.getTime())) z.expiresAt = exp;
          }
          await this.sessionsRepo().save(z);
        }
        return this.sessionView(z);
      });
    }
    throw new ConflictException(
      'في صفحة دفع سابقة لسه مفتوحة للمعاملة دي عند البوابة — كمّلها أو استنى تأكيد انتهائها قبل ما تفتح صفحة جديدة، عشان ما تدفعش مرتين',
    );
  }

  private async prepareCheckout(
    user: AuthedUser,
    dto: CreateCardCheckoutDto,
  ): Promise<
    | { kind: 'view'; view: ReturnType<CardGatewayService['sessionView']> }
    | {
        kind: 'zombie-check';
        adapter: CardGatewayAdapter;
        zombies: CardGatewayCheckoutSession[];
      }
    | {
        kind: 'mint';
        adapter: CardGatewayAdapter;
        sessionId: string;
        input: HostedCheckoutInput;
      }
  > {
    const settings = await this.readSettings();
    if (!this.effectivelyEnabled(settings)) throw new NotFoundException();
    // P1-1: expansion freeze stops new card pages even while
    // the gateway itself is enabled.
    if (await expansionCardPaymentFrozen(this.config).catch(() => true))
      throw new NotFoundException();
    const adapter = this.adapter(settings);
    if (!adapter) {
      throw new ServiceUnavailableException('بوابة الدفع مش جاهزة دلوقتي');
    }
    const currency = (dto.currency ?? 'EGP').toUpperCase();
    if (currency !== 'EGP') {
      throw new BadRequestException('عملة الدفع بالبطاقة لازم تكون EGP');
    }
    if (!httpsUrlReady(dto.successUrl) || !httpsUrlReady(dto.cancelUrl)) {
      throw new BadRequestException('روابط الرجوع بعد الدفع لازم تكون https');
    }
    // P2-3: return URLs go to the provider — no private/
    // internal hosts, no embedded credentials, no secret-
    // bearing query params (open-redirect/query leak).
    for (const raw of [dto.successUrl, dto.cancelUrl]) {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      const secretParam = [...u.searchParams.keys()].some((k) =>
        /token|secret|password|card|cvv/i.test(k),
      );
      if (
        u.username ||
        u.password ||
        secretParam ||
        host === 'localhost' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        ((/^[0-9.]+$/.test(host) || host.includes(':')) &&
          isPrivateOrReservedIp(host.replace(/^\[|\]$/g, '')))
      )
        throw new BadRequestException(
          'روابط الرجوع بعد الدفع لازم تكون روابط عامة آمنة من غير أسرار',
        );
    }
    const idempotencyKey = dto.idempotencyKey.trim();
    if (idempotencyKey.length < 8) {
      throw new BadRequestException('مفتاح منع التكرار قصير زيادة');
    }
    const due = await this.resolveDue(user, dto);
    if (!(due.amountMinor > 0))
      throw new BadRequestException('مفيش مبلغ مستحق للمعاملة دي');
    if (dto.amountMinor !== undefined && dto.amountMinor !== due.amountMinor) {
      throw new BadRequestException(
        'المبلغ لا يساوي المستحق المحسوب من المنصة',
      );
    }
    const amountMinor = due.amountMinor;
    const activeCreds =
      this.storedCredentials(settings) ?? cardGatewayEnvCredentials();
    const metadata: Record<string, string | number | boolean> = {
      ...this.sanitizeMetadata(dto.metadata),
      ...due.meta,
      // P1-5: stamp which credential set minted this session
      // (fingerprint only; stripped before sending to provider).
      ...(activeCreds
        ? {
            credentialFingerprint:
              cardGatewayCredentialsFingerprint(activeCreds),
          }
        : {}),
    };
    const providerMetadata = { ...metadata };
    delete providerMetadata.credentialFingerprint;
    const requestHash = sha256(
      JSON.stringify({
        purpose: dto.purpose,
        referenceId: dto.referenceId,
        amountMinor,
        currency,
        successUrl: dto.successUrl,
        cancelUrl: dto.cancelUrl,
        metadata,
      }),
    );
    const mintInput = (sessionId: string): HostedCheckoutInput => ({
      sessionId,
      userId: user.id,
      purpose: dto.purpose,
      referenceId: dto.referenceId,
      amountMinor,
      currency,
      successUrl: dto.successUrl,
      cancelUrl: dto.cancelUrl,
      idempotencyKey,
      metadata: providerMetadata,
    });

    const existing = await this.sessionsRepo().findOne({
      where: { userId: user.id, idempotencyKey },
    });
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ConflictException('مفتاح منع التكرار مستخدم لطلب دفع مختلف');
      }
      // Heal a reserve whose gateway call/finalise was lost.
      if (existing.status === 'created' && !existing.hostedCheckoutUrl)
        return {
          kind: 'mint',
          adapter,
          sessionId: existing.id,
          input: mintInput(existing.id),
        };
      return { kind: 'view', view: this.sessionView(existing) };
    }

    // One live hosted session per transaction+stage.
    const stage = String(metadata.stage ?? '');
    const siblings = await this.sessionsRepo().find({
      where: { purpose: dto.purpose, referenceId: dto.referenceId },
    });
    const sameStage = siblings.filter(
      (x) =>
        x.purpose === dto.purpose &&
        x.referenceId === dto.referenceId &&
        String(x.metadata?.stage ?? '') === stage,
    );
    if (
      sameStage.some(
        (x) =>
          x.settlementStatus === 'settled' &&
          (x.refundedMinor || 0) < x.amountMinor,
      )
    ) {
      throw new ConflictException('المعاملة دي اتدفعت بالفعل');
    }
    const live = sameStage.find(
      (x) =>
        ['created', 'pending'].includes(x.status) &&
        x.amountMinor === amountMinor &&
        x.hostedCheckoutUrl &&
        (!x.expiresAt || new Date(x.expiresAt).getTime() > Date.now()),
    );
    if (live) return { kind: 'view', view: this.sessionView(live) };
    // ALL zombie siblings must be confirmed dead at the gateway
    // (adv3 checked only the first), including a young 'created'
    // reserve whose gateway call is still in flight elsewhere.
    const zombies = sameStage.filter((x) =>
      ['created', 'pending'].includes(x.status),
    );
    if (zombies.length) return { kind: 'zombie-check', adapter, zombies };

    const session = await this.sessionsRepo().save(
      this.sessionsRepo().create({
        userId: user.id,
        purpose: dto.purpose,
        referenceId: dto.referenceId,
        amountMinor,
        currency,
        status: 'created',
        provider: adapter.provider,
        providerSessionId: null,
        hostedCheckoutUrl: null,
        idempotencyKey,
        requestHash,
        metadata,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        paidAt: null,
        refundedMinor: 0,
        disputedMinor: 0,
        settlementStatus: 'pending',
      }),
    );
    return {
      kind: 'mint',
      adapter,
      sessionId: session.id,
      input: mintInput(session.id),
    };
  }

  async getCheckout(user: AuthedUser, id: string) {
    const settings = await this.readSettings();
    if (!this.effectivelyEnabled(settings)) throw new NotFoundException();
    const session = await this.sessionsRepo().findOne({ where: { id } });
    if (!session || session.userId !== user.id) throw new NotFoundException();
    return this.sessionView(session);
  }

  /** P1-5: verify against EVERY credential set that may own
   *  live sessions (current + archived + env); the matched set
   *  determines the provider, so a webhook for an old gateway
   *  still verifies after a provider/key switch. */
  private verifySignature(
    settings: CardGatewaySettings,
    body: unknown,
    rawBody: Buffer | undefined,
    header: string | undefined,
  ): { provider: string } | null {
    if (!header) return null;
    for (const creds of this.allCredentialSets(settings)) {
      if (this.verifySignatureFor(creds, body, rawBody, header))
        return { provider: creds.provider };
    }
    // Legacy env-only secret without full env credentials.
    const envSecret = envValue('CARD_GATEWAY_WEBHOOK_SECRET');
    if (envSecret && rawBody) {
      const given = header
        .replace(/^sha256=/i, '')
        .trim()
        .toLowerCase();
      const expected = createHmac('sha256', envSecret)
        .update(rawBody)
        .digest('hex');
      const a = Buffer.from(given);
      const b = Buffer.from(expected);
      if (a.length === b.length && timingSafeEqual(a, b))
        return {
          provider: this.providerFromEnv() ?? CARD_GATEWAY_PROVIDER_GENERIC,
        };
    }
    return null;
  }

  private verifySignatureFor(
    creds: CardGatewayCredentials,
    body: unknown,
    rawBody: Buffer | undefined,
    header: string,
  ): boolean {
    if (!header) return false;
    const given = header
      .replace(/^sha256=/i, '')
      .trim()
      .toLowerCase();
    const eq = (expected: string) => {
      const a = Buffer.from(given);
      const b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    };
    if (creds?.provider === 'kashier') {
      const data = recordValue(recordValue(body).data);
      const keys = Array.isArray(data.signatureKeys)
        ? data.signatureKeys.map((k: unknown) => textValue(k)).sort()
        : [];
      if (!keys.length || !creds.apiKey) return false;
      // Adversarial audit2 (2026-12-21): signatureKeys is
      // sender-chosen — a replayed genuine webhook whose signed
      // set omitted amount/status could be re-aimed by editing
      // the unsigned fields the handler consumes. Every field
      // receiveWebhook acts on must be inside the signed set,
      // present in the payload, and listed once; anything else
      // fails closed (card gateway is OFF until activation
      // verifies the real Kashier payload against this list).
      const required = [
        'merchantOrderId',
        'amount',
        'status',
        'transactionId',
        'currency',
      ];
      if (
        new Set(keys).size !== keys.length ||
        required.some((k) => !keys.includes(k) || data[k] == null)
      )
        return false;
      const payload = keys
        .map((k) => k + '=' + encodeURIComponent(textValue(data[k])))
        .join('&');
      return eq(
        createHmac('sha256', String(creds.apiKey))
          .update(payload)
          .digest('hex'),
      );
    }
    const secret = creds.webhookSecret;
    if (!secret || secret.length < 16 || !rawBody) return false;
    return eq(createHmac('sha256', secret).update(rawBody).digest('hex'));
  }

  /** Webhook البوابة — مقفل = 404، توقيع غلط = 403، تكرار = بلا أثر. */
  async receiveWebhook(
    body: unknown,
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ) {
    const settings = await this.readSettings();
    // Money-adversarial-4 P2-10: disabling the gateway hides new
    // checkouts but must not freeze money already in flight —
    // a validly signed webhook for an EXISTING session still
    // drains (paid/refund/dispute). Unknown sessions while
    // disabled keep the 404 (checked after parsing below).
    const gatewayEnabled = this.effectivelyEnabled(settings);
    const verified = this.verifySignature(settings, body, rawBody, signature);
    if (!verified) {
      throw new ForbiddenException('توقيع webhook غير صالح');
    }
    const provider = verified.provider;
    const bodyRecord = recordValue(body);
    const rawData: UnknownRecord = isRecord(bodyRecord.data)
      ? bodyRecord.data
      : bodyRecord;
    // Money-adversarial-3 P0-1: Kashier signs ONLY the fields in
    // signatureKeys (merchantOrderId/amount/status/transactionId/
    // currency are required signed). Everything else in the body
    // — sessionId, amountMinor, body.id, body.type,
    // providerRefundId — is UNSIGNED and was consumed verbatim:
    // a replayed genuine webhook could be re-aimed at another
    // session or inflated. For Kashier we now build the internal
    // event from the signed fields ONLY, derive type/event-id
    // from signed status+transactionId+amount, and REJECT any
    // unsigned field that contradicts its signed twin.
    let data: UnknownRecord = rawData;
    let providerEventId: string;
    let eventType: string;
    let providerSessionId: string;
    if (provider === 'kashier') {
      const merchantOrderId = textValue(rawData.merchantOrderId).trim();
      const amountMinor = Math.round(numberValue(rawData.amount) * 100);
      const status = textValue(rawData.status).trim();
      const transactionId = textValue(rawData.transactionId).trim();
      for (const alias of ['sessionId', 'providerSessionId', 'id']) {
        const v = rawData[alias];
        if (v != null && textValue(v).trim() !== merchantOrderId)
          throw new ForbiddenException(
            'حقل جلسة غير موقّع يخالف merchantOrderId الموقّع',
          );
      }
      if (
        rawData.amountMinor != null &&
        numberValue(rawData.amountMinor) !== amountMinor
      )
        throw new ForbiddenException(
          'amountMinor غير الموقّع يخالف amount الموقّع',
        );
      if (!merchantOrderId || !transactionId || !(amountMinor > 0))
        throw new BadRequestException('حدث webhook ناقص');
      data = {
        sessionId: merchantOrderId,
        amountMinor,
        currency: textValue(rawData.currency),
        status,
        transactionId,
        // Sec-adv4 P2-4: dispute identity must be STABLE across
        // statuses. It used to fall back to providerEventId
        // (transactionId:status:amount), so CHARGEBACK and
        // CHARGEBACK_LOST/WON created two dispute rows: the open
        // row never closed, disputedMinor stayed reserved and the
        // settlement reserve deducted twice for one dispute.
        // Derived from the SIGNED transactionId only (no unsigned
        // dispute field is trusted); event dedupe above still
        // includes status+amount, so open and resolution are
        // distinct events acting on ONE dispute row. A genuinely
        // new dispute on the same transaction after a terminal
        // state is ignored+logged by the state machine until a
        // signed dispute id is verified at activation (card OFF,
        // real Kashier payload NOT RUN).
        providerDisputeId: `kashier:${transactionId}`,
      };
      providerSessionId = merchantOrderId;
      providerEventId = `${transactionId}:${status.toUpperCase()}:${amountMinor}`;
      const st = status.toUpperCase();
      eventType = /CHARGEBACK|DISPUTE/.test(st)
        ? /WON/.test(st)
          ? 'dispute.won'
          : /LOST/.test(st)
            ? 'dispute.lost'
            : 'dispute.open'
        : /REFUND/.test(st)
          ? /FAIL|DECLIN/.test(st)
            ? 'refund.failed'
            : 'refund.succeeded'
          : st === 'SUCCESS' || st === 'PAID' || st === 'COMPLETED'
            ? 'checkout.paid'
            : st === 'FAILED' || st === 'DECLINED'
              ? 'checkout.failed'
              : st === 'EXPIRED'
                ? 'checkout.expired'
                : st === 'CANCELLED' || st === 'CANCELED'
                  ? 'checkout.cancelled'
                  : // P2-4: PENDING/PROCESSING/CAPTURED/unknown
                    // must not fail a live session.
                    'checkout.unknown';
    } else {
      // Generic provider: the whole raw body is HMAC-signed, so
      // its fields are trusted as sent.
      providerEventId = textValue(
        bodyRecord.id ?? bodyRecord.eventId ?? data.transactionId,
      ).trim();
      eventType = textValue(
        bodyRecord.type ?? bodyRecord.event ?? bodyRecord.eventType ?? '',
      ).trim();
      providerSessionId = textValue(
        data.sessionId ?? data.providerSessionId ?? data.id,
      ).trim();
    }
    if (!provider || !providerEventId || !eventType || !providerSessionId) {
      throw new BadRequestException('حدث webhook ناقص');
    }
    // P2-5: column-length-safe ids — an over-long event id/type
    // used to fail the claim insert with a 500 retry loop.
    // Truncation keeps a hash suffix so distinct long ids stay
    // distinct for dedupe.
    const capId = (v: string, max: number) =>
      v.length <= max ? v : v.slice(0, max - 17) + ':' + sha256(v).slice(0, 16);
    providerEventId = capId(providerEventId, 191);
    eventType = capId(eventType, 64);
    if (providerSessionId.length > 191)
      throw new BadRequestException('حدث webhook ناقص');

    const duplicate = await this.eventsRepo().findOne({
      where: { provider, providerEventId },
    });
    if (duplicate) {
      // Money-adversarial-2 P1: claim-before-effect was
      // at-most-once forever — a crash/throw after the claim
      // stranded the event and every provider retry read as
      // 'duplicate'. A failed claim, or a 'processing' claim
      // stale past 10 minutes (crashed process), is taken over
      // and reprocessed; effects are idempotent (settle claim,
      // refund marker/row status, dispute row).
      const staleProcessing =
        duplicate.reason === 'processing' &&
        duplicate.createdAt &&
        Date.now() - new Date(duplicate.createdAt).getTime() > 10 * 60 * 1000;
      if (duplicate.reason !== 'failed-retryable' && !staleProcessing)
        return { received: true, duplicate: true };
      // Money-adversarial-3 P1-4: takeover only for the SAME
      // payload (a different body reusing the event id is a
      // replay, not a retry) and only via a conditional delete
      // that still matches the stale/failed state — two racing
      // takeovers cannot both delete and reprocess.
      const incomingHash = sha256(
        rawBody ?? Buffer.from(JSON.stringify(body ?? {})),
      );
      if (duplicate.payloadHash && duplicate.payloadHash !== incomingHash)
        return { received: true, duplicate: true };
      const evRepo =
        this.eventsRepo() as Repository<CardGatewayWebhookEvent> & {
          delete?: (
            c: Record<string, unknown>,
          ) => Promise<{ affected?: number }>;
          rows?: unknown[];
        };
      if (evRepo.delete) {
        const del = await evRepo.delete({
          id: duplicate.id,
          reason: duplicate.reason,
        });
        if (del && del.affected != null && del.affected !== 1)
          return { received: true, duplicate: true };
      } else if (Array.isArray(evRepo.rows)) {
        const i = evRepo.rows.indexOf(duplicate);
        if (i >= 0) evRepo.rows.splice(i, 1);
      }
    }

    const session =
      (await this.sessionsRepo().findOne({
        where: { provider, providerSessionId },
      })) ??
      (await this.sessionsRepo().findOne({ where: { id: providerSessionId } }));
    if (!gatewayEnabled && !session) throw new NotFoundException();
    const payloadHash = sha256(
      rawBody ?? Buffer.from(JSON.stringify(body ?? {})),
    );
    // Money-adversarial 2026-12-21: claim the event row BEFORE any
    // money effect. The unique (provider, providerEventId) insert
    // is the atomic dedupe — a concurrent duplicate webhook loses
    // here and returns duplicate, instead of both settling and the
    // loser failing on the record insert AFTER the effect. A claim
    // stuck at reason='processing' surfaces in reconciliation
    // ignoredEvents for owner follow-up.
    let claimRow: CardGatewayWebhookEvent;
    try {
      claimRow = await this.eventsRepo().save(
        this.eventsRepo().create({
          provider,
          providerEventId,
          eventType,
          checkoutSessionId: session?.id ?? null,
          payloadHash,
          status: 'ignored',
          reason: 'processing',
        }),
      );
    } catch (e) {
      const code =
        (e as { code?: string; driverError?: { code?: string } }).driverError
          ?.code ?? (e as { code?: string }).code;
      if (code === '23505') return { received: true, duplicate: true };
      throw e;
    }
    const record = async (
      status: 'processed' | 'ignored',
      reason: string | null,
    ) => {
      claimRow.status = status;
      claimRow.reason = reason;
      claimRow.checkoutSessionId = session?.id ?? null;
      return this.eventsRepo().save(claimRow);
    };
    try {
      return await this.receiveWebhookEffects(
        session,
        provider,
        providerEventId,
        eventType,
        data,
        record,
      );
    } catch (e) {
      // Release the claim as retryable so the provider's retry
      // reprocesses instead of reading 'duplicate' forever.
      claimRow.status = 'ignored';
      claimRow.reason = 'failed-retryable';
      await this.eventsRepo()
        .save(claimRow)
        .catch(() => undefined);
      throw e;
    }
  }

  private async receiveWebhookEffects(
    session: CardGatewayCheckoutSession | null,
    provider: string,
    providerEventId: string,
    eventType: string,
    data: UnknownRecord,
    record: (
      status: 'processed' | 'ignored',
      reason: string | null,
    ) => Promise<CardGatewayWebhookEvent>,
  ): Promise<{
    received: boolean;
    duplicate?: boolean;
    ignored?: boolean;
    status?: string;
  }> {
    if (!session || session.provider !== provider) {
      await record('ignored', 'unknown-session');
      return { received: true, ignored: true };
    }
    const amountMinor = numberValue(data.amountMinor ?? data.amount_minor);
    const currency = textValue(data.currency).toUpperCase();
    const normalized = eventType.toLowerCase();
    const eventClass = classifyCardEvent(normalized);
    const isRefund = eventClass === 'refund';
    const isDispute = eventClass === 'dispute';
    if (
      !isRefund &&
      !isDispute &&
      ((!Number.isFinite(amountMinor) && eventClass === 'paid') ||
        (Number.isFinite(amountMinor) && amountMinor !== session.amountMinor) ||
        (currency && currency !== session.currency))
    ) {
      await record('ignored', 'amount-or-currency-mismatch');
      return { received: true, ignored: true };
    }
    if (isRefund || isDispute) {
      // Money-adversarial-3 P0-3/P1-1: shared settlement ->
      // refund-parent -> card-refund locks, and the session is
      // RE-READ inside them. The copy loaded before the lock had
      // stale refundedMinor/disputedMinor: two racing 60+60
      // refund events on a 100 session both capped against 0.
      const lockKeys = await this.sessionMoneyLockKeys(session);
      return this.withMoneyLock(lockKeys, async () => {
        const fresh =
          (await this.sessionsRepo().findOne({ where: { id: session.id } })) ??
          session;
        Object.assign(session, fresh);
        if (
          !(Number.isFinite(amountMinor) && amountMinor > 0) ||
          (currency && currency !== session.currency)
        ) {
          await record('ignored', 'amount-or-currency-mismatch');
          return { received: true, ignored: true };
        }
        const amt = amountMinor;
        if (isRefund) {
          const refunds = this.repo(CardGatewayRefund);
          const providerRefundId = textValue(
            data.providerRefundId ?? data.refundId,
          ).trim();
          // P2-5: refund row matched within THIS session +
          // amount + provider — a global providerRefundId match
          // marked another session's row succeeded.
          let row = providerRefundId
            ? await refunds.findOne({
                where: {
                  providerRefundId,
                  checkoutSessionId: session.id,
                  provider,
                  amountMinor: amt,
                },
              })
            : null;
          if (!row && !providerRefundId) {
            // Kashier: providerRefundId is unsigned and stripped;
            // match the in-flight row for this session+amount.
            const inFlight = await refunds.find({
              where: { checkoutSessionId: session.id },
            });
            row =
              inFlight.find(
                (r) =>
                  (r.status === 'pending' || r.status === 'requested') &&
                  r.amountMinor === amt,
              ) ?? null;
          }
          if (
            [
              'refund.succeeded',
              'refund.completed',
              'refund.paid',
              'refund.success',
            ].includes(normalized)
          ) {
            // Money-adversarial-4 P1-1: marker + effect + session
            // + refund row commit in this ONE transaction, and a
            // legacy crash state (refundedMinor counted, marker
            // missing) heals by applying the counted gap — even
            // when the row already reads 'succeeded'.
            const split = await this.refundEventSplit(
              session,
              amt,
              providerEventId,
            );
            if (split.applyMinor > 0) {
              session.refundedMinor =
                (session.refundedMinor || 0) + split.countMinor;
              session.status =
                session.refundedMinor >= session.amountMinor
                  ? 'refunded'
                  : 'partially_refunded';
              await this.applyRefundToTransaction(
                session,
                split.applyMinor,
                providerEventId,
              );
              await this.sessionsRepo().save(session);
            }
            if (row && row.status !== 'succeeded') {
              row.status = 'succeeded';
              row.succeededAt = new Date();
              await refunds.save(row);
            }
            await this.log(session.userId, 'card_gateway.refund_succeeded', {
              sessionId: session.id,
              amountMinor: amt,
            });
          } else if (
            ['refund.failed', 'refund.declined'].includes(normalized)
          ) {
            const wasInFlight =
              row && (row.status === 'requested' || row.status === 'pending');
            if (row && row.status !== 'succeeded') {
              row.status = 'failed';
              await refunds.save(row);
            }
            // Money-adversarial-4 P2-9: the cancel auto-approve
            // credited the wallet only ABOVE this card reserve;
            // its failure must compensate the shortfall
            // automatically, not strand the customer.
            if (wasInFlight && row)
              await this.compensateFailedCardRefund(session, row);
            await this.log(session.userId, 'card_gateway.refund_failed', {
              sessionId: session.id,
              amountMinor: amt,
            });
          } else {
            await record('ignored', 'unsupported-event');
            return { received: true, ignored: true };
          }
        } else {
          // Money-adversarial-3 P1-6: dispute state machine with
          // terminal states. open -> won|lost|closed only; a
          // duplicate open does not re-add disputedMinor; any
          // event contradicting a terminal state (won then lost,
          // lost then won, re-open) is ignored and logged — an
          // appeal must arrive under a NEW dispute id, never
          // silently reverse a settled chargeback in the ledger.
          const disputes = this.repo(CardGatewayDispute);
          // Money-adversarial-4 P1-2: Kashier's signed payload
          // carries no dispute id, and the event id embeds the
          // STATUS — using it as the dispute identity minted a
          // new dispute row per status (open stayed open forever,
          // won-then-lost paid out). Without an explicit signed
          // dispute id the identity is session+amount: one open
          // dispute per amount, stable across statuses. A
          // contradictory terminal event on that identity stays
          // ignored (fail-safe: an appeal is indistinguishable
          // from a contradiction without a provider id).
          const explicitDisputeId = textValue(
            data.providerDisputeId ?? data.disputeId,
          ).trim();
          const providerDisputeId =
            explicitDisputeId || `session:${session.id}:${amt}`;
          let d = await disputes.findOne({
            where: { provider, providerDisputeId },
          });
          if (!d) {
            // Heal pre-adv4 rows keyed by the status-bearing event
            // id (sec-adv4 P2-4 + money-adv4): adopt the OPEN
            // dispute for this session+provider whose legacy id
            // carries this transaction prefix (when present) and
            // whose amount matches — instead of creating a second
            // row that leaves the first open (and reserved)
            // forever.
            const txPrefix = data.transactionId
              ? `${textValue(data.transactionId).trim()}:`
              : null;
            const siblings = await disputes.find({
              where: { checkoutSessionId: session.id, provider },
            });
            d =
              siblings.find(
                (x) =>
                  x.status === 'open' &&
                  x.amountMinor === amt &&
                  (!txPrefix ||
                    String(x.providerDisputeId ?? '').startsWith(txPrefix)),
              ) ?? null;
            if (
              d &&
              !explicitDisputeId &&
              d.providerDisputeId !== providerDisputeId
            ) {
              d.providerDisputeId = providerDisputeId;
              await disputes.save(d);
            }
          }
          const wanted =
            normalized === 'dispute.won' || normalized === 'chargeback.won'
              ? 'won'
              : normalized === 'dispute.lost' ||
                  normalized === 'chargeback.lost'
                ? 'lost'
                : normalized === 'dispute.closed' ||
                    normalized === 'chargeback.closed'
                  ? 'closed'
                  : 'open';
          if (d && d.status !== 'open' && d.status !== wanted) {
            await this.log(session.userId, 'card_gateway.dispute_ignored', {
              sessionId: session.id,
              providerDisputeId,
              currentStatus: d.status,
              wantedStatus: wanted,
              amountMinor: amt,
            }).catch(() => undefined);
            await record('ignored', 'dispute-terminal');
            return { received: true, ignored: true };
          }
          if (!d)
            d = await disputes.save(
              disputes.create({
                checkoutSessionId: session.id,
                provider,
                providerDisputeId,
                amountMinor: amt,
                currency: session.currency,
                status: 'open',
                reason:
                  typeof data.reason === 'string'
                    ? data.reason.slice(0, 128)
                    : null,
                evidenceDueAt: data.evidenceDueAt
                  ? new Date(
                      typeof data.evidenceDueAt === 'string' ||
                        typeof data.evidenceDueAt === 'number'
                        ? data.evidenceDueAt
                        : NaN,
                    )
                  : null,
                decidedAt: null,
              }),
            );
          if (
            wanted === 'lost' &&
            (d.status === 'open' || d.status === 'lost')
          ) {
            // Includes the legacy crash state: dispute already
            // saved 'lost' + refundedMinor counted, marker
            // missing — the retry applies the counted gap.
            const split = await this.refundEventSplit(
              session,
              d.amountMinor,
              providerEventId,
            );
            d.status = 'lost';
            d.decidedAt = d.decidedAt ?? new Date();
            session.refundedMinor =
              (session.refundedMinor || 0) + split.countMinor;
            session.status =
              session.refundedMinor >= session.amountMinor
                ? 'refunded'
                : 'partially_refunded';
            if (split.applyMinor > 0)
              await this.applyRefundToTransaction(
                session,
                split.applyMinor,
                providerEventId,
              );
            await disputes.save(d);
            await this.sessionsRepo().save(session);
          } else if (wanted !== 'open' && d.status === 'open') {
            d.status = wanted;
            d.decidedAt = new Date();
            await disputes.save(d);
          }
          // disputedMinor is DERIVED from open disputes, never
          // incremented blindly (duplicate opens double-counted).
          const all = await disputes.find({
            where: { checkoutSessionId: session.id },
          });
          session.disputedMinor = Math.min(
            session.amountMinor,
            all
              .filter((x) => x.status === 'open')
              .reduce((sum, x) => sum + Number(x.amountMinor ?? 0), 0),
          );
          if (session.disputedMinor > 0) session.status = 'disputed';
          else if (session.status === 'disputed')
            session.status =
              session.refundedMinor >= session.amountMinor
                ? 'refunded'
                : session.refundedMinor > 0
                  ? 'partially_refunded'
                  : 'paid';
          await this.sessionsRepo().save(session);
          await this.log(
            session.userId,
            d.status === 'won'
              ? 'card_gateway.dispute_won'
              : d.status === 'lost'
                ? 'card_gateway.dispute_lost'
                : d.status === 'closed'
                  ? 'card_gateway.dispute_closed'
                  : 'card_gateway.dispute_open',
            { sessionId: session.id, amountMinor: amt },
          );
        }
        await record('processed', null);
        return { received: true, duplicate: false, status: session.status };
      });
    }

    const next: CardGatewayCheckoutSession['status'] | null =
      eventClass === 'paid' ||
      eventClass === 'failed' ||
      eventClass === 'expired' ||
      eventClass === 'cancelled'
        ? eventClass
        : null;
    if (!next) {
      await record('ignored', 'unsupported-event');
      return { received: true, ignored: true };
    }
    // P1-8: paid/failed race — the whole transition + settle
    // runs under the per-transaction lock with a RE-READ inside
    // it (like refund/dispute). A failed event that loses the
    // race sees the settled paid session and cannot downgrade
    // it with a stale copy; settlePaidLocked is called directly
    // because the lock is already held here.
    return this.withMoneyLock(
      `card-settle:${session.purpose}:${session.referenceId}`,
      async () => {
        const fresh =
          (await this.sessionsRepo().findOne({ where: { id: session.id } })) ??
          session;
        Object.assign(session, fresh);
        const alreadyPaid =
          ['paid', 'partially_refunded', 'refunded', 'disputed'].includes(
            session.status,
          ) ||
          !!session.paidAt ||
          session.settlementStatus === 'settled' ||
          session.settlementStatus === 'exception';
        if (!alreadyPaid && session.status !== next) {
          session.status = next;
          if (next === 'paid') session.paidAt = new Date();
          await this.sessionsRepo().save(session);
          await this.log(
            session.userId,
            next === 'paid'
              ? 'card_gateway.checkout_paid'
              : next === 'failed'
                ? 'card_gateway.checkout_failed'
                : next === 'expired'
                  ? 'card_gateway.checkout_expired'
                  : 'card_gateway.checkout_cancelled',
            {
              sessionId: session.id,
              purpose: session.purpose,
              referenceId: session.referenceId,
              amountMinor: session.amountMinor,
              currency: session.currency,
              provider,
            },
          );
        } else if (
          alreadyPaid &&
          ['failed', 'expired', 'cancelled'].includes(session.status)
        ) {
          // Heal a pre-fix downgrade.
          session.status =
            (session.refundedMinor || 0) >= session.amountMinor
              ? 'refunded'
              : (session.refundedMinor || 0) > 0
                ? 'partially_refunded'
                : 'paid';
          if (!session.paidAt) session.paidAt = new Date();
          await this.sessionsRepo().save(session);
        }
        if (next === 'paid') await this.settlePaidLocked(session);
        await record('processed', null);
        const final = await this.sessionsRepo().findOne({
          where: { id: session.id },
        });
        return {
          received: true,
          duplicate: false,
          status: final?.status ?? session.status,
        };
      },
    );
  }
}

@Controller('admin/card-gateway')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CardGatewayAdminController {
  constructor(private svc: CardGatewayService) {}

  @RequirePermissions('admin.config')
  @Get('status')
  status(@CurrentUser() u: AuthedUser) {
    return this.svc.getStatus(u);
  }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('credentials')
  saveCredentials(
    @CurrentUser() u: AuthedUser,
    @Body() dto: SaveCardGatewayCredentialsDto,
  ) {
    return this.svc.saveCredentials(u, dto);
  }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('test-connection')
  testConnection(
    @CurrentUser() u: AuthedUser,
    @Body() dto: SaveCardGatewayCredentialsDto,
  ) {
    return this.svc.testConnection(u, dto);
  }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('enable')
  enable(@CurrentUser() u: AuthedUser) {
    return this.svc.enable(u);
  }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('disable')
  disable(@CurrentUser() u: AuthedUser) {
    return this.svc.disable(u);
  }

  @RequirePermissions('admin.config')
  @Get('reconciliation')
  reconciliation(@CurrentUser() u: AuthedUser) {
    return this.svc.reconciliation(u);
  }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('checkout/:id/refunds')
  refund(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body() dto: CreateCardRefundDto,
  ) {
    return this.svc.createRefund(u, id, dto);
  }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('checkout/:id/reconcile')
  reconcile(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.reconcileOne(u, id);
  }
}

@Controller('card-gateway')
export class CardGatewayController {
  constructor(private svc: CardGatewayService) {}

  @UseGuards(JwtAuthGuard)
  @Post('checkout')
  create(@CurrentUser() u: AuthedUser, @Body() dto: CreateCardCheckoutDto) {
    return this.svc.createCheckout(u, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('checkout/:id')
  get(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.getCheckout(u, id);
  }

  @HttpCode(200)
  @Post('webhook')
  webhook(@Body() body: unknown, @Req() req: Request & { rawBody?: Buffer }) {
    const header =
      req?.headers?.['x-card-gateway-signature'] ??
      req?.headers?.['x-kashier-signature'];
    return this.svc.receiveWebhook(
      body,
      req?.rawBody,
      Array.isArray(header) ? header[0] : header,
    );
  }
}

@Module({
  imports: [
    PeopleModule,
    TypeOrmModule.forFeature([
      AppConfig,
      AuditLog,
      User,
      CardGatewayCheckoutSession,
      CardGatewayWebhookEvent,
      CardGatewayRefund,
      CardGatewayDispute,
    ]),
  ],
  controllers: [CardGatewayAdminController, CardGatewayController],
  providers: [CardGatewayService],
  exports: [CardGatewayService],
})
export class CardGatewayModule {}
