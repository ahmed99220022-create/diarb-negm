// perf-frontend-minify — تصغير الواجهة عند النشر (tools/minify-frontend.mjs
// المستدعى من stamp-version.sh). اختبار سريع على نموذج صغير: الختم وحارس
// النسخة وأسماء الدوال العامة (onclick) والنص العربي ومسافات CSS
// الحساسة (calc / media / محدّد النسل) يجب أن تنجو من التصغير.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = path.join(__dirname, '..', '..');
const MINIFIER = path.join(ROOT, 'tools', 'minify-frontend.mjs');
const STAMP = fs.readFileSync(
  path.join(ROOT, 'tools', 'stamp-version.sh'),
  'utf-8',
);
const PKG = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'backend', 'package.json'), 'utf-8'),
) as { devDependencies: Record<string, string> };

const FIXTURE = `<!doctype html>
<html lang="ar" dir="rtl">
  <head>
    <title>المنصة الخدمية - ديرب نجم</title>
    <style>
      /* تعليق يختفي */
      .card { width: calc(100% - 10px); color: #0b3d2a; }
      a :hover { color: red; }
      @media screen and (max-width: 600px) { .card { padding: 4px; } }
    </style>
  </head>
  <body>
    <!-- تعليق HTML يختفي -->
    <h1>المنصة الخدمية <span>مدينة ديرب نجم</span></h1>
    <button id="splashStartBtn" onclick="enterApp()">ابدأ</button>
    <script>
      var DN_BUILD = 'abc1234';
      window.__DN_BUILD = DN_BUILD;
      function checkAppVersion() {
        if (!DN_BUILD || DN_BUILD === '__DN_BUILD__') return;
        return \`النسخة \${DN_BUILD} جاهزة\`;
      }
      function enterApp() { return 'أهلًا بيك في ديرب نجم'; }
    </script>
  </body>
</html>
`;

describe('perf-frontend-minify: minifier preserves stamp, guard, globals, Arabic', () => {
  let out = '';
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-minify-'));
    const input = path.join(dir, 'index.html');
    const output = path.join(dir, 'index.min.html');
    fs.writeFileSync(input, FIXTURE, 'utf-8');
    execFileSync('node', [MINIFIER, input, output], { encoding: 'utf-8' });
    out = fs.readFileSync(output, 'utf-8');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the stamped DN_BUILD assignment exactly once', () => {
    expect(out.match(/DN_BUILD\s*=\s*['"]abc1234['"]/g)).toHaveLength(1);
    expect(out).toContain('window.__DN_BUILD');
  });

  it('keeps the __DN_BUILD__ version-guard placeholder', () => {
    expect(out.split('__DN_BUILD__').length - 1).toBeGreaterThanOrEqual(1);
    expect(out).toContain('checkAppVersion');
  });

  it('keeps global function names used by inline onclick', () => {
    expect(out).toContain('onclick="enterApp()"');
    expect(out).toContain('function enterApp()');
  });

  it('keeps Arabic text and template literals intact', () => {
    expect(out).toContain('المنصة الخدمية');
    expect(out).toContain('مدينة ديرب نجم');
    expect(out).toContain('أهلًا بيك في ديرب نجم');
    expect(out).toContain('النسخة ${DN_BUILD} جاهزة');
  });

  it('keeps CSS spacing that carries meaning (calc, media, descendant)', () => {
    expect(out).toContain('calc(100% - 10px)');
    expect(out).toContain('and (max-width:600px)');
    expect(out).toContain('a :hover');
  });

  it('drops comments and introduces no localhost', () => {
    expect(out).not.toContain('تعليق يختفي');
    expect(out).not.toContain('تعليق HTML يختفي');
    expect(out).not.toContain('localhost');
    expect(out.length).toBeLessThan(FIXTURE.length);
  });
});

describe('perf-frontend-minify: stamp wiring', () => {
  it('stamp-version.sh minifies the stamped copy with an escape hatch', () => {
    expect(STAMP).toContain('minify-frontend.mjs');
    expect(STAMP).toContain('DN_MINIFY=0');
    expect(STAMP).toContain('refusing to publish');
  });

  it('terser is a declared backend devDependency (not a transitive accident)', () => {
    expect(PKG.devDependencies.terser).toBeTruthy();
  });
});
