// R64 (D32) — القاعدة اليدوية الصارمة: روتين المسح يُستدعى من
// معالج POST /admin/reset فقط؛ لا cron ولا hook ولا boot ولا
// seed ولا migration يستدعيه أبدًا. يفحص هذا الاختبار ملفات
// المصدر نفسها (باستثناء ملفات *.spec.ts).
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '..');

function* walk(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && p.endsWith('.ts')) yield p;
  }
}

describe('R64 manual-only rule (D32)', () => {
  it('ResetService is referenced only by its own module and AdminController', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (file.endsWith('.spec.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (/ResetService|resetSvc/.test(text)) {
        const rel = path.relative(SRC, file);
        // single-flight.ts يحمل سجل التشغيل المشترك فقط (حالة،
        // لا استدعاء) ويذكر ResetService في تعليق.
        if (
          ![
            'reset/reset.module.ts',
            'admin/admin.module.ts',
            'single-flight.ts',
          ].includes(rel)
        )
          offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('reset() / demoSeed() are invoked only from AdminController', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (file.endsWith('.spec.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (/(resetSvc\.reset|resetSvc\.demoSeed)\s*\(/.test(text)) {
        const rel = path.relative(SRC, file);
        if (rel !== 'admin/admin.module.ts') offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no cron / hook / boot caller can trigger a reset anywhere in src', () => {
    const bad: string[] = [];
    for (const file of walk(SRC)) {
      if (file.endsWith('.spec.ts')) continue;
      const text = fs
        .readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      if (/@Cron\s*\(/.test(text))
        bad.push(`${path.relative(SRC, file)}: @Cron`);
      if (
        /reset/i.test(text) &&
        /(onModuleInit|onApplicationBootstrap|onApplicationShutdown)/.test(text)
      ) {
        bad.push(`${path.relative(SRC, file)}: lifecycle hook mentions reset`);
      }
    }
    expect(bad).toEqual([]);
  });
});
