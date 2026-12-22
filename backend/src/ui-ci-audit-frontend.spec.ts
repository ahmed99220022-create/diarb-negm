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
import * as crypto from 'crypto';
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
  const noSwallow = (b: string, allowed: string[] = []) => {
    // ADV3: every known failure-swallowing shape, not just three:
    // continue-on-error, `|| true/echo/:/exit 0`, `; exit 0`, a
    // bare `exit 0`, step/job `if: false`, CircleCI `when: on_fail`
    // as the gate step, `set +e`, and any other `|| <command>`
    // fallback except the two fail-closed shapes used here
    // (`|| { ...; exit 1; }` and the psql-install `|| (sudo ...)`).
    // ADV4 P2-2: applied to EVERY gate job (e2e + summary included)
    // and the shared CircleCI commands. The only exceptions are
    // exact literal snippets passed in `allowed` (the documented
    // partial-shard skip, the postgres-up success exit, the
    // log-excerpt `|| true` grep counts, ensure-tools' missing
    // flag) — each must be present verbatim, so editing one breaks
    // this pin instead of silently widening the exception. Any
    // YAML `if:` other than always() (e.g. an expression that is
    // never true) and any CircleCI `when:` other than always /
    // the run-python-full parameter also fail here.
    let s = b;
    for (const snippet of allowed) {
      expect(s).toContain(snippet);
      s = s.split(snippet).join('');
    }
    expect(s).not.toContain('continue-on-error');
    expect(s).not.toMatch(/\|\|\s*(true|:|echo\b|exit\s+0)/);
    expect(s).not.toMatch(/;\s*exit\s+0\b/);
    expect(s).not.toMatch(/^\s*exit\s+0\s*$/m);
    expect(s).not.toMatch(/if:\s*(\$\{\{\s*)?false/);
    for (const m of s.matchAll(/^\s*if:\s*(.+)$/gm)) {
      expect([
        'always()',
        "always() && (github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/heads/ci-'))",
        "github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/heads/ci-')",
      ]).toContain(m[1].trim());
    }
    expect(s).not.toContain('when: on_fail');
    for (const m of s.matchAll(/^\s*when:\s*(.+)$/gm)) {
      expect(['always', '<< pipeline.parameters.run-python-full >>']).toContain(
        m[1].trim(),
      );
    }
    expect(s).not.toContain('branches-ignore');
    expect(s).not.toMatch(/\bset\s+\+e\b/);
    // Gate-trigger job conditions contain `|| startsWith(...)` —
    // a YAML condition, not a shell swallow.
    s = s.replace(/^\s*if:.*startsWith.*$/gm, '');
    for (const m of s.matchAll(/\|\|\s*(\S)/g)) {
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
    // The lint job is actually scheduled: heavy-suites lists it with
    // the gate branch filter, not just defined.
    const heavy = block(cc, 'heavy-suites', 2);
    expect(heavy).toContain('- lint:');
    expect(heavy).toContain('/^ci-verify-.*/');
    expect(
      fs.existsSync(path.join(root, 'tools', 'lint-frontend-inline.mjs')),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(root, 'tools', 'lint-frontend-inline-baseline.json'),
      ),
    ).toBe(true);
  });

  it('ADV4 P2-1: lint script, eslint config and jest config are pinned verbatim', () => {
    // The 249-error tree must be fixed in the files, never by
    // weakening the checker: the lint script (every eslint leg +
    // the inline tool with NO --baseline=/html argument), the
    // eslint configs (rules + ignores, by sha256), the jest unit
    // config and the e2e jest config are all pinned exactly.
    // Any weakening — dropping a leg, adding ignores, turning off
    // prettier, narrowing testRegex/rootDir, ignoring suites in
    // the test scripts — breaks this test and needs a reviewed
    // pin update in the same commit.
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'backend', 'package.json'), 'utf-8'),
    ) as {
      scripts: Record<string, string>;
      jest: Record<string, unknown>;
    };
    expect(pkg.scripts.lint).toBe(
      'eslint "{src,test}/**/*.ts" "tools/**/*.{js,mjs}" eslint.config.mjs && cd .. && backend/node_modules/.bin/eslint eslint.config.mjs frontend/sw.js "tools/**/*.mjs" "load/**/*.{js,mjs}" "perf-evidence/**/*.{mjs,cjs}" && node tools/lint-frontend-inline.mjs',
    );
    expect(pkg.scripts['lint:fix']).toBe(
      'eslint "{src,test}/**/*.ts" "tools/**/*.{js,mjs}" eslint.config.mjs --fix && cd .. && backend/node_modules/.bin/eslint eslint.config.mjs frontend/sw.js "tools/**/*.mjs" "load/**/*.{js,mjs}" "perf-evidence/**/*.{mjs,cjs}" --fix',
    );
    // Pin updated 2026-12-21 (jest harness fix, reviewed in the same
    // commit as required above): @nestjs/typeorm@12, @nestjs/jwt@12,
    // @nestjs/passport@12, web-push@4 (+ https-proxy-agent/agent-base/
    // proxy-agent-negotiate) are ESM-only, so plain `npx jest` died at
    // import for every suite touching commerce/auth unless the caller
    // set NODE_OPTIONS=--experimental-vm-modules. The config now
    // transforms exactly those packages to CJS (test/jest-esm-
    // transformer.cjs), resolves relative .js requests without
    // stripping the extension inside node_modules
    // (test/jest-resolver.cjs, replacing moduleNameMapper), and keeps
    // the transform cache in backend/.jest-cache (the VM /tmp is a
    // 512M tmpfs; the default cache filled it and suites died ENOSPC).
    // No suite is ignored, testRegex/rootDir are unchanged, and the
    // scripts no longer depend on --experimental-vm-modules.
    expect(pkg.scripts.test).toBe('TZ=Africa/Cairo jest');
    expect(pkg.scripts['test:e2e']).toBe(
      'TZ=Africa/Cairo jest --config ./test/jest-e2e.json',
    );
    expect(pkg.jest).toEqual({
      moduleFileExtensions: ['js', 'json', 'ts'],
      rootDir: 'src',
      testRegex: '.*\\.spec\\.ts$',
      transform: {
        'node_modules/(@nestjs/(typeorm|jwt|passport)|web-push|https-proxy-agent|agent-base|proxy-agent-negotiate)/.+\\.js$':
          '<rootDir>/../test/jest-esm-transformer.cjs',
        '^.+\\.(t|j)s$': [
          'ts-jest',
          {
            tsconfig: {
              module: 'commonjs',
              moduleResolution: 'node',
              allowJs: true,
              target: 'ES2022',
              esModuleInterop: true,
              resolvePackageJsonExports: false,
            },
          },
        ],
      },
      transformIgnorePatterns: [
        '/node_modules/(?!(@nestjs/(typeorm|jwt|passport)|web-push|https-proxy-agent|agent-base|proxy-agent-negotiate)/)',
      ],
      resolver: '<rootDir>/../test/jest-resolver.cjs',
      cacheDirectory: '<rootDir>/../.jest-cache',
      collectCoverageFrom: ['**/*.(t|j)s'],
      coverageDirectory: '../coverage',
      testEnvironment: 'node',
    });
    const e2eJest = JSON.parse(
      fs.readFileSync(
        path.join(root, 'backend', 'test', 'jest-e2e.json'),
        'utf-8',
      ),
    ) as Record<string, unknown>;
    expect(e2eJest).toEqual({
      moduleFileExtensions: ['js', 'json', 'ts'],
      rootDir: '.',
      testRegex: '.e2e-spec.ts$',
      transform: {
        'node_modules/(@nestjs/(typeorm|jwt|passport)|web-push|https-proxy-agent|agent-base|proxy-agent-negotiate)/.+\\.js$':
          '<rootDir>/jest-esm-transformer.cjs',
        '^.+\\.(t|j)s$': [
          'ts-jest',
          {
            tsconfig: {
              module: 'commonjs',
              moduleResolution: 'node',
              allowJs: true,
              target: 'ES2022',
              esModuleInterop: true,
              resolvePackageJsonExports: false,
            },
          },
        ],
      },
      transformIgnorePatterns: [
        '/node_modules/(?!(@nestjs/(typeorm|jwt|passport)|web-push|https-proxy-agent|agent-base|proxy-agent-negotiate)/)',
      ],
      resolver: '<rootDir>/jest-resolver.cjs',
      cacheDirectory: '<rootDir>/../.jest-cache',
      testEnvironment: 'node',
      testTimeout: 60000,
    });
    const sha = (p: string) =>
      crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    expect(sha(path.join(root, 'eslint.config.mjs'))).toBe(
      '76e4bdcda59b7ee9a4ba782eba87ae7dccbd41db8e30905eb0a9abfab629f97f',
    );
    expect(sha(path.join(root, 'backend', 'eslint.config.mjs'))).toBe(
      '128130c37865dc02a33d6095836a9d9f36d17f7ffb93a06a4a81b35e17c8a6ce',
    );
    // Mandatory content as a second, readable layer over the hash.
    const eslintCfg = fs.readFileSync(
      path.join(root, 'eslint.config.mjs'),
      'utf-8',
    );
    expect(eslintCfg).toContain(
      "ignores: ['backend/dist/**', 'backend/node_modules/**']",
    );
    expect(eslintCfg).toContain('...tseslint.configs.recommendedTypeChecked');
    expect(eslintCfg).toContain(
      "'prettier/prettier': ['error', { endOfLine: 'auto' }]",
    );
    expect(eslintCfg).not.toMatch(/'(off|warn)'[^\n]*prettier/);
    // Prettier's own config is part of the checker too.
    for (const p of [
      path.join(root, '.prettierrc'),
      path.join(root, 'backend', '.prettierrc'),
    ]) {
      expect(JSON.parse(fs.readFileSync(p, 'utf-8'))).toEqual({
        singleQuote: true,
        trailingComma: 'all',
      });
    }
  });

  it('ADV4 P2-2: noSwallow covers every gate job and shared command', () => {
    // GitHub: lint/unit/frontend/e2e/summary/python-full, whole
    // blocks (summary steps included).
    noSwallow(block(gh, 'unit', 2));
    // CHROME_BIN fallback chain is not a swallow: the next line
    // `test -n "$CHROME_BIN"` fails the job if no browser exists.
    // (Line pre-existed at 0bd398d7; allowlist entry was missing.)
    noSwallow(block(gh, 'frontend', 2), [
      'export CHROME_BIN="$(command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser)"',
    ]);
    noSwallow(block(gh, 'e2e', 2), [
      [
        '          if [ -n "${ONLY_SUITE:-}" ] && [ "$SHARD" != "0" ]; then',
        '            echo "PARTIAL: skipping shard $SHARD (partial mode, shard 0 only)"',
        '            exit 0',
        '          fi',
      ].join('\n'),
    ]);
    noSwallow(block(gh, 'summary', 2));
    noSwallow(block(gh, 'python-full', 2), [
      "grep -c '^PASS ' /tmp/python-full.log | sed 's/^/PASS lines: /' || true",
      "grep -c '^FAIL ' /tmp/python-full.log | sed 's/^/FAIL lines: /' || true",
      'tail -n 5 /tmp/python-full.log || true',
    ]);
    // CircleCI: every job plus the shared commands they run.
    noSwallow(block(cc, 'unit', 2));
    noSwallow(block(cc, 'frontend', 2));
    noSwallow(block(cc, 'e2e', 2), [
      [
        '            if [ -n "$ONLY_SUITE" ] && [ "<< parameters.shard >>" != "0" ]; then',
        '              echo "skipping shard << parameters.shard >> (single-suite mode: $ONLY_SUITE)"',
        '              exit 0',
        '            fi',
      ].join('\n'),
    ]);
    noSwallow(block(cc, 'python-full', 2), [
      'echo "PASS lines: $(grep -c \'^PASS \' /tmp/python-full.log || true)"',
      'echo "FAIL lines: $(grep -c \'^FAIL \' /tmp/python-full.log || true)"',
      'tail -n 5 /tmp/python-full.log || true',
    ]);
    noSwallow(block(cc, 'ensure-tools', 2), ['|| missing=1']);
    noSwallow(block(cc, 'require-shared-harness', 2));
    noSwallow(block(cc, 'install-backend', 2));
    noSwallow(block(cc, 'generate-vapid', 2));
    noSwallow(block(cc, 'wait-postgres', 2), [
      [
        "              if psql -h 127.0.0.1 -p 5432 -U diarbnegm -d postgres -tAc 'select 1' >/dev/null 2>&1; then",
        '                echo "postgres up"',
        '                exit 0',
        '              fi',
      ].join('\n'),
    ]);
    noSwallow(block(cc, 'wait-translation-postgres', 2), [
      [
        "              if psql -h 127.0.0.1 -p 55432 -U diarbnegm -d postgres -tAc 'select 1' >/dev/null 2>&1; then",
        '                echo "translation postgres up"',
        '                exit 0',
        '              fi',
      ].join('\n'),
    ]);
    // The only `|| true` in either file are the three pinned
    // log-excerpt grep counts above; a new one anywhere fails.
    expect(gh.match(/\|\| true/g)).toHaveLength(3);
    expect(cc.match(/\|\| true/g)).toHaveLength(3);
    // Exactly four pinned report-only steps (stage4: pin was 1,
    // already stale at 0bd398d7 with 4 in file). Each is named and
    // sits beside its hard gate (prod audit high+, Trivy fixable
    // HIGH/CRITICAL on both images); a fifth anywhere fails.
    // Semantic-stage4 P2-S4-6a: continue-on-error is bound to its
    // STEP, not merely counted — moving it onto a hard-gate step
    // (and off a report-only one) used to pass green.
    const reportOnly = [
      'npm audit — production deps moderate+ (report only)',
      'npm audit — all deps incl. dev (report only)',
      'Trivy MEDIUM + unfixed report (non-blocking)',
      'Trivy filesystem scan (vuln+secret+misconfig, report only)',
    ];
    const stepBlocks = (
      yaml: string,
    ): Array<{ name: string; body: string }> => {
      const parts = yaml.split(/^ {6}- name: /m).slice(1);
      return parts.map((part) => ({
        name: part.split('\n')[0].trim(),
        body: part,
      }));
    };
    const reportOnlyBound = (yaml: string): boolean => {
      const steps = stepBlocks(yaml);
      if ((yaml.match(/continue-on-error/g) ?? []).length !== 4) return false;
      return steps.every((st) =>
        reportOnly.includes(st.name)
          ? st.body.includes('continue-on-error: true')
          : !st.body.includes('continue-on-error'),
      );
    };
    expect(reportOnlyBound(gh)).toBe(true);
    for (const name of reportOnly)
      expect(stepBlocks(gh).some((st) => st.name === name)).toBe(true);
    // Negative: relocate continue-on-error from a report-only step
    // to the hard prod-audit gate — count/names unchanged, binding
    // broken, must fail.
    const mutated = gh
      .replace(
        '- name: npm audit — production deps (hard gate, high+)',
        '- name: npm audit — production deps (hard gate, high+)\n        continue-on-error: true',
      )
      .replace(
        /(- name: npm audit — production deps moderate\+ \(report only\)[\s\S]*?)\n {8}continue-on-error: true/,
        '$1',
      );
    expect(mutated).not.toBe(gh);
    expect(reportOnlyBound(mutated)).toBe(false);
    expect(cc).not.toContain('continue-on-error');
    // Semantic-stage4 P2-S4-6c: the CHROME_BIN fallback allowlist
    // above is only sound while `test -n` IMMEDIATELY follows the
    // export — bind them adjacently, with a mutation negative.
    const chromeBound = (yaml: string): boolean =>
      /export CHROME_BIN="[^"\n]*"\n {10}test -n "\$CHROME_BIN"/.test(yaml);
    expect(chromeBound(gh)).toBe(true);
    expect(
      chromeBound(gh.replace('test -n "$CHROME_BIN"', 'true # test removed')),
    ).toBe(false);
  });

  it('ADV4 P2-4: any skipped/todo unit test fails both unit jobs', () => {
    for (const unit of [block(gh, 'unit', 2), block(cc, 'unit', 2)]) {
      expect(unit).toContain("grep -E '^Tests:.*(skipped|todo)' /tmp/unit.log");
      expect(unit).toContain('ANY skipped test fails the unit job');
    }
  });

  it('GitHub Actions runs Python FULL on every gate trigger', () => {
    const py = block(gh, 'python-full', 2);
    // Gate triggers = manual dispatch + ci-* branches; main/PR
    // pushes run the lighter jobs only (documented in ci.yml).
    expect(py).toContain(
      "if: github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/heads/ci-')",
    );
    expect(py).toContain('python3 test-e2e.py');
    expect(py).toContain("GLOBAL_RATE_LIMIT_IP: '12000'");
    expect(py).toContain("GLOBAL_RATE_LIMIT_USER: '6000'");
    expect(gh).not.toContain('inputs.run_python_full');
  });

  it('CircleCI Python FULL is ON by default (adv2) with test-stack rate limits', () => {
    const param = block(cc, 'run-python-full', 2);
    expect(param).toContain('default: true');
    const py = block(cc, 'python-full', 2);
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
      'needs: [lint, unit, frontend, e2e, python-full, supplychain]',
    );
    for (const v of [
      'LINT_RESULT',
      'UNIT_RESULT',
      'FRONTEND_RESULT',
      'PYTHON_FULL_RESULT',
      'SUPPLYCHAIN_RESULT',
      'E2E_RESULT',
      'SUPPLYCHAIN_RESULT',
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

  it('ADV3+ADV4: triggers cannot be narrowed away silently', () => {
    // GitHub: exact push branches + manual dispatch, no path/tag/
    // ignore filters that could skip the gate on a gate branch,
    // and no conditional (job or step) other than always().
    expect(gh).toContain("branches: [main, ci-github-actions, 'ci-verify-*']");
    expect(gh).toContain('pull_request:');
    expect(gh).toContain('workflow_dispatch:');
    expect(gh).not.toMatch(/^\s*paths(-ignore)?:/m);
    expect(gh).not.toMatch(/^\s*branches-ignore:/m);
    expect(gh).not.toMatch(/^\s*tags(-ignore)?:/m);
    expect(gh).not.toMatch(/if:\s*(\$\{\{\s*)?false/);
    for (const m of gh.matchAll(/^\s*if:\s*(.+)$/gm)) {
      expect([
        'always()',
        "always() && (github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/heads/ci-'))",
        "github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/heads/ci-')",
      ]).toContain(m[1].trim());
    }
    // Exactly three job-level ifs: e2e + summary + python-full,
    // all the documented gate-trigger condition.
    expect(gh.match(/^ {4}if:/gm)).toHaveLength(3);
    expect(block(gh, 'summary', 2)).toContain('    if: always() &&');
    // CircleCI: every workflow job (lint/unit/frontend/e2e/
    // python-full) keeps the main + ci-verify-* branch filter and
    // no ignore filter narrows it further.
    const workflows = cc.slice(cc.indexOf('\nworkflows:'));
    expect(workflows.match(/- main/g)).toHaveLength(7);
    expect(workflows.match(/- \/\^ci-verify-\.\*\//g)).toHaveLength(7);
    expect(workflows.match(/^\s*filters:/gm)).toHaveLength(7);
    expect(workflows.match(/^\s*branches:/gm)).toHaveLength(7);
    expect(workflows.match(/^\s*only:/gm)).toHaveLength(7);
    expect(workflows).not.toContain('ignore:');
    expect(cc).not.toContain('ignore:');
    expect(cc).not.toContain('when: on_fail');
    for (const m of cc.matchAll(/^\s*when:\s*(.+)$/gm)) {
      expect(['always', '<< pipeline.parameters.run-python-full >>']).toContain(
        m[1].trim(),
      );
    }
  });
});
