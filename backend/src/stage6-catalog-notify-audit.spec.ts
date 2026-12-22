// Stage6 independent audit (catalog/classifieds/notify/i18n) —
// synthetic only. Each test pins a defect found on bfc02270.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  isValidReceiptRef,
  normalizeReceiptRef,
} from './receipt-antifraud';
import { assertPaymentReferenceFree } from './payment-reference';
import { maskPrivateForPush } from './push/private-mask';

const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');

describe('receipt dedupe — every digit script', () => {
  it('supplementary-plane Nd digits fold to the ASCII reference', () => {
    // Osmanya, Brahmi, Adlam, segmented, Hanifi Rohingya, Kawi,
    // Nag Mundari, Nyiakeng, Wancho, Mro, Tangsa, Pahawh Hmong.
    const zeros = [
      0x104a0, 0x11066, 0x1e950, 0x1fbf0, 0x10d30, 0x11f50, 0x1e4f0,
      0x1e140, 0x1e2f0, 0x16a60, 0x16ac0, 0x16b50, 0x11136, 0x11450,
      0x11650, 0x11730, 0x118e0, 0x11950, 0x11c50, 0x11d50, 0x11da0,
    ];
    for (const zero of zeros) {
      const ref = [1, 2, 3, 4, 5, 6]
        .map((d) => String.fromCodePoint(zero + d))
        .join('');
      expect(normalizeReceiptRef(ref)).toBe('123456');
      expect(isValidReceiptRef(ref)).toBe(true);
    }
  });

  it('legacy NULL-norm payment/subscription rows still dedupe (JS-verified)', async () => {
    const legacyPayment = {
      id: 'p1',
      kind: 'order',
      orderId: 'o1',
      bookingId: null,
      adId: null,
      method: 'instapay',
      status: 'confirmed',
      userId: 'other',
      receiptNumber: '١٢٣٤٥٦',
      receiptNumberNorm: null,
    };
    const legacySub = {
      id: 's1',
      vendorId: 'v1',
      kind: 'subscription',
      method: 'instapay',
      status: 'confirmed',
      submittedBy: 'other',
      receiptNumber: '123456',
      receiptNumberNorm: null,
    };
    const repoFor = (rows: unknown[]) => ({
      find: async () => [],
      createQueryBuilder: () => {
        const qb: Record<string, unknown> = {};
        qb.where = () => qb;
        qb.andWhere = () => qb;
        qb.select = () => qb;
        qb.getMany = async () => rows;
        return qb;
      },
    });
    const manager = {
      getRepository: (e: { name?: string }) =>
        e?.name === 'SubscriptionPaymentReceipt'
          ? repoFor([legacySub])
          : repoFor([legacyPayment]),
    } as never;
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'instapay',
        receiptNumber: '123456',
        submitterId: 'me',
        tables: ['payment'],
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'instapay',
        receiptNumber: '123456',
        submitterId: 'me',
        tables: ['subscription'],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('boot norm-heal covers NULL norms and ad_campaigns', () => {
    // Heal SQL extracted to payment-reference.ts (2026-12-22) so
    // the exact code is provable on real PG
    // (test/stage6-catnotify-proof.e2e-spec.ts); main.ts wires it
    // behind the boot-leader gate.
    const pay = src('payment-reference.ts');
    expect(pay).toContain("'ad_campaigns'");
    expect(pay).toContain('"receiptNumberNorm" IS NULL');
    const main = src('main.ts');
    expect(main).toContain('healReceiptNumberNorms(client as never');
  });
});

describe('push private mask — spelled / bare amounts', () => {
  it('masks spelled amounts after owing/salary labels, bare LE, digit+scale', () => {
    for (const s of [
      'عليك خمسة آلاف',
      'راتبك خمسة آلاف',
      'you owe five thousand',
      'المبلغ المستحق 5000 LE',
      'دفعت ٥ آلاف جنيه',
    ]) {
      const out = maskPrivateForPush(s);
      expect(out).not.toMatch(/خمسة|five thousand|5000|٥/);
    }
  });
});

describe('notify wiring pins', () => {
  it('push EN is both-or-original, never mixed-language', () => {
    const push = src('push/push.module.ts');
    expect(push).toContain('if (!titleEn || !bodyEn)');
  });
  it('whatsapp ops outcome is result-based on both dispatch paths', () => {
    const push = src('push/push.module.ts');
    expect(push).not.toContain(
      ".then(() => recordOpsOutcome('whatsapp', true))",
    );
    const wa = src('whatsapp/whatsapp.module.ts');
    expect(wa).toContain("recordOpsOutcome('whatsapp'");
    // OFF/settings-read failure must not write a durable failed metric.
    expect(wa).toContain('channelLive');
  });
});

describe('AI label / governance pins', () => {
  it('approved AI url is labelled for any vendor copy; revocation clears every copy', () => {
    const catalog = src('catalog/catalog.module.ts');
    const fn = catalog.slice(
      catalog.indexOf('private async aiImageUrlIsGenerated'),
      catalog.indexOf('private async aiImageUrlIsGenerated') + 700,
    );
    expect(fn).not.toContain('vendorId, state');
    expect(catalog).toContain(
      'stage6-audit: revoke every product copy',
    );
    expect(catalog).toContain('p.imageUrl !== oldImageUrl');
  });
});

describe('Excel undo snapshot pins', () => {
  it('snapshot + edited-check cover description and other editable fields', () => {
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain('description: prod.description ?? null');
    expect(catalog).toContain('snap.description');
  });
});

describe('stale translation preservation pins', () => {
  it('subscriber can persist + keep a preserved stale manual twin', () => {
    const sub = src('content-i18n.subscriber.ts');
    expect(sub).toContain('manual_translation_preserved_stale');
  });
});
