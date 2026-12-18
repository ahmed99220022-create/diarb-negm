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
    // الوضع التجريبي للاختبار بس: لا تفعيل ولا ظهور للعملاء أبدًا.
    if (
      cardGatewayEnvReady(env) &&
      (env.CARD_GATEWAY_MODE ?? '').trim().toLowerCase() === 'live'
    )
      return true;
    const creds = decryptCardGatewayCredentials(v.credentialsEncrypted, env);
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
