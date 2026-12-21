// حالة بوابة البطاقة — ملف مستقل بلا دورات اعتماد (أحمد 2026-12-16).
// الافتراضي OFF ومخفي؛ التفعيل للمالك وحده بعد بوابة حقيقية.
// بيانات البوابة إما في البيئة (قديم) أو ملصوقة من خانات لوحة
// المالك ومشفّرة على الخادم — وفي الحالتين لا تظهر الطريقة إلا
// بعد ضغط المالك «تفعيل» ونجاح اختبار الاتصال لنفس البيانات.
import type { Repository } from 'typeorm';
import type { AppConfig } from '../entities';
import {
  decryptCardGatewayCredentials,
  cardGatewayCredentialsFingerprint,
  type CardGatewayCredentials,
} from './card-gateway-credentials';
export const CARD_GATEWAY_SETTINGS_KEY = 'card_gateway';
export const CARD_GATEWAY_PROVIDER_GENERIC = 'generic_hosted';
export const CARD_GATEWAY_TRANSACTIONS_INTEGRATED = true;
export const CARD_GATEWAY_PROVIDERS = [
  'kashier',
  'paymob',
  'generic_hosted',
] as const;

const secretOk = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.trim().length >= 16 &&
  !/CHANGE_ME|example|placeholder/i.test(v);
const httpsOk = (v: unknown) => {
  try {
    const u = new URL((typeof v === 'string' ? v : '').trim());
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
};

interface CredentialFields {
  provider?: unknown;
  merchantId?: unknown;
  integrationId?: unknown;
  publicKey?: unknown;
  apiKey?: unknown;
  secretKey?: unknown;
  webhookSecret?: unknown;
  checkoutBaseUrl?: unknown;
}
const idText = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : '';

/** اكتمال بيانات مزود معين (بلا كشف أي قيمة). */
export function cardGatewayCredentialsComplete(c: unknown): boolean {
  if (!c || typeof c !== 'object') return false;
  const creds = c as CredentialFields;
  if (typeof creds.provider !== 'string') return false;
  if (creds.provider === CARD_GATEWAY_PROVIDER_GENERIC) {
    return (
      secretOk(creds.apiKey) &&
      secretOk(creds.webhookSecret) &&
      httpsOk(creds.checkoutBaseUrl)
    );
  }
  if (creds.provider === 'kashier') {
    // P1-7: a ksk_test_/ksk_live_ secret key must match the
    // declared mode — test keys in live mode (or vice versa)
    // used to pass completeness and fail only at checkout.
    const secret = idText(creds.secretKey).trim();
    const mode = (creds as { mode?: unknown }).mode;
    if (secret.startsWith('ksk_test_') && mode !== 'test') return false;
    if (secret.startsWith('ksk_live_') && mode !== 'live') return false;
    return (
      /^MID-[A-Za-z0-9-]+$/.test(idText(creds.merchantId).trim()) &&
      secretOk(creds.apiKey) &&
      secretOk(creds.secretKey)
    );
  }
  if (creds.provider === 'paymob') {
    return (
      /^\d+$/.test(idText(creds.integrationId).trim()) &&
      secretOk(creds.publicKey) &&
      secretOk(creds.secretKey) &&
      secretOk(creds.webhookSecret)
    );
  }
  return false;
}

/** المزودات اللي محولها مربوط فعلًا (checkout + webhook). */
export function cardGatewayAdapterReady(provider?: string | null): boolean {
  return provider === CARD_GATEWAY_PROVIDER_GENERIC || provider === 'kashier';
}

export function cardGatewayEnvReady(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env.CARD_GATEWAY_PROVIDER ?? '').trim().toLowerCase() ===
      CARD_GATEWAY_PROVIDER_GENERIC &&
    secretOk(env.CARD_GATEWAY_API_KEY) &&
    secretOk(env.CARD_GATEWAY_WEBHOOK_SECRET) &&
    httpsOk(env.CARD_GATEWAY_CHECKOUT_BASE_URL)
  );
}

/** Env-configured generic credentials as a credentials object
 *  (for fingerprint/test binding — values never leave server). */
export function cardGatewayEnvCredentials(
  env: NodeJS.ProcessEnv = process.env,
): CardGatewayCredentials | null {
  if (!cardGatewayEnvReady(env)) return null;
  return {
    provider: CARD_GATEWAY_PROVIDER_GENERIC,
    mode:
      (env.CARD_GATEWAY_MODE ?? '').trim().toLowerCase() === 'live'
        ? 'live'
        : 'test',
    apiKey: (env.CARD_GATEWAY_API_KEY ?? '').trim(),
    webhookSecret: (env.CARD_GATEWAY_WEBHOOK_SECRET ?? '').trim(),
    checkoutBaseUrl: (env.CARD_GATEWAY_CHECKOUT_BASE_URL ?? '')
      .trim()
      .replace(/\/+$/, ''),
  };
}

export async function cardGatewayEffectivelyActive(
  config: Repository<AppConfig>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!CARD_GATEWAY_TRANSACTIONS_INTEGRATED) return false;
  try {
    const row = await config.findOne({
      where: { key: CARD_GATEWAY_SETTINGS_KEY },
    });
    const raw: unknown = row?.value;
    const v = (raw && typeof raw === 'object' ? raw : {}) as {
      enabled?: unknown;
      credentialsEncrypted?: unknown;
      lastTest?: { ok?: unknown; fingerprint?: unknown } | null;
    };
    if (v.enabled !== true) return false;
    // P1-1: expansion-centre freeze of card_payment stops the
    // card method everywhere this helper gates visibility.
    try {
      const exp = await config.findOne({
        where: { key: 'expansion_center_v1' },
      });
      const services = (
        exp?.value as
          { services?: Record<string, { frozen?: unknown }> } | undefined
      )?.services;
      if (services?.['card_payment']?.frozen === true) return false;
    } catch {
      return false;
    }
    // P1-7: the env path is NOT exempt from the connection
    // test — env live credentials activate only with a passing
    // test bound to their exact fingerprint, same as pasted
    // credentials. (Test mode never activates.)
    const stored = decryptCardGatewayCredentials(v.credentialsEncrypted, env);
    const envCreds = stored ? null : cardGatewayEnvCredentials(env);
    if (envCreds && envCreds.mode === 'live') {
      return (
        v.lastTest?.ok === true &&
        v.lastTest?.fingerprint === cardGatewayCredentialsFingerprint(envCreds)
      );
    }
    const creds = stored;
    if (
      !creds ||
      creds.mode !== 'live' ||
      !cardGatewayCredentialsComplete(creds) ||
      !cardGatewayAdapterReady(creds.provider)
    )
      return false;
    // التفعيل لا يصمد إلا لو اختبار الاتصال نجح لنفس البيانات.
    return (
      v.lastTest?.ok === true &&
      v.lastTest?.fingerprint === cardGatewayCredentialsFingerprint(creds)
    );
  } catch {
    return false;
  }
}
