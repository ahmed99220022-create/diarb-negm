// Adversarial assistant/AI audit 2026-12-22 (stage7 a35370ee).
// Synthetic only. Each case failed before its fix.
import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';
import { aiPromptBlocked, buildAiImagePrompt } from './ai-product-image';
import {
  ActionDef,
  assistantMay,
  validateActionDef,
} from './action-registry/action-registry';

const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
const html = read('..', '..', 'frontend', 'index.html');
const catalog = read('catalog', 'catalog.module.ts');
// Assistant answer region only (guide + data branches + jobs answer).
const asstStart = html.indexOf('function asstFieldBiz()');
const asstEnd = html.indexOf('/* ================= Phase 8 helpers');
const asstRegion = html.slice(asstStart, asstEnd);
const jobsStart = html.indexOf('function asstJobsAnswer()');
const jobsRegion = html.slice(jobsStart, jobsStart + 1600);

describe('assistant/AI adversarial 2026-12-22', () => {
  it('P1 prompt filter: person synonyms/plurals/suffixes/homoglyphs blocked', () => {
    for (const s of [
      'المرأة', // ال + مرأة (list had امرأة only)
      'رجلًا يحمل المنتج', // tanwin accusative
      'بناتهم', // possessive suffix
      'فتيات',
      'زوجة',
      'عائلة',
      'mother holding the product',
      'females',
      'babies',
      'teenager',
      'bride and groom',
      'wom\u0430n', // Cyrillic а homoglyph
      '\uFF57\uFF4F\uFF4D\uFF41\uFF4E', // fullwidth woman
      'wo\u200bman', // zero-width inside the word
    ]) {
      expect(aiPromptBlocked(s)).toBe(true);
    }
    expect(
      buildAiImagePrompt({ nameAr: 'عطر', description: 'mother' }),
    ).toBeNull();
    // Legit product words stay allowed.
    for (const s of [
      'عطر مسك',
      'ست قطع',
      'كريم وجه',
      'أم علي',
      'standing desk',
      'hand cream',
    ]) {
      expect(aiPromptBlocked(s)).toBe(false);
    }
  });

  it('P1 assistant data answers use the public gate, not bare active', () => {
    expect(html).toContain('function asstBizPublic(b)');
    // No assistant data branch may filter on .active alone any more:
    // pending/rejected activities and disabled sections must not leak
    // to guests/customers through the assistant (search already gates).
    expect(asstRegion).not.toMatch(/\.active(?![\w])/);
    expect(asstRegion).toContain('asstBizPublic');
    expect(jobsRegion).toContain('asstBizPublic');
  });

  it('assistant reviewStatus gate is fail-closed (absent/unknown hidden)', () => {
    const line = (re: RegExp) => {
      const m = html.match(re);
      if (!m) throw new Error(`missing ${re}`);
      return m[0];
    };
    // Extracted frontend gates run in an isolated vm context (only the
    // named helpers are in scope), not via the Function constructor.
    const { asstBizPublic, asstProdPublic } = runInNewContext(
      `${line(/function asstBizPublic\(b\)\{[^\n]*/)}
       ${line(/function asstProdPublic\(p\)\{[^\n]*/)}
       ({ asstBizPublic, asstProdPublic });`,
      {
        catOf: () => ({ enabled: true }),
        prodVisible: (p: Record<string, unknown>) =>
          p.active !== false &&
          p.reviewStatus !== 'pending' &&
          p.reviewStatus !== 'rejected',
      },
    ) as unknown as {
      asstBizPublic: (b: Record<string, unknown>) => boolean;
      asstProdPublic: (p: Record<string, unknown>) => boolean;
    };
    for (const reviewStatus of [
      undefined,
      null,
      '',
      'pending',
      'rejected',
      'stopped',
      'banned',
      'APPROVED',
      'garbage',
      0,
      false,
    ]) {
      expect(asstBizPublic({ active: true, reviewStatus })).toBe(false);
      expect(asstProdPublic({ active: true, reviewStatus })).toBe(false);
    }
    // Legitimate producers all set explicit 'approved'.
    expect(asstBizPublic({ active: true, reviewStatus: 'approved' })).toBe(
      true,
    );
    expect(asstProdPublic({ active: true, reviewStatus: 'approved' })).toBe(
      true,
    );
    expect(asstBizPublic({ active: false, reviewStatus: 'approved' })).toBe(
      false,
    );
    expect(asstProdPublic({ active: false, reviewStatus: 'approved' })).toBe(
      false,
    );
  });

  it('P2 money actions: assistant never executes, definition-time too', () => {
    const moneyLow: ActionDef = {
      id: 'wallet.adjust',
      titleAr: 'تعديل محفظة',
      titleEn: 'Adjust wallet',
      domain: 'money',
      risk: 'low',
      actor: 'permission',
      permission: 'wallet.adjust',
      stepUp: false,
      confirm: 'click',
      preview: false,
      reversible: 'compensating',
      idempotent: false,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      audit: { action: 'action.wallet.adjust', redact: [] },
      assistant: 'execute',
      handler: 'wallet.adjust',
    };
    expect(() => validateActionDef(moneyLow)).toThrow(/assistant/);
    // Even a cast-smuggled def cannot execute via assistantMay.
    expect(assistantMay(moneyLow, 'execute')).toBe(false);
    expect(
      assistantMay(
        { ...moneyLow, domain: 'data', risk: 'destructive' },
        'execute',
      ),
    ).toBe(false);
    expect(
      assistantMay({ ...moneyLow, domain: 'data', risk: 'high' }, 'execute'),
    ).toBe(false);
    // Non-money low execute remains possible; money propose stays possible.
    expect(assistantMay({ ...moneyLow, domain: 'content' }, 'execute')).toBe(
      true,
    );
    expect(
      assistantMay(
        { ...moneyLow, assistant: 'execute-with-approval' },
        'preview',
      ),
    ).toBe(true);
    expect(
      assistantMay(
        { ...moneyLow, assistant: 'execute-with-approval' },
        'execute',
      ),
    ).toBe(false);
  });

  it('P2 attestation details follow DB authority, not the JWT hint', () => {
    const status = catalog.slice(
      catalog.indexOf('async aiImageStatus('),
      catalog.indexOf('async aiImagePreview('),
    );
    expect(status).not.toContain('...(isAdmin');
    expect(status).toContain("level === 'admin'");
  });

  it('P2 approve authorises before revealing governance/attestation state', () => {
    const approve = catalog.slice(
      catalog.indexOf('async approveAiProductImage('),
      catalog.indexOf('async cancelAiProductImage('),
    );
    const authAt = approve.indexOf('aiImageVariantForDecision(');
    const govAt = approve.indexOf('aiImageAttestationGovernance(');
    expect(authAt).toBeGreaterThan(-1);
    expect(govAt).toBeGreaterThan(authAt);
  });
});
