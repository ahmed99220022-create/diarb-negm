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
    expect(html).toContain('max-width:min(380px,calc(100vw - 280px))');
    expect(html).toContain('.toast-zone{bottom:var(--dn-fab-clearance)');
    expect(html).not.toContain('position:fixed;bottom:0;left:0;right:0;z-index:99998');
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
    expect(html).toContain('.toast{max-height:min(40dvh,320px);overflow:auto');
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
});
