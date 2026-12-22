// properNameOnly follow-up (2026-12-22): compound gate/translator
// consistency. The gate tokenised «كريم-مرطب» as two known words
// (complete) while the translator stored transliteration gibberish
// (Krym-mrtb) as the English twin; «كريم_مرطب»/«كريم.مرطب» and
// «fresh_cream» were incomplete although every part is known, and
// «fresh-cream» stored the English compound itself as the Arabic
// twin. A compound must behave exactly like its spaced form in
// BOTH gate and translator, in both directions, without weakening
// @mention/#hashtag/brand/apostrophe exemptions and without
// deciding the pending short-unknown-Arabic question (أ-د): an
// unmarked unknown part still blocks, original + label downstream.
import {
  assessTranslationQuality,
  bilingualPair,
  translateArToEn,
  translateEnToAr,
} from './content-i18n';
import { prepareNotification } from './notification-copy';
import { errorMessageEn } from './http-exception-filter';
import {
  attemptLocalTranslation,
  resolveTranslationDisplay,
} from './translation-lifecycle';
import { PushService } from './push/push.module';
import { WhatsappService } from './whatsapp/whatsapp.module';

describe('compound AR: gate and translator agree', () => {
  it.each([
    ['كريم-مرطب', 'Moisturizing Cream'],
    ['كريم_مرطب', 'Moisturizing Cream'],
    ['كريم.مرطب', 'Moisturizing Cream'],
    ['جبنة-رومي', 'Rumi Cheese'],
    ['جبنة_رومي', 'Rumi Cheese'],
    ['زيت-زيتون', 'Olive Oil'],
    ['فراخ_مشوية', 'Grilled Chicken'],
    ['كريم-500', 'Cream 500'],
    ['500-كريم', '500 Cream'],
  ])('%s -> %s', (src, en) => {
    expect(assessTranslationQuality(src, 'en').complete).toBe(true);
    expect(bilingualPair(src, null)).toEqual({ ar: src, en });
    expect(translateArToEn(src)).toBe(en);
  });
  it('ranges and decimals are not compounds', () => {
    expect(translateArToEn('كريم 500-600')).toBe('Cream 500-600');
    expect(translateArToEn('كريم 1.5')).toBe('Cream 1.5');
  });
  it('unknown part still blocks (decision أ-د untouched)', () => {
    for (const src of [
      'زعبوطي-فلنكاتي',
      'زعبوطي_فلنكاتي',
      'كريم-زعبوطي',
      'كريم_زعبوطي',
      'محمد الشاذلي',
      'ديرب نجم',
    ]) {
      expect(assessTranslationQuality(src, 'en').complete).toBe(false);
      expect(bilingualPair(src, null).en).toBe('');
    }
  });
  it('@mention/#hashtag survive a compound verbatim', () => {
    expect(bilingualPair('كريم-مرطب @زعبوطي #كريم', null).en).toBe(
      'Moisturizing Cream @زعبوطي #كريم',
    );
    expect(bilingualPair('كريم_مرطب @zorbax', null).en).toBe(
      'Moisturizing Cream @zorbax',
    );
  });
});

describe('compound EN: gate and translator agree', () => {
  it.each([
    ['fresh-cream', 'طازج-كريم'],
    ['fresh_cream', 'طازج_كريم'],
    ['fresh.cream', 'طازج.كريم'],
    ['cream-500', 'كريم-500'],
    ['500-cream', '500-كريم'],
  ])('%s -> %s', (src, ar) => {
    expect(assessTranslationQuality(src, 'ar').complete).toBe(true);
    expect(bilingualPair(src, null)).toEqual({ ar, en: src });
    expect(translateEnToAr(src)).toBe(ar);
  });
  it('brand parts stay verbatim, known parts translate', () => {
    expect(bilingualPair('iPhone-cream', null).ar).toBe('iPhone-كريم');
    expect(bilingualPair("O'Brien-cream", null).ar).toBe("O'Brien-كريم");
    expect(bilingualPair('H&M-cream', null).ar).toBe('H&M-كريم');
    expect(bilingualPair('Coca_Cola', null).ar).toBe('Coca_كولا');
    expect(bilingualPair('Zorbax-cream', null).ar).toBe('Zorbax-كريم');
  });
  it('unmarked lowercase unknown part still blocks', () => {
    for (const src of [
      'fresh-zorbax',
      'fresh_zorbax',
      'zorbax-cream',
      'ahmed nagah farag',
    ]) {
      expect(assessTranslationQuality(src, 'ar').complete).toBe(false);
      expect(bilingualPair(src, null).ar).toBe('');
    }
  });
  it('sugar_free keeps the -free meaning, safety underscore seen', () => {
    expect(bilingualPair('sugar_free cream', null).ar).toContain(
      'خالٍ من السكر',
    );
    expect(
      assessTranslationQuality(
        'fresh cream do_not_take zorbax cream fresh cream fresh',
        'ar',
      ).complete,
    ).toBe(false);
  });
  it('@mention/#hashtag survive an EN compound verbatim', () => {
    expect(bilingualPair('@zorbax fresh-cream', null).ar).toContain(
      '@zorbax',
    );
    expect(bilingualPair('#zorbax fresh_cream', null).ar).toContain(
      '#zorbax',
    );
  });
});

describe('callers: original+label on incomplete, real twin on complete', () => {
  it('notification-copy', () => {
    const ok = prepareNotification('u1', 'order', 'كريم-مرطب', 'كريم_مرطب');
    expect(ok.titleEn).toBe('Moisturizing Cream');
    expect(ok.bodyEn).toBe('Moisturizing Cream');
    const bad = prepareNotification('u1', 'order', 'زعبوطي-فلنكاتي', 'كريم');
    expect(bad.titleAr).toBe('زعبوطي-فلنكاتي');
    expect(bad.titleEn).toBe('');
  });
  it('http-exception-filter errorMessageEn', () => {
    expect(errorMessageEn('كريم-مرطب')).toBe('Moisturizing Cream');
    expect(errorMessageEn('زعبوطي-فلنكاتي')).toBe('');
  });
  it('translation-lifecycle: completed twin vs failed+original label', () => {
    const ok = attemptLocalTranslation({
      entityTable: 'products',
      field: 'nameEn',
      sourceText: 'كريم_مرطب',
      sourceLang: 'ar',
      targetLang: 'en',
    });
    expect(ok.status).toBe('completed');
    expect(ok.translatedText).toBe('Moisturizing Cream');
    const bad = attemptLocalTranslation({
      entityTable: 'products',
      field: 'nameEn',
      sourceText: 'زعبوطي-فلنكاتي',
      sourceLang: 'ar',
      targetLang: 'en',
    });
    expect(bad.status).toBe('failed');
    expect(bad.failureReason).toBe('incomplete_translation_unknown_words');
    const shown = resolveTranslationDisplay(bad, 'original');
    expect(shown.shownAs).toBe('original');
    expect(shown.text).toBe('زعبوطي-فلنكاتي');
    expect(shown.label).toBe('(Original in Arabic)');
  });
  it('push localizePayload (no send): EN twin or both-original', async () => {
    const svc = Object.assign(Object.create(PushService.prototype), {
      langInflight: new Map(),
      subs: {},
    }) as unknown as {
      localizePayload: (
        userId: string,
        payload: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    };
    const ok = await svc.localizePayload('u1', {
      title: 'كريم-مرطب',
      body: 'كريم_مرطب',
      lang: 'en',
    });
    expect(ok).toMatchObject({
      title: 'Moisturizing Cream',
      body: 'Moisturizing Cream',
      lang: 'en',
    });
    const bad = await svc.localizePayload('u1', {
      title: 'زعبوطي-فلنكاتي',
      body: 'كريم',
      lang: 'en',
    });
    expect(bad).toMatchObject({
      title: 'زعبوطي-فلنكاتي',
      body: 'كريم',
      lang: 'ar',
    });
  });
  it('whatsapp OFF: zero sender calls; stubbed-on: language branch', async () => {
    const sent: Array<{ params: string[]; lang: string }> = [];
    const config = {
      findOne: () => Promise.resolve(null),
    };
    const users = {
      findOne: () =>
        Promise.resolve({
          id: 'u1',
          status: 'active',
          statusExpiresAt: null,
          preferredLang: 'en',
          phone: '01000000000',
        }),
    };
    const svc = new WhatsappService(
      config as never,
      {} as never,
      users as never,
      {} as never,
      () => {
        sent.push({ params: [], lang: 'sender' });
        return Promise.resolve({ ok: true, status: 200 });
      },
    );
    const priv = svc as unknown as Record<string, unknown>;
    // OFF first: settings disabled => skip, sender never touched.
    priv.readSettings = () => Promise.resolve({ enabled: false });
    const off = await svc.sendNotification('u1', 'كريم-مرطب', 'كريم_مرطب');
    expect(off.skipped).toBe('disabled');
    expect(sent).toEqual([]);
    // Channel stubbed on with a capturing sendTemplate: no network,
    // no credentials — only the language branch is under proof.
    priv.readSettings = () => Promise.resolve({ enabled: true });
    priv.connected = () => true;
    priv.appSecretConfigured = () => true;
    priv.claimOnce = () => Promise.resolve('owner-token');
    priv.bumpCounter = () => Promise.resolve(1);
    priv.sendTemplate = (
      _to: string,
      _tpl: string,
      params: string[],
      lang: string,
    ) => {
      sent.push({ params, lang });
      return Promise.resolve({ ok: true });
    };
    const ok = await svc.sendNotification('u1', 'كريم-مرطب', 'كريم_مرطب', {
      idempotencyKey: 'pn-ok',
    });
    expect(ok.ok).toBe(true);
    expect(sent[sent.length - 1]).toEqual({
      params: ['Moisturizing Cream', 'Moisturizing Cream'],
      lang: 'en',
    });
    const bad = await svc.sendNotification('u1', 'زعبوطي-فلنكاتي', 'كريم', {
      idempotencyKey: 'pn-bad',
    });
    expect(bad.ok).toBe(true);
    expect(sent[sent.length - 1]).toEqual({
      params: ['زعبوطي-فلنكاتي', 'كريم'],
      lang: 'ar',
    });
  });
});
