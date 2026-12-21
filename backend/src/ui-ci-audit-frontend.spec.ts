// Adversarial audit 2026-12-21 — UI/CI fixes:
// 1) Every <option> in frontend/index.html carries a stable value=, so
//    switching AR/EN in place can never change the submitted value
//    (before: 18 option constructions had no value, the translated
//    display text became the value, and e.g. every EN suggestion was
//    silently recorded as a complaint).
// 2) dn_api_base_override is fail-closed: only exact allowlisted
//    origins are accepted (loopback only from a loopback page), at
//    boot and when public settings try to persist it.
// 3) CI runs lint by default on both systems (incl. eslint over the
//    inline index.html JS), and Python FULL runs by default on both
//    (CircleCI opt-in until adv2 2026-12-21), with the test-stack
//    rate-limit ceilings and no Cairo-day guard. CI pins below are
//    structural (job blocks, wiring, no failure-swallowing), not
//    bare text mentions.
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

describe('CI: lint + Python FULL (structural, adv2)', () => {
  // ADV2: the old pins were bare toContain() over the whole file —
  // a mention in a comment, a job dropped from the workflow, or a
  // continue-on-error would all still pass. These assertions parse
  // the job blocks (comments stripped) and check the actual wiring:
  // the job exists, runs the command, cannot swallow its failure,
  // and is referenced by a workflow / needs list.
  const stripComments = (yaml: string) =>
    yaml
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
  const gh = stripComments(github);
  const cc = stripComments(circle);

  function block(yaml: string, key: string, indent: number): string {
    const lines = yaml.split('\n');
    const pad = ' '.repeat(indent);
    const start = lines.findIndex((l) => l === `${pad}${key}:`);
    expect(start).toBeGreaterThan(-1);
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      const m = lines[i].match(/^( *)(\S.*)$/);
      if (m && m[1].length <= indent && m[2].trim()) {
        end = i;
        break;
      }
    }
    return lines.slice(start, end).join('\n');
  }
  const noSwallow = (b: string) => {
    // ADV3: every known failure-swallowing shape, not just three:
    // continue-on-error, `|| true/echo/:/exit 0`, `; exit 0`, a
    // bare `exit 0`, step/job `if: false`, CircleCI `when: on_fail`
    // as the gate step, `set +e`, and any other `|| <command>`
    // fallback except the two fail-closed shapes used here
    // (`|| { ...; exit 1; }` and the psql-install `|| (sudo ...)`).
    expect(b).not.toContain('continue-on-error');
    expect(b).not.toMatch(/\|\|\s*(true|:|echo\b|exit\s+0)/);
    expect(b).not.toMatch(/;\s*exit\s+0\b/);
    expect(b).not.toMatch(/^\s*exit\s+0\s*$/m);
    expect(b).not.toMatch(/if:\s*(\$\{\{\s*)?false/);
    expect(b).not.toContain('when: on_fail');
    expect(b).not.toMatch(/\bset\s+\+e\b/);
    for (const m of b.matchAll(/\|\|\s*(\S)/g)) {
      expect(['{', '(']).toContain(m[1]);
    }
  };

  it('both CI systems run lint as a default job that can fail', () => {
    const ghLint = block(gh, 'lint', 2);
    expect(ghLint).toContain('run: npm run lint');
    noSwallow(ghLint);
    const ccLint = block(cc, 'lint', 2);
    // ADV3: the exact command line, not a bare text mention.
    expect(ccLint).toMatch(/^\s*npm run lint\s*$/m);
    noSwallow(ccLint);
    noSwallow(block(gh, 'unit', 2).split('Summary')[0]);
    noSwallow(block(gh, 'frontend', 2));
    noSwallow(block(cc, 'unit', 2).split('log excerpt')[0]);
    noSwallow(block(cc, 'frontend', 2));
    // The lint job is actually scheduled: heavy-suites lists it with
    // the gate branch filter, not just defined.
    const heavy = block(cc, 'heavy-suites', 2);
    expect(heavy).toContain('- lint:');
    expect(heavy).toContain('/^ci-verify-.*/');
    // Inline index.html JS is eslint-linted via the lint script.
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'backend', 'package.json'), 'utf-8'),
    ) as { scripts: { lint: string } };
    expect(pkg.scripts.lint).toContain('tools/lint-frontend-inline.mjs');
    expect(
      fs.existsSync(path.join(root, 'tools', 'lint-frontend-inline.mjs')),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(root, 'tools', 'lint-frontend-inline-baseline.json'),
      ),
    ).toBe(true);
  });

  it('GitHub Actions runs Python FULL by default (not opt-in, not conditional)', () => {
    const py = block(gh, 'python-full', 2);
    expect(py).not.toMatch(/^ {4}if:/m); // job-level condition only; step-level if: always() is fine
    expect(py).toContain('python3 test-e2e.py');
    expect(py).toContain("GLOBAL_RATE_LIMIT_IP: '12000'");
    expect(py).toContain("GLOBAL_RATE_LIMIT_USER: '6000'");
    noSwallow(py.split('Summary')[0]);
    expect(gh).not.toContain('inputs.run_python_full');
  });

  it('CircleCI Python FULL is ON by default (adv2) with test-stack rate limits', () => {
    const param = block(cc, 'run-python-full', 2);
    expect(param).toContain('default: true');
    const py = block(cc, 'python-full', 2);
    noSwallow(py.split('log excerpt')[0]);
    expect(py).toContain('python3 test-e2e.py');
    expect(py).toContain("GLOBAL_RATE_LIMIT_IP: '12000'");
    expect(py).toContain("GLOBAL_RATE_LIMIT_USER: '6000'");
    expect(cc).not.toContain('allow-python-full-after-cairo-day-7');
    // The workflow that runs it is gated only by that default-true
    // parameter and the narrow branch filter.
    const wf = cc.slice(cc.indexOf('\n  python-full:\n    when:'));
    expect(wf).toContain('when: << pipeline.parameters.run-python-full >>');
    expect(wf).toContain('- python-full:');
  });

  it('gate summary needs every job, so it cannot go green over a red job', () => {
    const summary = block(gh, 'summary', 2);
    expect(summary).toContain(
      'needs: [lint, unit, frontend, e2e, python-full]',
    );
    for (const v of [
      'LINT_RESULT',
      'UNIT_RESULT',
      'FRONTEND_RESULT',
      'PYTHON_FULL_RESULT',
      'E2E_RESULT',
    ]) {
      expect(summary).toContain(v);
    }
    const runner = fs.readFileSync(
      path.join(root, '.github', 'ci', 'run-summary.sh'),
      'utf-8',
    );
    for (const v of [
      'LINT_RESULT',
      'UNIT_RESULT',
      'FRONTEND_RESULT',
      'PYTHON_FULL_RESULT',
    ]) {
      expect(runner).toContain(v);
    }
    expect(runner).toContain('summary fails');
    // ADV3: a missing job result fails the summary (never ignored).
    expect(runner).toContain('MISSING (not passed to summary)');
    expect(runner).not.toContain('[ -n "$result" ]');
    // ADV3: any skipped e2e test in any suite fails the shard.
    const runE2e = fs.readFileSync(
      path.join(root, '.github', 'ci', 'run-e2e.sh'),
      'utf-8',
    );
    expect(runE2e).toContain('ANY skipped test in ANY suite fails');
    expect(runE2e).not.toContain(
      'app|translation-lifecycle-integration|translation-r2-no-updatedat-worker)',
    );
  });

  it('ADV3: triggers cannot be narrowed away silently', () => {
    // GitHub: exact push branches + manual dispatch, no path
    // filters that could skip the gate on a gate branch.
    expect(gh).toContain("branches: [ci-github-actions, 'ci-verify-*']");
    expect(gh).toContain('workflow_dispatch:');
    expect(gh).not.toMatch(/^\s*paths(-ignore)?:/m);
    expect(gh).not.toMatch(/if:\s*(\$\{\{\s*)?false/);
    // CircleCI: every workflow job (lint/unit/frontend/e2e/
    // python-full) keeps the main + ci-verify-* branch filter and
    // no ignore filter narrows it further.
    const workflows = cc.slice(cc.indexOf('\nworkflows:'));
    expect(workflows.match(/- main/g)).toHaveLength(5);
    expect(workflows.match(/- \/\^ci-verify-\.\*\//g)).toHaveLength(5);
    expect(workflows).not.toContain('ignore:');
    expect(cc).not.toContain('when: on_fail');
  });
});
