// R4-HEADERS REVISE (2026-12-17): owner-adscamp / owner-ownerops
// (EN mobile title clipped), owner-card-wizard-off (AR mobile
// heading under sticky header), sheet-17-employee-panel (EN web
// explanatory note mixed Arabic).
// (1) The admin section picker is a native <select>: single-line by
//     default, so long EN titles clipped mid-word at 390px. On
//     narrow screens the closed select wraps; desktop untouched.
// (2) Global smooth scrolling made long mobile anchor jumps crawl
//     while async sections re-rendered, landing the card-wizard
//     heading under the sticky header. Mobile jumps are instant,
//     and render() preserves a scroll anchor across repaints.
// (3) srvVendorToBiz dropped nameEn/areaEn/descEn/hoursEn, so the
//     employee panel note fell back to Arabic name/area in EN.
// (4) Employee explanatory notes are bilingual by construction
//     (dnT + TEAM_PERMS labelEn), not dictionary-dependent.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('R4-HEADERS owner section title (mobile)', () => {
  it('admin picker select wraps on narrow screens only', () => {
    expect(HTML).toContain(
      '.admin-picker-box select{white-space:normal;height:auto;line-height:1.35;font-size:.98rem;padding-inline-end:42px}',
    );
    // desktop picker rule unchanged (ACCEPT)
    expect(HTML).toContain(
      '.admin-picker-box select{width:100%;appearance:none;-webkit-appearance:none;background:var(--surface);border:2px solid var(--green-800);border-radius:12px;padding:10px 16px;padding-inline-end:48px;font-weight:800;font-size:1.03rem;color:var(--green-900);cursor:pointer;box-shadow:var(--shadow-sm)}',
    );
  });
});

describe('R4-HEADERS card wizard heading (mobile)', () => {
  it('mobile anchor jumps are instant, desktop keeps smooth', () => {
    expect(HTML).toContain('html{scroll-behavior:smooth;');
    expect(HTML).toContain(
      '@media (max-width:640px){\n    html{scroll-behavior:auto}',
    );
    expect(HTML).toContain(
      '#card-gateway-owner-card{scroll-margin-top:var(--dn-header-clearance)}',
    );
  });
  it('render preserves a scroll anchor across repaints', () => {
    expect(HTML).toContain('function dnCaptureScrollAnchor(app)');
    expect(HTML).toContain('function dnRestoreScrollAnchor(anchor, sy)');
    expect(HTML).toContain('dnRestoreScrollAnchor(_anchor, _sy);');
  });
  it('card gateway stays owner-only in settings (OFF/hidden unchanged)', () => {
    expect(HTML).toContain('id="card-gateway-owner-card"');
    // F-01: presence in the file is NOT enough — the card sat after an
    // early `return h;` in adminSettings and never rendered while
    // this pin stayed green. The section must be reachable: no
    // return in adminSettings before the refund/WhatsApp/card
    // sections, and the wrapper must call the original.
    const start = HTML.indexOf('function adminSettings(){');
    const seg = HTML.slice(
      start,
      HTML.indexOf('function ownerRestoreState', start),
    );
    const firstReturn = seg.indexOf('\nreturn h;');
    expect(firstReturn).toBeGreaterThan(seg.indexOf('savePolicies()'));
    expect(firstReturn).toBeGreaterThan(seg.indexOf('id="wa-btn-enable"'));
    expect(firstReturn).toBeGreaterThan(
      seg.indexOf('id="card-gateway-owner-card"'),
    );
    expect(seg).toContain('cardGatewayActivate()');
    expect(HTML).toContain('__w4orig_adminSettings()');
  });
});

describe('R4-HEADERS employee panel note (EN)', () => {
  it('srvVendorToBiz carries the bilingual fields', () => {
    const start = HTML.indexOf('function srvVendorToBiz(v){');
    const seg = HTML.slice(start, start + 4000);
    expect(seg).toContain('nameEn: v.nameEn');
    expect(seg).toContain('areaEn: v.areaEn');
    expect(seg).toContain('descEn: v.descriptionEn');
    expect(seg).toContain('hoursEn: v.hoursEn');
  });
  it('every team permission has an English label', () => {
    const start = HTML.indexOf('var TEAM_PERMS = [');
    const seg = HTML.slice(start, HTML.indexOf('];', start));
    const labels = seg.match(/label:'/g) || [];
    const labelsEn = seg.match(/labelEn:'/g) || [];
    expect(labels.length).toBeGreaterThan(0);
    expect(labelsEn.length).toBe(labels.length);
  });
  it('staff banner + needs-action note are bilingual by construction', () => {
    expect(HTML).toContain(
      "dnT('صلاحياتك الفعلية دلوقتي بس:', 'Your actual permissions right now are only:')",
    );
    expect(HTML).toContain("dnT('محتاج إجراء دلوقتي:', 'Needs action now:')");
    expect(HTML).toContain('dnPickContent(p.label, p.labelEn || p.label)'); // renamed from dnPick; stale pin failed at base be1aa4d3
  });
});
