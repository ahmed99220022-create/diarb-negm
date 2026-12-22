// Gate-fix 2026-12-13 — دبابيس مصدر الواجهة لعيوب بوابة الإطلاق
// (تقرير final-gate-frontend): كتالوج الضيف العالق، وقوع الإقلاع
// renderHome، زر إيصال الصورة المعطّل، وطلبات المستحقات 403.
// السلوك نفسه مُتحقق منه في متصفح حقيقي محلي (stub API)؛ هنا تثبيت
// نصي على نمط بقية *-frontend.spec.ts حتى لا يرجع أي إصلاح بصمت.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function sliceBetween(start: string, end: string): string {
  const a = HTML.indexOf(start);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(end, a + start.length);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('gate-fix frontend — guest catalog / boot / receipt / dues', () => {
  it('P1: enterApp يرسم ويضمن الكتالوج عند غياب شاشة مستعادة', () => {
    const body = sliceBetween('function enterApp(){', 'function setRole(r){');
    expect(body).toContain('__restored = !!dnRestoreScreen()');
    expect(body).toContain(
      "if(!__restored){ try{ if(typeof render === 'function') render(); }catch(e){ if(typeof dnCatchLog===typeof String)dnCatchLog(e); } }",
    );
    expect(body).toContain(
      "if(typeof dnEnsureCatalog === 'function') dnEnsureCatalog();",
    );
    // الدخول قبل تركيب غلاف الكتالوج الكسول يُضمن عند التركيب نفسه
    expect(HTML).toContain('if(window.__dnEntered) dnEnsureCatalog();');
  });

  it('boot: render() يؤجل بدل الوقوع قبل تعريف renderHome', () => {
    const body = sliceBetween('function render(){', '/* F32 (search-export)');
    const guard = body.indexOf("typeof renderHome !== 'function'");
    expect(guard).toBeGreaterThan(-1);
    expect(body).toContain("document.readyState === 'loading'");
    expect(body).toContain('__dnRenderDeferred');
    // الحارس قبل أي رسم فعلي في #app
    expect(guard).toBeLessThan(body.indexOf('app.innerHTML'));
  });

  it('receipt: زر الإرسال يُعاد تقييمه بعد وصول الصورة فعليًا', () => {
    const body = sliceBetween(
      'function onImgPicked(key, input){',
      'function clearImg(key){',
    );
    const stored = body.indexOf('IMG_TMP[key] = cv.toDataURL');
    const refresh = body.indexOf('w3RefreshReceiptSubmit()');
    expect(stored).toBeGreaterThan(-1);
    // إعادة التقييم بعد الحفظ غير المتزامن، لا متزامنةً مع الاختيار بس
    expect(refresh).toBeGreaterThan(stored);
  });

  it('dues: لا طلب /admin/reports/dues بلا صلاحية admin.reports', () => {
    const body = sliceBetween(
      'function w11LoadDues(){',
      'function w11RefreshDues(){',
    );
    const gate = body.indexOf("!hasCode('admin.reports')");
    const call = body.indexOf("apiGet('/admin/reports/dues'");
    expect(gate).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(gate);
    expect(body).toContain('return Promise.resolve(null);');
  });
});
