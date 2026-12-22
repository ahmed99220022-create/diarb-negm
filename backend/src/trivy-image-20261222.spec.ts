// Trivy image HIGH closure (2026-12-22, external gate): 25 HIGH =
// CVE-2026-124747 x3 Alpine busybox packages (1.38.0-r9, fixed
// 1.38.0-r12) + 22 CVEs in tar 7.5.22 bundled inside the base
// image's npm (not in package-lock). The fix is in-image — apk
// floor for busybox, npm/corepack stripped from runtime — with no
// .trivyignore. These pins keep it from regressing silently; the
// proof is the external Trivy rescan on the merged SHA, not this
// spec.
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const DOCKERFILE = fs.readFileSync(
  path.join(ROOT, 'backend/Dockerfile'),
  'utf-8',
);
const stages = DOCKERFILE.split(/^FROM /m).slice(1);
const runtime = stages[stages.length - 1];

describe('trivy-image: runtime stage carries no known HIGH', () => {
  it('has a build stage (npm allowed) and a separate runtime stage', () => {
    expect(stages.length).toBeGreaterThanOrEqual(2);
    expect(stages[0]).toContain('npm ci');
  });

  it('apk-upgrades all three busybox packages past CVE-2026-124747', () => {
    for (const pkg of ['busybox', 'busybox-binsh', 'ssl_client']) {
      expect(runtime).toContain(`'${pkg}>=1.38.0-r12'`);
    }
    expect(runtime).toContain('apk add --no-cache');
  });

  it('strips npm/corepack (bundled tar) after install, fail-closed', () => {
    expect(runtime).toContain('npm ci --omit=dev');
    expect(runtime).toContain('rm -rf /usr/local/lib/node_modules/npm');
    expect(runtime).toContain('/usr/local/lib/node_modules/corepack');
    expect(runtime).toContain('test ! -e /usr/local/lib/node_modules/npm');
    expect(runtime).toContain('test ! -e /usr/local/bin/npm');
    // Install must precede the strip in the same stage.
    expect(runtime.indexOf('npm ci')).toBeLessThan(
      runtime.indexOf('rm -rf /usr/local/lib/node_modules/npm'),
    );
  });

  it('runtime entrypoints need node only, unprivileged', () => {
    expect(runtime).toContain('CMD ["node", "dist/main.js"]');
    expect(runtime).toContain('HEALTHCHECK');
    expect(runtime).toContain('CMD node -e');
    expect(runtime).toContain('USER node');
    expect(runtime).not.toContain('npm start');
  });

  it('no .trivyignore silences findings without a documented decision', () => {
    expect(fs.existsSync(path.join(ROOT, '.trivyignore'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'backend/.trivyignore'))).toBe(
      false,
    );
  });
});
