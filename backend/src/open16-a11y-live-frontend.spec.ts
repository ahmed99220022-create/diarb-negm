// OPEN-16 (v6) — accessibility الحي P2×3 من accessibility-live-proof:
// (1) toast مخفي تمامًا تحت dnAsk من الرئيسية (بلا body.page-open)
// (2) زر إغلاق/تراجع toast غير قابل للوصول بـTab أثناء dnAsk
// (3) خلفية dnAsk غير inert وEsc يموت عند سرقة التركيز
// فحص ثابت + سلوك مستخرج من frontend/index.html، بلا DB/HTTP.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('OPEN16 a11y-live — toast above dnAsk, Tab reaches toast, inert+Esc survive focus theft', () => {
  it('(1) toast floats above the dnAsk overlay (z-500) whenever dnAsk is open, page-open or not', () => {
    const m = html.match(
      /body\.dn-ask-open \.toast-zone\{position:fixed;z-index:(\d+);/,
    );
    expect(m).toBeTruthy();
    expect(Number(m![1])).toBeGreaterThan(500);
    // dnAskNow raises the body class on open and drops it on finish.
    expect(html).toContain("document.body.classList.add('dn-ask-open')");
    expect(html).toContain("document.body.classList.remove('dn-ask-open')");
  });

  it('(2) dnAsk Tab trap includes toast focusables, like the sheet trap', () => {
    expect(html).toContain(
      "dnTrapTab(ev, dnFocusableIn(overlay.querySelector('.dn-ask-card')).concat(dnFocusableIn(document.getElementById('toastZone'))))",
    );
  });

  it('(3) background inert while dnAsk open; recomputed (not blindly cleared) on close', () => {
    expect(html).toContain('dnSetBackgroundInert(true)');
    const src = html.match(
      /function dnRefreshBackgroundInert\(\)\{[\s\S]*?\n\}/,
    )![0];
    // stage7 union: a11y2 selector form (overlay sets data-dn-ask=1)
    expect(src).toContain("document.querySelector('[data-dn-ask]')");
    const calls: boolean[] = [];
    const run = vm.compileFunction(`${src}; return dnRefreshBackgroundInert;`, [
      'document',
      'dnSetBackgroundInert',
    ]) as unknown as (
      doc: unknown,
      setInert: (on: boolean) => number,
    ) => () => void;
    const mkDoc = (ask: boolean) => ({
      getElementById: (id: string) =>
        id === 'splash'
          ? { classList: { contains: () => true } }
          : { innerHTML: '' },
      querySelector: () => (ask ? {} : null),
    });
    run(mkDoc(true), (on) => calls.push(on))();
    run(mkDoc(false), (on) => calls.push(on))();
    expect(calls).toEqual([true, false]);
  });

  it('(3) Esc/Tab handler is document-level capture, removed on finish — focus theft cannot kill it', () => {
    expect(html).toContain(
      "document.addEventListener('keydown', onDocKey, true)",
    );
    expect(html).toContain(
      "document.removeEventListener('keydown', onDocKey, true)",
    );
    // stage7 union: overlay keydown is Enter-only; Esc/Tab stay
    // on the document capture handler above.
    expect(html).toContain(
      "ev.key === 'Enter' && ev.target && ev.target.id === 'dn-ask-input'",
    );
  });
});
