import * as fs from 'fs';
import * as path from 'path';
const html = fs.readFileSync(
  path.join(__dirname, '../../frontend/index.html'),
  'utf8',
);
describe('floating search/assistant overlap', () => {
  it('reserves safe-area clearance globally', () => {
    expect(html).toContain(
      '--dn-fab-clearance:calc(86px + env(safe-area-inset-bottom,0px))',
    );
    expect(html).toContain(
      '--dn-fab-clearance:calc(92px + env(safe-area-inset-bottom,0px))',
    );
    expect(html).toContain('#app{padding-bottom:var(--dn-fab-clearance)}');
    expect(html).toContain('scroll-padding-bottom:var(--dn-fab-clearance)');
    expect(html).toContain(
      'footer.site{padding-bottom:var(--dn-fab-clearance)}',
    );
    expect(html).toContain('.sheet{padding-bottom:var(--dn-fab-clearance)}');
  });
  it('fab is labelled pill on desktop, 52px icon on mobile, safe-area inset, toast does not cover it', () => {
    // Desktop: labelled pill (48px min height) above the safe-area inset.
    // <=900px (7453246 truncation fix): 52px circular icon-only button so
    // it never truncates/overlaps content; the aria-label keeps it named.
    const base = html.match(/\.asst-fab\{position:fixed;[^}]*\}/)?.[0] ?? '';
    expect(base).toContain('bottom:var(--dn-fab-bottom)');
    expect(base).toContain('min-height:48px');
    expect(html).toContain(
      '@media (max-width:900px){\n    .asst-fab{width:52px;height:52px;min-height:52px;padding:0;border-radius:50%}',
    );
    expect(html).toContain("fab.setAttribute('aria-label'");
    expect(html).not.toContain(
      'position:fixed;bottom:0;left:0;right:0;z-index:99998',
    );
  });
  it('toasts inline in page flow; fixed only above an open sheet (U-01)', () => {
    // toast zone sits in flow between header and main, before #app
    const zone = html.indexOf('id="toastZone"');
    const main = html.indexOf('<main class="wrap" id="app"');
    expect(zone).toBeGreaterThan(-1);
    expect(zone).toBeLessThan(main);
    expect(html).toMatch(/\.toast-zone\{position:static;/);
    // Exactly two .toast-zone{ rules: the static base above and the
    // single page-open lift (U-01, 04a017e7) that keeps toasts
    // visible above the sheet overlay (z 420 > overlay 260) only
    // while a sheet is open. No unscoped fixed/absolute toast rule,
    // and the lift is pinned in full so it cannot silently widen.
    expect((html.match(/\.toast-zone\{/g) || []).length).toBe(2);
    expect(html).toContain(
      'body.page-open .toast-zone{position:fixed;z-index:420;inset-inline:16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));max-width:620px;margin-inline:auto;padding:0}',
    );
    expect(html).not.toMatch(
      /(?<!page-open )\.toast-zone\{[^}]*(position:fixed|position:absolute)/,
    );
    expect(html).toContain('.toast-zone:empty{display:none}');
    // stale/offline/queue/api banners also inline, appended to the banner zone
    expect(html).not.toContain('position:fixed;bottom:var(--dn-fab-clearance)');
    expect(html).not.toContain(
      'position:fixed;top:0;left:0;right:0;z-index:99999',
    );
    expect(
      html.split("dnInlineBannerZone') || document.body").length - 1,
    ).toBeGreaterThanOrEqual(4);
  });
  it('mobile fab sits in a reserved opaque dock, never floating over section cards', () => {
    expect(html).toContain(
      '--dn-fab-bottom:calc(12px + env(safe-area-inset-bottom,0px))',
    );
    expect(html).toMatch(
      /body::after\{content:"";position:fixed;left:0;right:0;bottom:0;height:calc\(76px \+ env\(safe-area-inset-bottom,0px\)\);background:var\(--surface\)[^}]*z-index:249/,
    );
    expect(html).not.toContain('--dn-fab-bottom:calc(84px');
    // Label hidden ONLY inside the <=900px icon-only rule (7453246),
    // exactly once — the desktop pill keeps its visible label.
    expect(
      html.split('.asst-fab .asst-fab-label{display:none}').length - 1,
    ).toBe(1);
    expect(html).toContain(
      '@media (max-width:900px){\n    .asst-fab{width:52px;height:52px;min-height:52px;padding:0;border-radius:50%}\n    .asst-fab .asst-fab-label{display:none}',
    );
  });
  it('GPS toast is dismissible, deduped and height-capped above the dock', () => {
    expect(html).toContain("'gps-denied'");
    expect(html).toContain('data-toast-key');
    expect(html).toContain('while(z.children.length >= 3)');
    expect(html).toContain('clearTimeout(timer)');
  });
  it('GPS denied is an inline banner in page flow, pushing content, never an overlay', () => {
    // banner zone sits in flow between header and main, before #app
    const zone = html.indexOf('id="dnInlineBannerZone"');
    const main = html.indexOf('<main class="wrap" id="app"');
    expect(zone).toBeGreaterThan(-1);
    expect(zone).toBeLessThan(main);
    // static positioning only — no fixed/absolute overlay
    expect(html).toMatch(/\.dn-inline-banner\{position:static;/);
    expect(html).not.toMatch(
      /\.dn-inline-banner\{[^}]*(position:fixed|position:absolute)/,
    );
    // GPS call site uses the inline banner, not the floating toast
    expect(html).toContain("dnInlineBanner('الموقع (GPS) مرفوض");
    expect(html).not.toContain("toastSticky('الموقع (GPS) مرفوض");
    // deduped by key and dismissible
    expect(html).toContain('data-banner-key');
    expect(html).toMatch(
      /function dnInlineBanner\(msg, key\)\{[\s\S]*?x\.onclick = function\(\)\{ try\{ d\.remove\(\); \}/,
    );
  });
  it('product detail fills desktop width in two columns, mobile stays single column', () => {
    expect(html).toContain(
      "'<div class=\"dn-product-detail\">' + prodCard(p, true) + '</div>'",
    );
    expect(html).not.toContain(
      '\'<div style="max-width:560px">\' + prodCard(p, true)',
    );
    expect(html).toContain('.dn-product-detail{max-width:560px}');
    expect(html).toMatch(
      /@media \(min-width:900px\)\{[\s\S]*?\.dn-product-detail\{max-width:none\}[\s\S]*?\.dn-product-detail \.prod-card\{flex-direction:row/,
    );
    expect(html).toContain(
      '.dn-product-detail .prod-img{flex:0 0 44%;width:44%',
    );
  });
  it('VEN-036 support ticket form reserves assistant clearance at its bottom', () => {
    // the help-centre ticket form (not every form-card) carries the class
    expect(html).toContain(
      '\'<section class="card form-card dn-support-ticket-form"><div class="form-grid">\'',
    );
    // reserved bottom clearance = fab height+offset+gap (86px desktop /
    // 92px mobile dock via the same var), so the details field and the
    // submit button stay fully above the floating assistant at the end
    // of the form scroll; scroll-margin keeps anchor/focus landings clear
    expect(html).toContain(
      '.dn-support-ticket-form{padding-bottom:var(--dn-fab-clearance);scroll-margin-bottom:var(--dn-fab-clearance)}',
    );
  });
  it('batch17/18 REVISE: global clearance, modal hides assistant, auth fills desktop', () => {
    // CUS-097/099/105/107/112/118: last page element + tagged cards
    // reserve fab/dock clearance inside, so last card/button/field
    // clears the floating assistant at scroll end (ar/en, both sizes)
    expect(html).toContain(
      '.dn-fab-clearance-card{padding-bottom:var(--dn-fab-clearance) !important;scroll-margin-bottom:var(--dn-fab-clearance)}',
    );
    expect(html).toContain(
      '#app>*:last-child{padding-bottom:var(--dn-fab-clearance) !important}',
    );
    // provider/restaurant info card, onboarding steps 1+3, business gate
    expect(html).toContain(
      '\'<section class="card dn-fab-clearance-card" style="overflow:hidden">\'',
    );
    expect(html).toContain(
      'card form-card dn-fab-clearance-card"><h3 style="margin:0 0 12px">1 — بيانات النشاط',
    );
    expect(html).toContain(
      'card form-card dn-fab-clearance-card"><h3 style="margin:0 0 4px">3 — طرق الدفع',
    );
    expect(html).toContain(
      'card dn-fab-clearance-card" style="margin-top:16px;padding:18px"><b style="font-size:1.08rem">عندك نشاط تجاري في ',
    );
    // any open modal (login/register/verify/order detail): assistant
    // fab + mobile dock hidden entirely, never over fields/buttons
    expect(html).toContain('body.page-open .asst-fab{display:none !important}');
    expect(html).toContain('body.page-open::after{display:none !important}');
    // CUS-103/104: auth sheet widens to content width on desktop with
    // two-column fields; mobile stays one column
    expect(html).toContain(
      '@media (min-width:900px){.sheet:has(>.dn-auth-form){max-width:1180px}.dn-auth-form .dn-auth-grid{grid-template-columns:1fr 1fr;gap:14px 18px}}',
    );
    expect(html).toContain(
      '.dn-auth-form .dn-auth-grid{display:grid;grid-template-columns:1fr;gap:12px}',
    );
    expect(html.split('class="dn-auth-form"').length - 1).toBe(4); // + forgot-password (ADM/CUS-014)
    expect(html.split('class="dn-auth-grid"').length - 1).toBe(3);
  });
  it('ADM-008 fee preview reserves mobile assistant clearance', () => {
    expect(html).toContain(
      '.dn-fee-preview{padding-bottom:var(--dn-fab-clearance);scroll-margin-bottom:var(--dn-fab-clearance)}',
    );
    expect(html).toContain(
      'class="dn-fee-preview" style="display:none;flex-basis:100%"',
    );
  });
  it('emergency absence pair fills desktop width, one column on mobile', () => {
    // EN desktop REVISE: .form-grid auto-fill confined the absence
    // from/to datetime fields to the first two ~210px tracks, clipping
    // the value and leaving the rest of the content width empty.
    // .dn-pair-grid: two equal minmax(0,1fr) columns >=700px, one
    // column below; used by the absence pair, extra-slot date/time
    // and regroup date/time pairs (emergency recovery 2026-12-16).
    expect(html).toContain(
      '.dn-pair-grid{display:grid;grid-template-columns:1fr;gap:12px}',
    );
    expect(html).toContain(
      '@media (min-width:700px){.dn-pair-grid{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px 18px}}',
    );
    expect(html).toContain(
      '\'<div class="dn-pair-grid"><div class="field"><label for="ra-from">',
    );
    expect(html).toContain(
      '\'<div class="dn-pair-grid"><div class="field"><label for="ra-extra-date">',
    );
    expect(html).toContain(
      '\'<div class="dn-pair-grid"><div class="field"><label for="ra-regroup-source-date">',
    );
    expect(html).not.toContain(
      '\'<div class="form-grid"><div class="field"><label for="ra-from">',
    );
  });
});
