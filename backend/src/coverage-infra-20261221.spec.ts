// coverage-infra 2026-12-21: إصلاحات تقرير adv-coverage-infra-tools-ci
// (9P1+16P2). حراس هدف الحمل/seed/DROP، supplychain شامل، stamp
// provenance، move-photos pagination/خروج صادق، بوابة ثقيلة على
// PR/push، إلغاء eval i18n + تصليب P2. اختبارات ثابتة + تشغيل
// الحراس الرافضة فقط (لا حمل/CI/شبكة).
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const runExpectFail = (
  cmd: string,
  args: string[],
  env: Record<string, string> = {},
) => {
  try {
    execFileSync(cmd, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: 'pipe',
      timeout: 30000,
    });
    return 0;
  } catch (e) {
    const status = (e as { status?: unknown }).status;
    return typeof status === 'number' ? status : 1;
  }
};

describe('P1-1/P1-2 load target allowlist guards', () => {
  it.each(['load/k6/lib.js', 'load/smoke.mjs', 'perf-evidence/load.mjs'])(
    '%s is loopback-allowlist with prod suffixes incl. Render/HF',
    (f) => {
      const s = read(f);
      expect(s).toContain('diarb-negm.onrender.com');
      expect(s).toContain('.hf.space');
      expect(s).toContain('ALLOW_LOAD_HOST');
      expect(s).toContain('ALLOW_NONLOOPBACK_LOAD');
    },
  );
  it('smoke refuses Render and any unknown non-loopback host', () => {
    expect(
      runExpectFail('node', ['load/smoke.mjs'], {
        BASE_URL: 'https://diarb-negm.onrender.com',
      }),
    ).toBe(2);
    expect(
      runExpectFail('node', ['load/smoke.mjs'], {
        BASE_URL: 'https://staging.example.com',
      }),
    ).toBe(2);
  });
  it('perf load caps seconds/conc, token env-only, save confined', () => {
    const s = read('perf-evidence/load.mjs');
    expect(s).toContain('PERF_TOKEN');
    expect(s).not.toContain('args.token');
    expect(s).toContain('seconds > 3600');
    expect(s).toContain('conc > 50');
    expect(s).toContain('AbortSignal.timeout');
    expect(
      runExpectFail('node', [
        'perf-evidence/load.mjs',
        'bench',
        '--base',
        'https://example.com',
      ]),
    ).toBe(2);
    expect(
      runExpectFail('node', [
        'perf-evidence/load.mjs',
        'bench',
        '--seconds',
        '99999',
      ]),
    ).toBe(2);
  });
});

describe('P1-3 scale-seed guard', () => {
  it('requires throwaway db name + explicit opt-in, one transaction', () => {
    const s = read('perf-evidence/scale-seed.sql');
    expect(s).toContain('BEGIN;');
    expect(s).toContain('COMMIT;');
    expect(s).toContain('current_database()');
    expect(s).toContain('diarb.allow_scale_seed');
    expect(s).toContain('RAISE EXCEPTION');
  });
});

describe('P1-4 DROP DATABASE loopback+name guards', () => {
  it('stack.sh refuses non-loopback host and non-CI db name', () => {
    expect(
      runExpectFail(
        'bash',
        ['.github/ci/stack.sh', 'fresh', 'diarbnegm_ci_x'],
        {
          DB_HOST: 'db.example.com',
        },
      ),
    ).toBe(2);
    expect(
      runExpectFail('bash', ['.github/ci/stack.sh', 'fresh', 'production']),
    ).toBe(2);
    expect(read('.github/ci/run-e2e.sh')).toContain(
      'REFUSING non-loopback DB host',
    );
  });
});

describe('P1-5 supplychain comprehensive', () => {
  it('discovers image files, hex SHA, per-checkout persist, archive+generic secrets', () => {
    const s = read('.github/ci/supplychain-check.sh');
    expect(s).toContain('git ls-files');
    expect(s).toContain('Dockerfile');
    expect(s).toContain('non-hex ref');
    expect(s).toContain('checkout step without persist-credentials');
    expect(s).toContain('tar -xzOf');
    expect(s).toContain('sbp_');
    expect(s).toContain('generic_patterns');
  });
});

describe('P1-6/P2-16 stamp provenance', () => {
  it('refuses dirty tree and non-gh-pages publish dir, stages atomically', () => {
    const s = read('tools/stamp-version.sh');
    expect(s).toContain('status --porcelain');
    expect(s).toContain('expected gh-pages');
    expect(s).toContain('.stamp-stage');
    expect(s).toContain('offline.html');
    expect(s).toContain('manifest-en.webmanifest');
  });
});

describe('P1-7 move-sensitive-photos', () => {
  it('paginates, verifies hash before delete, honest nonzero exit', () => {
    const s = read('backend/tools/move-sensitive-photos.js');
    expect(s).toContain('offset');
    expect(s).toContain('createHash');
    expect(s).toContain("'x-upsert': 'false'");
    expect(s).toContain('INCOMPLETE');
    expect(s).toContain('process.exit(1)');
    expect(s).not.toContain('depth < 2');
  });
});

describe('P1-8 heavy gate on PR/push', () => {
  it('e2e/python/summary have no dispatch/ci-branch-only condition', () => {
    const s = read('.github/workflows/ci.yml');
    expect(s).not.toContain("startsWith(github.ref, 'refs/heads/ci-')");
    expect(s).toContain('pull_request:');
    expect(s).toContain('version: v0.69.3');
  });
  it('CircleCI has a summary aggregator', () => {
    expect(read('.circleci/config.yml')).toContain('summary:');
  });
});

describe('P1-9 i18n no eval', () => {
  it('parses DICT with a strict scanner', () => {
    const s = read('tools/i18n-coverage.mjs');
    expect(s).not.toContain('eval(');
    expect(s).toContain('parseDictLiteral');
  });
});

describe('P2 hardening spot checks', () => {
  it('hf-space legacy removed', () => {
    expect(fs.existsSync(path.join(ROOT, 'hf-space'))).toBe(false);
  });
  it('render readiness + scheduler off on fallback', () => {
    const s = read('render.yaml');
    expect(s).toContain('healthCheckPath: /health/ready');
    expect(s).toContain("key: SCHEDULER_ENABLED\n        value: 'false'");
  });
  it('terraform validations + sensitive secret_refs', () => {
    expect(read('infra/terraform/variables.tf')).toContain('sensitive = true');
    expect(read('infra/terraform/variables.tf')).toContain('@sha256:');
    expect(read('infra/terraform/main.tf')).toContain('< 2.0');
  });
  it('chromium/failure/restore/schema-drift guards present', () => {
    expect(read('tools/chromium-ux.mjs')).not.toContain(
      '--remote-allow-origins=*',
    );
    expect(read('load/failure.mjs')).toContain('API_START_CMD must be exactly');
    expect(read('backend/tools/restore-backup.js')).toContain(
      '--allow-unverified-sha',
    );
    expect(read('backend/tools/partial-restore.js')).toContain(
      '--confirm-target',
    );
    expect(read('backend/tools/schema-drift.js')).not.toContain(
      "?? 'diarbnegm',\n          database",
    );
  });
  it('CODEOWNERS covers tooling surfaces', () => {
    const s = read('.github/CODEOWNERS');
    for (const p of ['/tools/', '/load/', '/backend/tools/', '/frontend/'])
      expect(s).toContain(p);
  });
});
