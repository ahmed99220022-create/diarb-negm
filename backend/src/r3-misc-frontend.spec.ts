// R3-MISC REVISE (2026-12-17): sheet-doctors-detail (web ar/en) and
// sheet-02-products (mobile ar/en).
// (1) icon() emits a bare <svg> and .btn had no svg sizing, so the
//     coral btn-gold booking CTA on the clinic page rendered as a
//     huge orange tile (387x192 ar / 724x361 en, glyph 174-343px)
//     hiding the content; mobile squeezed it smaller (ACCEPT).
//     Button glyphs are now pinned to text size and the coral
//     gradient/shadow calmed a step, identity kept.
// (2) Vendor panel tabs were a nowrap overflow-x strip on mobile:
//     the next tab's label was cut at the screen edge and the rest
//     of the navigation sat off-screen. On mobile (<=640px) tabs
//     wrap into readable horizontal rows, every label fully
//     visible; the desktop single-row strip (ACCEPT) is unchanged,
//     so the base .tabs rule pinned by routing-identity stays.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('R3-MISC doctors-detail orange tile', () => {
  it('button glyphs pinned to text size', () => {
    expect(HTML).toContain('.btn svg{width:18px;height:18px;flex:none}');
    expect(HTML).toContain(
      '.btn-sm svg,.tab-btn svg,.role-btn svg{width:16px;height:16px;flex:none}',
    );
  });
  it('btn-gold calmed, warm identity kept', () => {
    expect(HTML).toContain(
      '.btn-gold{background:linear-gradient(135deg,#f08a76,#f2a97e);box-shadow:0 6px 16px rgba(255,138,92,.22)}',
    );
    expect(HTML).toContain('--gold:#f27c69');
  });
});

describe('R3-MISC vendor products mobile tabs', () => {
  it('desktop strip unchanged, mobile wraps with no clipping', () => {
    expect(HTML).toContain(
      '.tabs{display:flex;gap:7px;flex-wrap:nowrap;overflow-x:auto',
    );
    const mobile = HTML.slice(
      HTML.indexOf('R3-MISC REVISE 2026-12-17 (sheet-02-products'),
    );
    expect(mobile).toContain('@media (max-width:640px)');
    expect(mobile).toContain(
      '.tabs{flex-wrap:wrap;overflow-x:visible;gap:6px}',
    );
    expect(mobile).toContain(
      '.tabs .tab-btn{flex:0 1 auto;white-space:normal;text-align:center;padding:6px 9px;font-size:.86rem}',
    );
  });
});
