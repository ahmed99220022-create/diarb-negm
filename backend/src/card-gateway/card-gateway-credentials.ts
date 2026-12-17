// تشفير بيانات بوابة البطاقة على الخادم (أحمد 2026-12-16).
// أحمد يلصق بيانات البوابة في خانات لوحة المالك؛ الأسرار لا ترجع
// للمتصفح أبدًا وتتخزن AES-256-GCM بمفتاح خادم منفصل عن قاعدة
// البيانات: CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY (base64/hex
// 32 بايت) ويفضل ضبطه مرة واحدة على الخادم. عند غيابه نشتق مفتاحًا
// من JWT_SECRET القائم بـ HKDF وفصل نطاق، فلا يحتاج أحمد أي خطوة
// بيئة إضافية — مع ملاحظة أن تدوير JWT_SECRET وقتها يبطل فك التشفير
// ويتطلب إعادة لصق بيانات البوابة (fail-closed).
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'crypto';

export interface CardGatewayCredentials {
  provider: string;
  mode: 'test' | 'live';
  merchantId?: string;
  integrationId?: string;
  publicKey?: string;
  apiKey?: string;
  secretKey?: string;
  webhookSecret?: string;
  checkoutBaseUrl?: string;
}

const AAD = Buffer.from('diarb-negm:card-gateway-credentials:v1', 'utf8');

function parseKeyMaterial(v: string): Buffer | null {
  const s = v.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(s)) {
    const b = Buffer.from(s, 'base64');
    return b.length === 32 ? b : null;
  }
  return null;
}

export function cardGatewayMasterKey(
  env: NodeJS.ProcessEnv = process.env,
): Buffer | null {
  const dedicated = (env.CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY ?? '').trim();
  if (dedicated) return parseKeyMaterial(dedicated);
  const jwt = (env.JWT_SECRET ?? '').trim();
  if (jwt.length < 32) return null;
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(jwt, 'utf8'),
      Buffer.from('diarb-negm', 'utf8'),
      AAD,
      32,
    ),
  );
}

export function encryptCardGatewayCredentials(
  creds: CardGatewayCredentials,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = cardGatewayMasterKey(env);
  if (!key) throw new Error('card-gateway-encryption-key-missing');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(AAD);
  const ct = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(creds), 'utf8')),
    cipher.final(),
  ]);
  return [
    'v1',
    nonce.toString('base64'),
    ct.toString('base64'),
    cipher.getAuthTag().toString('base64'),
  ].join('.');
}

export function decryptCardGatewayCredentials(
  blob: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CardGatewayCredentials | null {
  if (typeof blob !== 'string' || !blob) return null;
  const key = cardGatewayMasterKey(env);
  if (!key) return null;
  try {
    const [v, nonceB64, ctB64, tagB64] = blob.split('.');
    if (v !== 'v1' || !nonceB64 || !ctB64 || !tagB64) return null;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(nonceB64, 'base64'),
      { authTagLength: 16 },
    );
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(ctB64, 'base64')),
      decipher.final(),
    ]);
    const parsed: unknown = JSON.parse(pt.toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { provider?: unknown }).provider !== 'string'
    ) {
      return null;
    }
    return parsed as CardGatewayCredentials;
  } catch {
    return null;
  }
}

/** بصمة غير سرية لربط نتيجة اختبار الاتصال بنفس البيانات بالضبط. */
export function cardGatewayCredentialsFingerprint(
  creds: CardGatewayCredentials,
): string {
  return createHash('sha256')
    .update(JSON.stringify(creds))
    .digest('hex')
    .slice(0, 24);
}
