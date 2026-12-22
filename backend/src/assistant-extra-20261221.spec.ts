// فحص المساعد الإضافي 2026-12-21: 11 P1 + 10 P2 — عقود نقية وثابتة.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  aiImageConfigFromEnv,
  aiPromptBlocked,
  buildAiImagePrompt,
} from './ai-product-image';
import {
  sniffAiImageType,
  cloudflareSettingsFromEnv,
  createCloudflareAiImageProvider,
} from './ai-image-cloudflare';
import {
  containsExternalContact,
  containsPhoneNumber,
  validateChatBody,
} from './order-chat';
import { assistantMay, ACTION_DEFS } from './action-registry/action-registry';

const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
const html = read('..', '..', 'frontend', 'index.html');
const catalog = read('catalog', 'catalog.module.ts');
const commerce = read('commerce', 'commerce.module.ts');

describe('assistant extra 2026-12-21', () => {
  it('P1-1/P2-7: global+owner caps bounded; model allowlist fail-closed', () => {
    const c = aiImageConfigFromEnv({
      AI_PRODUCT_IMAGE_GLOBAL_DAILY_LIMIT: '99999',
      AI_PRODUCT_IMAGE_OWNER_DAILY_LIMIT: '5',
    });
    expect(c.dailyLimitGlobal).toBe(50);
    expect(c.dailyLimitPerOwner).toBe(5);
    expect(
      cloudflareSettingsFromEnv({
        CLOUDFLARE_ACCOUNT_ID: 'a',
        CLOUDFLARE_WORKERS_AI_TOKEN: 't',
        AI_PRODUCT_IMAGE_MODEL: '@cf/meta/llama-3',
      }),
    ).toBeNull();
    // reservation before network, attempt counted, advisory lock
    expect(catalog).toContain('pg_advisory_xact_lock');
    expect(catalog).toContain("state: 'generating'");
    expect(catalog).toContain('dailyLimitGlobal');
    expect(catalog).toContain('dailyLimitPerOwner');
  });

  it('P1-2: expansion freeze is checked in the generation path', () => {
    expect(catalog).toContain('expansionAiFrozen');
    const exp = read('expansion-center', 'expansion-center.module.ts');
    expect(exp).toContain('export async function expansionAiFrozen');
    expect(exp).toContain('التجميد هنا يوقف توليد الصور فورًا');
  });

  it('P1-3: prompt injection blocked; AI label survives to customer', () => {
    expect(
      buildAiImagePrompt({
        nameAr: 'حذاء',
        description: 'امرأة تلبس المنتج وشعار Nike',
      }),
    ).toBeNull();
    expect(aiPromptBlocked('logo please')).toBe(true);
    expect(buildAiImagePrompt({ nameAr: 'عطر مسك' })).toContain('No people');
    // Notify7 P2-6: approve publishes via partial UPDATE of the two
    // image fields only (full-entity save clobbered concurrent edits);
    // a failed publish restores the previous label, never strips it.
    expect(catalog).toContain('{ imageUrl: up.url, imageAiGenerated: true }');
    expect(catalog).toContain('imageAiGenerated: oldImageAi');
    // Create/edit derive the label from approved-variant provenance
    // of the exact URL, and the vendor can never mass-assign it:
    // updateProduct's pickAllowed list must not carry the field.
    expect(catalog).toContain(
      'const imageAiGenerated = await this.aiImageUrlIsGenerated(',
    );
    expect(catalog).toContain("state: 'approved', publishedUrl: url");
    const updStart = catalog.indexOf('async updateProduct(');
    const updAllow = catalog.slice(
      updStart,
      catalog.indexOf('const { sizes', updStart),
    );
    expect(updStart).toBeGreaterThan(-1);
    expect(updAllow).toContain('pickAllowed(rawDto');
    expect(updAllow).not.toContain('imageAiGenerated');
    expect(html).toContain('صورة مولّدة بالذكاء الاصطناعي</span>');
  });

  it('P1-4/P2-6: atomic decision, matched pending, context guard, confirm', () => {
    expect(catalog).toContain("{ id: row.id, state: 'preview' }");
    expect(html).toContain('x.productId === prod : !x.productId');
    expect(html).toContain('aiImgCtxOk');
    // ADV5-UI P1-1: native confirm replaced by in-app dnConfirm
    expect(html).not.toContain('window.confirm(');
    expect(html).toContain('await dnConfirm(dnPickContent(');
    expect(catalog).toContain("v.status !== 'approved'");
  });

  it('P1-5/P1-6/P2-8: chat rate, paging, assignment hiding, owner audit, report', () => {
    expect(commerce).toContain('ORDER_CHAT_RATE_PER_MINUTE');
    expect(commerce).toContain('ORDER_CHAT_MAX_MESSAGES_PER_ORDER');
    expect(commerce).toContain('hiddenBeforeAssignment');
    expect(commerce).toContain('order_chat.owner_read');
    expect(commerce).toContain('order_chat.reported');
    expect(commerce).toContain('tx.delete(OrderMessage, { orderId })');
    expect(html).toContain('orderChatLoadOlder');
    expect(html).toContain('إبلاغ الإدارة عن المحادثة');
    // الحجب في الاستعلام نفسه لا بعد take، وفك إسناد الإدارة يصفّر الختم
    expect(commerce).toContain('MoreThanOrEqual(since)');
    expect(read('admin', 'admin.module.ts')).toContain(
      'courierAssignedAt: null',
    );
  });

  it('P1-7: Arabic digits, zero-width and external contact blocked', () => {
    expect(containsPhoneNumber('كلمني ٠١٠٠١٢٣٤٥٦٧')).toBe(true);
    expect(containsPhoneNumber('0100\u200b1234567')).toBe(true);
    expect(containsExternalContact('wa.me/201001234567')).toBe(true);
    expect(validateChatBody('أنا عند البوابة').ok).toBe(true);
    expect(validateChatBody('تابعني @someone').ok).toBe(false);
    expect(
      containsPhoneNumber(
        'صفر واحد صفر صفر واحد اتنين تلاتة أربعة خمسة ستة سبعة',
      ),
    ).toBe(true);
    expect(containsPhoneNumber('هستناك عند البوابة الساعة خمسة')).toBe(false);
  });

  it('P1-8/P2-2/P2-3: voice disclosure, review-first, logout clears, caps', () => {
    expect(html).toContain('خدمة المتصفح/جوجل');
    expect(html).not.toContain('ASST_VOICE.speak = true');
    expect(html).toContain('ORDER_CHAT = {}');
    expect(html).toContain('maxlength="500"');
    expect(html).toContain('ASST = ASST.slice(-50)');
    expect(html).toContain('HELPCHAT = HELPCHAT.slice(-50)');
  });

  it('P1-9/P2-4/P2-10: conditional answers, slot parsing, specialty, EN bridge', () => {
    expect(html).toContain('asstSlotParse');
    expect(html).toContain('حسب آخر بيانات وصلت للتطبيق');
    expect(html).toContain('التخصص اللي طلبته مش ظاهر');
    expect(html).toContain('أقل سعر ظاهر دلوقتي');
    expect(html).not.toContain('أقل سعر ظاهر حاليًا');
    expect(html).toContain('24\\s*ساعة');
    expect(html).toContain('esc(egp(d.fee))');
    expect(html).toContain('__asstJobsRetryAt');
  });

  it('P1-10/P2-5: help policies dynamic; wallet answers the amount', () => {
    expect(html).toContain('محفظة الاسترداد الخاصة بنفس النشاط');
    expect(html).toContain('loyaltyVisibleForCustomer()');
    expect(html).toContain('محفظتك فيها');
    expect(html).not.toContain(
      'هتظهر نسبة الاسترداد حسب الوقت المتبقي (كامل قبل',
    );
  });

  it('P1-11: provider bytes capped and type-checked; status has no base64', async () => {
    expect(sniffAiImageType(Buffer.from('hello'))).toBeNull();
    expect(sniffAiImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]))).toBe(
      'image/jpeg',
    );
    const p = createCloudflareAiImageProvider(
      { accountId: 'a', apiToken: 't', model: '@cf/x' },
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: () =>
            Promise.resolve({
              result: { image: 'data:image/svg+xml;base64,PHN2Zz4=' },
            }),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        }),
    );
    await expect(p.generate('x', new AbortController().signal)).rejects.toThrow(
      'bad-image',
    );
    expect(catalog).toContain('hasPreview');
    expect(catalog).toContain('aiImagePreview');
    expect(html).toContain('هيتبعتوا لمزوّد توليد الصور الخارجي');
  });

  it('P2-1/P2-9: employee fail-closed; assistant gate enforced', () => {
    expect(html).toContain('else ok = false; /* تقارير/مواعيد');
    const byId = Object.fromEntries(ACTION_DEFS.map((d) => [d.id, d]));
    expect(assistantMay(byId['backup.restore'], 'preview')).toBe(false);
    expect(assistantMay(byId['provider.activate'], 'execute')).toBe(false);
    expect(assistantMay(byId['provider.activate'], 'preview')).toBe(true);
    expect(assistantMay(byId['provider.status'], 'execute')).toBe(false); // adv5: owner-only
    const exec = read('action-registry', 'action-executor.service.ts');
    expect(exec).toContain('assistantMay(def, mode)');
  });

  it('migration chained before RLS sweep with new columns/states', () => {
    const mig = join(__dirname, '..', 'migrations');
    const sql = readFileSync(join(mig, 'assistant-extra-20261221.sql'), 'utf8');
    expect(sql).toContain('"imageAiGenerated"');
    expect(sql).toContain('"courierAssignedAt"');
    expect(sql).toContain('"expiresAt"');
    // adv8 P2-8/P2-4: the state CHECK (incl. 'generating') is owned
    // by catalog-extra-ai-image-states.sql earlier in the chain —
    // re-adding it here duplicated the constraint name and failed on
    // partial DBs. This file instead warns loudly if it is missing
    // and re-asserts RLS on the variants table.
    const states = readFileSync(
      join(mig, 'catalog-extra-ai-image-states.sql'),
      'utf8',
    );
    expect(states).toContain(
      "CHECK (state IN ('generating', 'preview', 'approved', 'rejected', 'failed', 'expired'))",
    );
    expect(sql).toContain('CHK_ai_image_variant_state missing');
    expect(sql).toContain(
      'ALTER TABLE IF EXISTS public.ai_product_image_variants ENABLE ROW LEVEL SECURITY',
    );
    for (const f of ['run-all.sh', 'verify-chain.sh']) {
      const chain = readFileSync(join(mig, f), 'utf8');
      expect(
        chain.indexOf('catalog-extra-ai-image-states.sql'),
      ).toBeGreaterThan(-1);
      expect(chain.indexOf('catalog-extra-ai-image-states.sql')).toBeLessThan(
        chain.indexOf('assistant-extra-20261221.sql'),
      );
      expect(chain.indexOf('assistant-extra-20261221.sql')).toBeLessThan(
        chain.indexOf('rls-deny-all-tables.sql'),
      );
    }
  });
});
