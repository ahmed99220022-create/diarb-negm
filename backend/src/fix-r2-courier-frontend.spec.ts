// Fix round 2 — static pins for the FRONTEND-only fixes in this slice.
// The courier-setup routing trap (D3), the ticket-ref placeholder /
// routing (D4) and the temp-password copy hardening (D10) live in the
// single-file frontend, which the HTTP suites cannot exercise — so the
// guards are pinned here by source inspection. The behaviour itself is
// verified end-to-end by the D3 jsdom check (see the slice report).
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('Fix round 2 — frontend pins (D3/D4/D10)', () => {
  it('D3: top-level render() intercepts courier-setup for non-customer roles', () => {
    expect(HTML).toContain("view.page==='courier-setup' && role!=='customer'");
    expect(HTML).toContain(
      "typeof renderCourierSetup==='function' ? renderCourierSetup() : renderHome()",
    );
  });

  it('D3: the W3 courier-panel override honours courier-setup', () => {
    const w3 = HTML.indexOf(
      'renderCourier = function(){\n  /* Fix round 2 (D3)',
    );
    expect(w3).toBeGreaterThan(-1);
    expect(HTML.slice(w3, w3 + 600)).toContain("view.page==='courier-setup'");
  });

  it('D3: the F33 wrapper never appends panel sections under the setup page', () => {
    const wrap = HTML.indexOf(
      '/* Fix round 2 (D3): when the inner render returned the setup page',
    );
    expect(wrap).toBeGreaterThan(-1);
    expect(HTML.slice(wrap, wrap + 400)).toContain(
      "if(typeof view !== 'undefined' && view && view.page==='courier-setup') return h;",
    );
  });

  it('D4: the ticket placeholder shows DN- (not ORD-)', () => {
    expect(HTML).toContain('placeholder="مثال: DN-XXXX أو BK-XXXX"');
    expect(HTML).not.toContain('placeholder="مثال: ORD-899 أو BK-999"');
  });

  it('D4: submitComplaint routes DN- to orderNumber', () => {
    expect(HTML).toContain("refUp.indexOf('DN-') === 0");
  });

  it('D10: both temp-password dialogs show a copy button + monospace value', () => {
    expect(HTML).toContain('window.w4CopyTempPass = function()');
    expect(HTML).toContain('id="w4-tmp-pass"');
    expect(HTML).toContain('onclick="w4CopyTempPass()"');
    expect(HTML).toContain('font-family:ui-monospace,Menlo,Consolas,monospace');
  });

  it('D10: the sign-in identifier field no longer claims to be an email field', () => {
    expect(HTML).toContain(
      'id="lg-email" required aria-describedby="lg-email-err" type="text"',
    );
    expect(HTML).toContain('id="lg-email-err"');
    expect(HTML).toContain('autocomplete="username"');
  });
});
