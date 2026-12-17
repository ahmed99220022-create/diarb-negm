// CUS-018 — genuine English privacy: privacy.html respects ?lang=
// before paint, footer links pass the current language, and the
// in-app policy modal is fully English in English mode.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const PRIVACY = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'privacy.html'),
  'utf-8',
);

describe('CUS-018 English privacy', () => {
  it('privacy.html has a full English version, not a stub', () => {
    expect(PRIVACY).toContain('id="content-en"');
    for (const h of [
      'Data we collect',
      'Why we collect this data',
      'Who sees your data',
      'Service providers',
      'Data retention and deletion',
      'Data security',
      'Terms of use',
    ]) {
      expect(PRIVACY).toContain(h);
    }
    expect(PRIVACY).not.toContain('full Arabic privacy policy');
  });

  it('respects ?lang= before paint and hides the other language', () => {
    const head = PRIVACY.slice(0, PRIVACY.indexOf('</head>'));
    expect(head).toContain("new URLSearchParams(location.search).get('lang')");
    expect(PRIVACY).toContain('html[lang="en"] #content-ar{display:none}');
    expect(PRIVACY).toContain('html[lang="ar"] #content-en{display:none}');
    // toggle keeps URL, meta description and back link in sync
    expect(PRIVACY).toContain("u.searchParams.set('lang', lang)");
    expect(PRIVACY).toContain("'./?lang=' + lang");
    expect(PRIVACY).toContain(
      'Privacy policy of the Diarb Negm services platform',
    );
  });

  it('footer links pass the current language', () => {
    expect(HTML).toContain('href="privacy.html?lang=ar" data-privacy-link=""');
    expect(HTML).toContain(
      'href="privacy.html?lang=ar#terms" data-privacy-link="terms"',
    );
    expect(HTML).toContain("'privacy.html?lang='+lang+(frag?'#'+frag:'')");
  });

  it('in-app policy modal is genuine English in English mode', () => {
    expect(HTML).not.toContain(
      'The full Arabic privacy policy is on the privacy page',
    );
    expect(HTML).not.toContain('Privacy policy (short version)');
    expect(HTML).toContain("dnPick('سياسة الخصوصية','Privacy policy')");
    expect(HTML).toContain('Full version on the privacy page');
    expect(HTML).toContain(
      "privacy.html?lang='+(typeof dnLang==='function'?dnLang():'ar')",
    );
  });
});
