// حالة بوابة البطاقة — ملف مستقل بلا دورات اعتماد (أحمد 2026-12-16).
// الافتراضي OFF ومخفي؛ التفعيل للمالك وحده بعد بوابة حقيقية.
import type { Repository } from 'typeorm';
import type { AppConfig } from '../entities';
export const CARD_GATEWAY_SETTINGS_KEY = 'card_gateway';
export const CARD_GATEWAY_PROVIDER_GENERIC = 'generic_hosted';
export const CARD_GATEWAY_TRANSACTIONS_INTEGRATED = true;
export function cardGatewayEnvReady(env: NodeJS.ProcessEnv = process.env): boolean {
  const secretOk = (v?: string) => !!v && v.trim().length >= 16 && !/CHANGE_ME|example|placeholder/i.test(v);
  let baseOk = false;
  try { const u = new URL((env.CARD_GATEWAY_CHECKOUT_BASE_URL ?? '').trim());
    baseOk = u.protocol === 'https:' && !u.username && !u.password; } catch { baseOk = false; }
  return (env.CARD_GATEWAY_PROVIDER ?? '').trim().toLowerCase() === CARD_GATEWAY_PROVIDER_GENERIC
    && secretOk(env.CARD_GATEWAY_API_KEY) && secretOk(env.CARD_GATEWAY_WEBHOOK_SECRET) && baseOk;
}
export async function cardGatewayEffectivelyActive(config: Repository<AppConfig>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!CARD_GATEWAY_TRANSACTIONS_INTEGRATED || !cardGatewayEnvReady(env)) return false;
  try { const row = await config.findOne({ where: { key: CARD_GATEWAY_SETTINGS_KEY } });
    return (row?.value as any)?.enabled === true; } catch { return false; }
}
