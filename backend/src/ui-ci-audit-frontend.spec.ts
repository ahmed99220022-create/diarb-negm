// Adversarial audit 2026-12-21 — UI/CI fixes:
// 1) Every <option> in frontend/index.html carries a stable value=, so
//    switching AR/EN in place can never change the submitted value
//    (before: 18 option constructions had no value, the translated
//    display text became the value, and e.g. every EN suggestion was
//    silently recorded as a complaint).
// 2) dn_api_base_override is fail-closed: only exact allowlisted
//    origins are accepted (loopback only from a loopback page), at
//    boot and when public settings try to persist it.
// 3) CI runs lint by default on both systems, and Python FULL runs by
//    default on GitHub Actions (separate opt-in job on CircleCI, with
//    the test-stack rate-limit ceilings and no Cairo-day guard).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);
const circle = fs.readFileSync(
  path.join(root, '.circleci', 'config.yml'),
  'utf-8',
);
const github = fs.readFileSync(
  path.join(root, '.github', 'workflows', 'ci.yml'),
  'utf-8',
);

describe('stable option values (language switch cannot corrupt data)', () => {
  it('every <option> construction in index.html has a value=', () => {
    const tags = html.match(/<option\b[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThan(200);
    const withoutValue = tags.filter((t) => !t.includes('value='));
    expect(withoutValue).toEqual([]);
  });

  it('complaint type submits the canonical Arabic value in any language', () => {
    expect(html).toContain(
      '<select id="cmp-type"><option value="شكوى">شكوى</option>' +
        '<option value="اقتراح">اقتراح</option>' +
        '<option value="استفسار">استفسار</option></select>',
    );
  });
});

describe('dn_api_base_override allowlist (fail-closed)', () => {
  function loadAllowed(hostname: string): (v: unknown) => boolean {
    const start = html.indexOf('var DN_API_BASE_ALLOWLIST');
    const end = html.indexOf('var __dnApiOverride', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const sandbox: {
      location: { hostname: string };
      dnApiBaseAllowed?: (v: unknown) => boolean;
    } = { location: { hostname } };
    vm.runInNewContext(
      html.slice(start, html.lastIndexOf('try{', end)),
      sandbox,
    );
    if (!sandbox.dnApiBaseAllowed) throw new Error('dnApiBaseAllowed missing');
    return sandbox.dnApiBaseAllowed;
  }

  it('production page accepts only the exact allowlisted origin', () => {
    const allowed = loadAllowed('ahmed99220022-create.github.io');
    expect(allowed('https://diarb-negm-production.up.railway.app')).toBe(true);
    expect(allowed('https://diarb-negm-production.up.railway.app/')).toBe(true);
    expect(allowed('https://evil.example.com')).toBe(false);
    expect(
      allowed('https://diarb-negm-production.up.railway.app.evil.com'),
    ).toBe(false);
    expect(allowed('https://other-app.up.railway.app')).toBe(false);
    expect(allowed('http://diarb-negm-production.up.railway.app')).toBe(false);
    expect(allowed('https://diarb-negm-production.up.railway.app/path')).toBe(
      false,
    );
    expect(allowed('http://127.0.0.1:3000')).toBe(false);
    expect(allowed('')).toBe(false);
    expect(allowed(null)).toBe(false);
  });

  it('loopback backend only from a loopback page (local dev)', () => {
    const allowed = loadAllowed('127.0.0.1');
    expect(allowed('http://127.0.0.1:3000')).toBe(true);
    expect(allowed('http://localhost:3000')).toBe(true);
    expect(allowed('https://evil.example.com')).toBe(false);
  });

  it('invalid stored override is purged and public settings cannot persist an unlisted host', () => {
    expect(html).toContain("localStorage.removeItem('dn_api_base_override')");
    expect(html).toContain('dnApiBaseAllowed(__beLink)');
    expect(html).not.toContain(
      '/^https:\\/\\/[a-z0-9.-]+\\.[a-z]{2,}(:[0-9]+)?$/i.test(__dnApiOverride)',
    );
  });
});

describe('CI: lint + Python FULL', () => {
  it('both CI systems run lint as a default job that can fail', () => {
    expect(github).toContain('npm run lint');
    expect(circle).toContain('npm run lint');
    expect(circle).toContain('- lint:');
  });

  it('GitHub Actions runs Python FULL by default (not opt-in)', () => {
    expect(github).toContain('python-full:');
    expect(github).not.toContain('inputs.run_python_full');
    expect(github).toContain("GLOBAL_RATE_LIMIT_IP: '12000'");
    expect(github).toContain("GLOBAL_RATE_LIMIT_USER: '6000'");
  });

  it('CircleCI Python FULL is a separate documented opt-in job with test-stack rate limits and no Cairo-day guard', () => {
    expect(circle).toContain('run-python-full');
    expect(circle).toContain("GLOBAL_RATE_LIMIT_IP: '12000'");
    expect(circle).toContain("GLOBAL_RATE_LIMIT_USER: '6000'");
    expect(circle).not.toContain('allow-python-full-after-cairo-day-7');
    expect(circle).not.toContain('Cairo-day guard');
  });
});
