import * as fs from 'fs'; import * as path from 'path';
const html = fs.readFileSync(path.join(__dirname,'../../frontend/index.html'),'utf8');
describe('floating search/assistant overlap',()=>{
  it('reserves safe-area clearance globally',()=>{
    expect(html).toContain('--dn-fab-clearance:calc(86px + env(safe-area-inset-bottom,0px))');
    expect(html).toContain('--dn-fab-clearance:calc(92px + env(safe-area-inset-bottom,0px))');
    expect(html).toContain('#app{padding-bottom:var(--dn-fab-clearance)}');
    expect(html).toContain('scroll-padding-bottom:var(--dn-fab-clearance)');
    expect(html).toContain('footer.site{padding-bottom:var(--dn-fab-clearance)}');
    expect(html).toContain('.sheet{padding-bottom:var(--dn-fab-clearance)}');
  });
  it('fab is 52px, safe-area inset, toast does not cover it',()=>{
    expect(html).toMatch(/\.asst-fab\{[^}]*bottom:var\(--dn-fab-bottom\)[^}]*min-height:52px/);
    expect(html).not.toContain('position:fixed;bottom:0;left:0;right:0;z-index:99998');
  });
  it('all toasts are inline in page flow, never a fixed overlay over content',()=>{
    // toast zone sits in flow between header and main, before #app
    const zone = html.indexOf('id="toastZone"');
    const main = html.indexOf('<main class="wrap" id="app"');
    expect(zone).toBeGreaterThan(-1);
    expect(zone).toBeLessThan(main);
    expect(html).toMatch(/\.toast-zone\{position:static;/);
    expect(html).not.toMatch(/\.toast-zone\{[^}]*(position:fixed|position:absolute)/);
    expect(html).toContain('.toast-zone:empty{display:none}');
    // stale/offline/queue/api banners also inline, appended to the banner zone
    expect(html).not.toContain('position:fixed;bottom:var(--dn-fab-clearance)');
    expect(html).not.toContain('position:fixed;top:0;left:0;right:0;z-index:99999');
    expect(html.split("dnInlineBannerZone') || document.body").length - 1).toBeGreaterThanOrEqual(4);
  });
  it('mobile fab sits in a reserved opaque dock, never floating over section cards',()=>{
    expect(html).toContain('--dn-fab-bottom:calc(12px + env(safe-area-inset-bottom,0px))');
    expect(html).toMatch(/body::after\{content:"";position:fixed;left:0;right:0;bottom:0;height:calc\(76px \+ env\(safe-area-inset-bottom,0px\)\);background:var\(--surface\)[^}]*z-index:249/);
    expect(html).not.toContain('--dn-fab-bottom:calc(84px');
    expect(html).not.toContain('.asst-fab .asst-fab-label{display:none}');
  });
  it('GPS toast is dismissible, deduped and height-capped above the dock',()=>{
    expect(html).toContain("'gps-denied'");
    expect(html).toContain('data-toast-key');
    expect(html).toContain('while(z.children.length >= 3)');
    expect(html).toContain('clearTimeout(timer)');
  });
  it('GPS denied is an inline banner in page flow, pushing content, never an overlay',()=>{
    // banner zone sits in flow between header and main, before #app
    const zone = html.indexOf('id="dnInlineBannerZone"');
    const main = html.indexOf('<main class="wrap" id="app"');
    expect(zone).toBeGreaterThan(-1);
    expect(zone).toBeLessThan(main);
    // static positioning only — no fixed/absolute overlay
    expect(html).toMatch(/\.dn-inline-banner\{position:static;/);
    expect(html).not.toMatch(/\.dn-inline-banner\{[^}]*(position:fixed|position:absolute)/);
    // GPS call site uses the inline banner, not the floating toast
    expect(html).toContain("dnInlineBanner('الموقع (GPS) مرفوض");
    expect(html).not.toContain("toastSticky('الموقع (GPS) مرفوض");
    // deduped by key and dismissible
    expect(html).toContain('data-banner-key');
    expect(html).toMatch(/function dnInlineBanner\(msg, key\)\{[\s\S]*?x\.onclick = function\(\)\{ try\{ d\.remove\(\); \}/);
  });
  it('product detail fills desktop width in two columns, mobile stays single column',()=>{
    expect(html).toContain("'<div class=\"dn-product-detail\">' + prodCard(p, true) + '</div>'");
    expect(html).not.toContain("'<div style=\"max-width:560px\">' + prodCard(p, true)");
    expect(html).toContain('.dn-product-detail{max-width:560px}');
    expect(html).toMatch(/@media \(min-width:900px\)\{[\s\S]*?\.dn-product-detail\{max-width:none\}[\s\S]*?\.dn-product-detail \.prod-card\{flex-direction:row/);
    expect(html).toContain('.dn-product-detail .prod-img{flex:0 0 44%;width:44%');
  });
  it('VEN-036 support ticket form reserves assistant clearance at its bottom',()=>{
    // the help-centre ticket form (not every form-card) carries the class
    expect(html).toContain("'<section class=\"card form-card dn-support-ticket-form\"><div class=\"form-grid\">'");
    // reserved bottom clearance = fab height+offset+gap (86px desktop /
    // 92px mobile dock via the same var), so the details field and the
    // submit button stay fully above the floating assistant at the end
    // of the form scroll; scroll-margin keeps anchor/focus landings clear
    expect(html).toContain('.dn-support-ticket-form{padding-bottom:var(--dn-fab-clearance);scroll-margin-bottom:var(--dn-fab-clearance)}');
  });
});
