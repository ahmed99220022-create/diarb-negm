// Phase 8-D (2026-12-15) — dynamic Chromium UI run found the
// customer «حسابي» filter controls and the owner panel pickers
// relying only on wrapping/for <label> association, which some
// assistive tech + the UX harness metrics do not resolve. They now
// carry explicit Arabic aria-labels. Static frontend check only
// (no DB/HTTP), same pattern as r4-accessibility-frontend.spec.ts.
import * as fs from 'fs';
import * as path from 'path';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('phase8d ui a11y — explicit accessible names', () => {
  const cases: Array<[string, string]> = [
    ['mine-f-type', 'نوع الخدمة'],
    ['mine-f-status', 'حالة الطلب أو الحجز'],
    ['mine-q', 'بحث في طلباتي وحجوزاتي'],
    ['actas-emp', 'الموظف'],
    ['admin-tab-select', 'قسم اللوحة'],
  ];

  it.each(cases)('#%s has aria-label "%s"', (id, label) => {
    const re = new RegExp(
      `<(?:select|input) id="${id}" aria-label="${label}"`,
    );
    expect(html).toMatch(re);
  });

  it('keeps RTL Arabic document shell', () => {
    expect(html).toMatch(/<html[^>]*lang="ar"[^>]*dir="rtl"/);
  });
});
