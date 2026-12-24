// جولة 4 — عيوب سهولة R4-D601..D605 (فحص واجهة ثابت + سلوك مستخرج):
// D601 خانات منح منتجات منفصلة ترسل المختار فقط وتعرض الحالي بدقة؛
// D602 «خدمة» تخفي/تعطّل حقول المنتج وتعود مع «منتج»؛
// D603 مقاسات الأزياء إلزامية بعلامة * وتركيز عند الرفض؛
// D604 كتلة سكربت Excel داخل body بإغلاق واحد وكتل 41/41؛
// D605 مقاسات w45-p-sizes (تعديل المالك) إلزامية للأزياء فقط كـ D603؛
// D606 رسالة 403 العربية المحددة من الخادم تظهر كما هي (لا النص العام
// المضلّل) والإنجليزية تبقى بالنص العام؛
// D607 خدمة نشاط الأزياء بلا مقاسات: الحقل مخفي/معطّل والحفظ لا يطالب
// بها (منتج الأزياء يبقى مطالبًا، وغير الأزياء لا يُطالب أصلًا).
// بلا DB/HTTP — يقرأ frontend/index.html فقط.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

function evalCode<T>(code: string): T {
  return vm.runInNewContext(code, {}) as T;
}
const __escJsSrc =
  "function escJs(s){ return String(s==null?'':s).replace(/\\\\/g,'\\\\\\\\').replace(/'/g,\"\\\\'\").replace(/\\r/g,'\\\\r').replace(/\\n/g,'\\\\n').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\"/g,'&quot;'); }";
const __dnPickContentSrc =
  "function dnPickContent(ar, en){ return ar || en || ''; }";
function evalFactory<T>(params: string[], body: string): T {
  return evalCode<T>(
    `(function(${params.join(',')}){ ${__escJsSrc}\nfunction escU(s){ return '<bdi data-no-i18n data-user-content>'+esc(s)+'</bdi>'; }\n${__dnPickContentSrc}\n${body} })`,
  );
}

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}

// استخراج تعريفات الواجهة الفعلية وتشغيلها كما هي (لا نسخ منطق).
const teamPerms = evalCode<Array<{ key: string; label: string }>>(
  `(function(){ ${extract(/var TEAM_PERMS = \[[\s\S]*?\n\];/)}; return TEAM_PERMS; })()`,
);
const w4TeamPerm = evalCode<Record<string, string[]>>(
  `(function(){ ${extract(/var W4_TEAM_PERM = \{[\s\S]*?\n\};/)}; return W4_TEAM_PERM; })()`,
);
type MemberPerms = { perms: Record<string, boolean> };
const teamPermOn = evalCode<(m: MemberPerms, key: string) => boolean>(
  `(function(){ ${extract(/function teamPermOn\(m, key\)\{[\s\S]*?\n\}/)}; return teamPermOn; })()`,
);

// محاكاة حلقتي المنح الفعليتين: الإضافة تقرأ الخانات المعلّمة،
// والتعديل يعيد بناء الأكواد من حالة العضو المعروضة (teamPermOn).
function grantCodes(checked: string[]): string[] {
  const perms: string[] = [];
  teamPerms.forEach((p) => {
    if (checked.indexOf(p.key) > -1 && w4TeamPerm[p.key]) {
      perms.push(...w4TeamPerm[p.key]);
    }
  });
  return perms;
}
function memberCodes(m: MemberPerms): string[] {
  const perms: string[] = [];
  teamPerms.forEach((p) => {
    if (teamPermOn(m, p.key) && w4TeamPerm[p.key]) {
      perms.push(...w4TeamPerm[p.key]);
    }
  });
  return perms;
}

describe('R4-D601 — منح صلاحيات المنتجات خانات منفصلة', () => {
  it('ثلاث خانات إضافة/تعديل/مسح ولا خانة manageProducts واحدة', () => {
    const keys = teamPerms.map((p) => p.key);
    expect(keys).toContain('createProducts');
    expect(keys).toContain('updateProducts');
    expect(keys).toContain('deleteProducts');
    expect(keys).not.toContain('manageProducts');
    const labels = teamPerms.map((p) => p.label);
    expect(labels).toContain('إضافة منتجات');
    expect(labels).toContain('تعديل المنتجات');
    expect(labels).toContain('مسح المنتجات');
    // باقي الصلاحيات كما هي بلا كسر
    // R4-D453/P-01: حزمتا الحجوزات/الإيصالات فُصلتا خاناتٍ مفردة
    // كما فُصلت المنتجات هنا — لم تعدا خانتي منح.
    for (const k of [
      'viewOrders',
      'updateOrderStatus',
      'viewBookings',
      'cancelBookings',
      'rescheduleBookings',
      'viewPayments',
      'confirmOrderReceipts',
      'confirmBookingReceipts',
    ]) {
      expect(keys).toContain(k);
    }
  });
  it('كل خانة ترسل كودها وحدها — «إضافة فقط» ممكنة', () => {
    expect(w4TeamPerm.createProducts).toEqual(['products.create']);
    expect(w4TeamPerm.updateProducts).toEqual(['products.update']);
    expect(w4TeamPerm.deleteProducts).toEqual(['products.delete']);
    expect(html).not.toContain(
      "manageProducts: ['products.create', 'products.update', 'products.delete']",
    );
    expect(grantCodes(['createProducts'])).toEqual(['products.create']);
    expect(grantCodes(['updateProducts'])).toEqual(['products.update']);
    expect(grantCodes(['deleteProducts'])).toEqual(['products.delete']);
    expect(grantCodes(['viewOrders', 'createProducts'])).toEqual([
      'orders.view',
      'products.create',
    ]);
    expect(
      grantCodes(['createProducts', 'updateProducts', 'deleteProducts']),
    ).toEqual(['products.create', 'products.update', 'products.delete']);
    expect(grantCodes([])).toEqual([]);
  });
  it('الحالة الحالية تُعرض بدقة عند التعديل (جزئية وقديمة)', () => {
    const createOnly = { perms: { createProducts: true } };
    expect(teamPermOn(createOnly, 'createProducts')).toBe(true);
    expect(teamPermOn(createOnly, 'updateProducts')).toBe(false);
    expect(teamPermOn(createOnly, 'deleteProducts')).toBe(false);
    expect(memberCodes(createOnly)).toEqual(['products.create']);
    // عضو قديم بخانة واحدة: الثلاثة ظاهرة ممنوحة حتى تُضبط خانة صراحة
    const legacy = { perms: { manageProducts: true } };
    expect(memberCodes(legacy)).toEqual([
      'products.create',
      'products.update',
      'products.delete',
    ]);
    const legacyMinusDelete = {
      perms: { manageProducts: true, deleteProducts: false },
    };
    expect(memberCodes(legacyMinusDelete)).toEqual([
      'products.create',
      'products.update',
    ]);
    // بطاقتا العضو (القديمة والفعالة) تعرضان عبر teamPermOn
    expect(
      html.split('teamPermOn(m, p.key)').length - 1,
    ).toBeGreaterThanOrEqual(3);
    // تبديل خانة لعضو قديم يثبّت الثلاثة قبل الإرسال فلا يسقط كود
    expect(html).toContain(
      'if(m.perms[k] === undefined && m.perms.manageProducts) m.perms[k] = true;',
    );
  });
});

describe('R4-D602 — اختيار «خدمة» يخفي حقول المنتج', () => {
  function fakeDom(kind: string) {
    type El = {
      id: string;
      value: string;
      disabled: boolean;
      style: { display?: string };
      textContent: string;
    };
    const els: Record<string, El> = {};
    const mk = (id: string) =>
      (els[id] = {
        id,
        value: '',
        disabled: false,
        style: {},
        textContent: '',
      });
    [
      'pf-kind',
      'pf-old-wrap',
      'pf-qty-wrap',
      'pf-stock-wrap',
      'pf-unit-wrap',
      'pf-color-wrap',
      'pf-sizes-wrap',
      'pf-old',
      'pf-quantity-type',
      'pf-stock',
      'pf-stock-hint',
      'pf-unit',
      'pf-color',
      'pf-sizes',
    ].forEach(mk);
    els['pf-kind'].value = kind;
    els['pf-quantity-type'].value = 'limited';
    const document = { getElementById: (id: string) => els[id] || null };
    const run = evalFactory<
      (document: { getElementById: (id: string) => El | null }) => () => void
    >(
      ['document'],
      `${extract(/function pfKindToggle\(\)\{[\s\S]*?\n\}/)}\n` +
        `${extract(/function pfQtyTypeToggle\(\)\{[\s\S]*?\n\}/)}\n` +
        'return pfKindToggle;',
    );
    return { els, toggle: run(document) };
  }
  it('خدمة: إخفاء/تعطيل قبل الخصم والكمية والمخزون والوحدة واللون', () => {
    const { els, toggle } = fakeDom('service');
    toggle();
    for (const w of [
      'pf-old-wrap',
      'pf-qty-wrap',
      'pf-stock-wrap',
      'pf-unit-wrap',
      'pf-color-wrap',
      'pf-sizes-wrap',
    ]) {
      expect(els[w].style.display).toBe('none');
    }
    for (const f of [
      'pf-old',
      'pf-quantity-type',
      'pf-stock',
      'pf-unit',
      'pf-color',
      'pf-sizes',
    ]) {
      expect(els[f].disabled).toBe(true);
    }
  });
  it('منتج: الحقول تعود والمخزون حسب نوع الكمية', () => {
    const { els, toggle } = fakeDom('service');
    toggle();
    els['pf-kind'].value = 'product';
    toggle();
    for (const w of [
      'pf-old-wrap',
      'pf-qty-wrap',
      'pf-stock-wrap',
      'pf-unit-wrap',
      'pf-color-wrap',
      'pf-sizes-wrap',
    ]) {
      expect(els[w].style.display).toBe('');
    }
    expect(els['pf-sizes'].disabled).toBe(false);
    expect(els['pf-stock'].disabled).toBe(false); // كمية محدودة
    els['pf-quantity-type'].value = 'open';
    toggle();
    expect(els['pf-stock'].disabled).toBe(true); // كمية مفتوحة
    expect(els['pf-old'].disabled).toBe(false);
  });
  it('الربط في النموذج والحفظ: onchange وبعد الرسم وتجاهل المخفي', () => {
    // prio/ease-ui F6: aria-required mirrors the visual * on pf-kind.
    expect(html).toContain(
      '<select id="pf-kind" onchange="pfKindToggle()" aria-required="true">',
    );
    expect(html).toContain(
      // +aiImgInit() in the same post-render tick (AI product image).
      'setTimeout(function(){ try{ pfKindToggle(); }catch(e){ if(typeof dnCatchLog===typeof String)dnCatchLog(e); } try{ aiImgInit(); }catch(e){ if(typeof dnCatchLog===typeof String)dnCatchLog(e); } }, 0);',
    );
    for (const id of [
      'pf-old-wrap',
      'pf-qty-wrap',
      'pf-stock-wrap',
      'pf-unit-wrap',
      'pf-color-wrap',
      'pf-sizes-wrap',
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    // الحفظ لا يفحص/يرسل حقول المنتج للخدمة، والسعر>0 والوصف باقيان
    expect(html).toContain(
      "if(kind === 'service'){ oldRaw = ''; oldPrice = null; stock = 0; unitVal = 'piece'; sizesArr = []; }",
    );
    expect(html).toContain('اكتب سعرًا صحيحًا أكبر من صفر (بالجنيه).');
    expect(html).toContain('الوصف اختياري في الإضافة السريعة');
  });
});

describe('R4-D603 — مقاسات الأزياء اختيارية في الإضافة السريعة (Ahmed 2026-12-15)', () => {
  it('التسمية اختيارية والحقل بلا required', () => {
    expect(html).toContain(
      '<label for="pf-sizes">المقاسات المتاحة (اختياري — لأقسام الملابس والعبايات بس)</label>',
    );
    expect(html).not.toContain('<input id="pf-sizes" required ');
  });
  it('لا رفض لمنتج أزياء بلا مقاسات — تُكمل بعدين', () => {
    expect(html).toContain('المقاسات اختيارية في الإضافة السريعة');
    expect(html).not.toContain('منتجات الأزياء تحتاج مقاسات');
  });
});

describe('R4-D605 — مقاسات تعديل المالك (w45-p-sizes) إلزامية للأزياء فقط', () => {
  // استخراج الدوال الفعلية وتشغيلها كما هي (لا نسخ منطق).
  const helperSrc = extract(
    /function w45ProductSizesRequired\(p\)\{[\s\S]*?\n\}/,
  );
  const parseSrc = extract(/function parseSizesList\(raw\)\{[\s\S]*?\n\}/);
  const editSrc = extract(
    /function w45EditProduct\(pid\)\{[\s\S]*?\n\}\nfunction w45SaveProduct/,
  ).replace(/\nfunction w45SaveProduct$/, '');
  const saveSrc = extract(
    /function w45SaveProduct\(pid, isUuid\)\{[\s\S]*?\n\}\nfunction w45AskDeleteProduct/,
  ).replace(/\nfunction w45AskDeleteProduct$/, '');
  const bizOf = (id: string) =>
    (
      ({
        fashionBiz: { id, cat: 'fashion' },
        foodBiz: { id, cat: 'food' },
      }) as Record<string, { id: string; cat: string }>
    )[id] || null;
  const esc = (x: unknown) =>
    x == null
      ? ''
      : typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean'
        ? String(x)
        : '';

  type Product = {
    id: string;
    biz: string;
    cat: string;
    name: string;
    desc?: string;
    price?: number;
    stock?: number;
    sizes: string[];
  };
  function renderEdit(p: Product): string {
    let modal = '';
    const run = evalFactory<
      (
        S: { products: Product[] },
        bizOfFn: typeof bizOf,
        escFn: typeof esc,
        escJsFn: typeof esc,
        guardCode: () => boolean,
        openModal: (h: string) => void,
        toast: () => void,
      ) => (pid: string) => void
    >(
      // w45EditProduct also calls escJs (added after this spec was
      // written) — inject the same escaper or the eval dies.
      ['S', 'bizOf', 'esc', 'escJs', 'guardCode', 'openModal', 'toast'],
      `${helperSrc}\n${editSrc}\nreturn w45EditProduct;`,
    );
    run(
      { products: [p] },
      bizOf,
      esc,
      esc,
      () => false,
      (h: string) => {
        modal = h;
      },
      () => undefined,
    )(p.id);
    return modal;
  }
  function runSave(p: Product, sizes: string) {
    type SaveEl = {
      id: string;
      value: string;
      checked: boolean;
      focused: boolean;
      focus: () => void;
    };
    const els: Record<string, SaveEl> = {};
    const mk = (id: string, value: string) => {
      const el: SaveEl = {
        id,
        value,
        checked: true,
        focused: false,
        focus() {
          el.focused = true;
        },
      };
      els[id] = el;
      return el;
    };
    mk('w45-p-name', p.name);
    mk('w45-p-desc', 'وصف');
    mk('w45-p-price', '100');
    mk('w45-p-stock', '5');
    mk('w45-p-sizes', sizes);
    mk('w45-p-quantity-type', 'limited');
    mk('w45-p-avail', '');
    const toasts: string[] = [];
    let closed = false;
    const document = { getElementById: (id: string) => els[id] || null };
    const run = evalFactory<
      (
        S: { products: Product[] },
        bizOfFn: typeof bizOf,
        document: { getElementById: (id: string) => SaveEl | null },
        toast: (m: string) => void,
        saveState: () => void,
        closeModal: () => void,
        render: () => void,
      ) => (pid: string, isUuid: boolean) => void
    >(
      ['S', 'bizOf', 'document', 'toast', 'saveState', 'closeModal', 'render'],
      `${parseSrc}\n${helperSrc}\n${saveSrc}\nreturn w45SaveProduct;`,
    );
    run(
      { products: [p] },
      bizOf,
      document,
      (m: string) => toasts.push(m),
      () => undefined,
      () => {
        closed = true;
      },
      () => undefined,
    )(p.id, false);
    return { els, toasts, closed: () => closed };
  }

  it('المقاسات اختيارية للكل (Ahmed 2026-12-15 إضافة سريعة)', () => {
    const req = evalFactory<
      (
        bizOfFn: typeof bizOf,
      ) => (p: { biz: string; cat: string; kind?: string } | null) => boolean
    >(
      ['bizOf'],
      `${helperSrc}\nreturn w45ProductSizesRequired;`,
    )(bizOf);
    expect(req({ biz: 'fashionBiz', cat: 'fashion' })).toBe(false);
    expect(req({ biz: 'missing', cat: 'fashion' })).toBe(false);
    expect(req({ biz: 'foodBiz', cat: 'food' })).toBe(false);
    // R4-D607: خدمة في نشاط أزياء لا تُطالب بالمقاسات في تعديل المالك
    expect(req({ biz: 'fashionBiz', cat: 'fashion', kind: 'service' })).toBe(
      false,
    );
    expect(req({ biz: 'fashionBiz', cat: 'fashion', kind: 'product' })).toBe(
      false,
    );
    expect(req({ biz: 'missing', cat: '' })).toBe(false);
    expect(req(null)).toBe(false);
  });
  it('الأزياء: التسمية بلا * والحقل بلا required (اختيارية)', () => {
    const fashion = renderEdit({
      id: 'p1',
      biz: 'fashionBiz',
      cat: 'fashion',
      name: 'عباية',
      desc: 'د',
      price: 100,
      stock: 5,
      sizes: [],
    });
    expect(fashion).toContain(
      '<label for="w45-p-sizes">المقاسات المتاحة (للملابس والعبايات — افصل بفاصلة)</label>',
    );
    expect(fashion).not.toContain('<input id="w45-p-sizes" required');
    const food = renderEdit({
      id: 'p2',
      biz: 'foodBiz',
      cat: 'food',
      name: 'كفتة',
      desc: 'د',
      price: 100,
      stock: 5,
      sizes: [],
    });
    expect(food).toContain(
      '<label for="w45-p-sizes">المقاسات المتاحة (للملابس والعبايات — افصل بفاصلة)</label>',
    );
    expect(food).not.toContain('<input id="w45-p-sizes" required');
  });
  it('حفظ أزياء بلا مقاسات يمر (تُكمل بعدين) — وبمقاسات يمر كمان', () => {
    const p = {
      id: 'p1',
      biz: 'fashionBiz',
      cat: 'fashion',
      name: 'عباية',
      sizes: [] as string[],
    };
    const bad = runSave({ ...p }, '  ، ');
    expect(bad.toasts.join(' ')).not.toContain('تحتاج مقاسات');
    expect(bad.closed()).toBe(true);
    const ok = runSave({ ...p }, '52، 54');
    expect(ok.closed()).toBe(true);
    expect(ok.toasts.join(' ')).toContain('تم حفظ تعديل المنتج');
  });
  it('حفظ غير الأزياء بلا مقاسات يمر كما كان (لا سلوك جديد)', () => {
    const r = runSave(
      { id: 'p2', biz: 'foodBiz', cat: 'food', name: 'كفتة', sizes: [] },
      '',
    );
    expect(r.closed()).toBe(true);
    expect(r.toasts.join(' ')).not.toContain('تحتاج مقاسات');
  });
});

describe('R4-D606 — رسالة 403 العربية المحددة تظهر كما هي', () => {
  const srvErrMsg = evalCode<
    (
      err: { status?: number; message?: string; isNetwork?: boolean } | null,
      fb: string,
    ) => string
  >(
    `(function(){ ${extract(/function srvErrMsg\(err, fallback\)\{[\s\S]*?\n\}/)}; return srvErrMsg; })()`,
  );
  it('403 عربي محدد (صلاحية منتجات) يصل المستخدم حرفيًا', () => {
    const m =
      'ماعندكش صلاحية إضافة منتجات (الصلاحية المطلوبة: products.create)';
    expect(srvErrMsg({ status: 403, message: m }, 'fb')).toBe(m);
    const m2 =
      'ماعندكش صلاحية تنفيذ هذا الإجراء (الصلاحية المطلوبة: products.delete)';
    expect(srvErrMsg({ status: 403, message: m2 }, 'fb')).toBe(m2);
  });
  it('403 إنجليزي يبقى بالنص العام العربي — لا تسريب إنجليزية', () => {
    for (const m of [
      'Not your vendor',
      'Not your product',
      'Missing permission(s): products.create (role: customer)',
    ]) {
      const out = srvErrMsg({ status: 403, message: m }, 'fb');
      expect(out).toContain('ماعندكش صلاحية تنفيذ هذا الإجراء');
      expect(out).not.toContain(m);
    }
    // حماية حساب المالك الإنجليزية تبقى بترجمتها (فرع delete لغير العربي)
    expect(
      srvErrMsg(
        { status: 403, message: 'Cannot delete the protected owner account' },
        'fb',
      ),
    ).toBe('ماينفعش مسح حساب مالك المنصة');
    // اتحاد الدمج: العربية المحمية من الخادم (PROTECTED_ACCOUNT_MESSAGE)
    // تترجم لحماية المالك لا تمر كرسالة صلاحية عامة
    expect(
      srvErrMsg(
        { status: 403, message: 'الحساب ده محمي وماينفعش يتمسح' },
        'fb',
      ),
    ).toBe('ماينفعش مسح حساب مالك المنصة');
    expect(srvErrMsg({ status: 403, message: '' }, 'fb')).toContain(
      'ماعندكش صلاحية تنفيذ هذا الإجراء',
    );
  });
  it('باقي الحالات كما هي: 400 عربي يمر والشبكة برسالتها', () => {
    expect(
      srvErrMsg({ status: 400, message: 'السعر لازم أكبر من صفر' }, 'fb'),
    ).toBe('السعر لازم أكبر من صفر');
    expect(srvErrMsg({ isNetwork: true, message: 'x' }, 'fb')).toContain(
      'ماقدرناش نتصل بالمنصة',
    );
  });
  it('مسارات المنتج (حفظ/حذف/تفعيل) تمر عبر srvErrMsg فتصلها الرسالة', () => {
    for (const fb of [
      'ماقدرناش نحفظ المنتج',
      'ماقدرناش نإضافة المنتج',
      'ماقدرناش نمسح المنتج',
      'ماقدرناش نغيّر حالة المنتج',
    ]) {
      expect(html).toContain(`srvErrMsg(err, '${fb}`);
    }
  });
});

describe('R4-D607 — مقاسات الأزياء اختيارية (Ahmed 2026-12-15)', () => {
  it('لا حارس مقاسات في حفظ التاجر ولا required على الحقل', () => {
    expect(html).not.toContain(
      "if(kind !== 'service' && b.cat==='fashion' && !sizesArr.length){",
    );
    expect(html).toContain('<div class="field" id="pf-sizes-wrap"');
    expect(html).not.toContain('<input id="pf-sizes" required ');
    expect(html).toContain(
      'bizOf(VENDOR_BIZ).cat===\'fashion\') ? \'<div class="field" id="pf-sizes-wrap"',
    );
  });
});

describe('R4-D604 — بنية HTML سليمة وسكربت Excel داخل body', () => {
  it('إغلاق body/html واحد وكتل سكربت 44/44', () => {
    // 41 + AR/EN switch head script (_l) + i18n engine block (2026-12-15)
    expect(html.split('</body>').length - 1).toBe(1);
    expect(html.split('</html>').length - 1).toBe(1);
    const lines = html.split('\n').map((l) => l.trim());
    // Count real blocks by line shape: the head clickjacking/lang
    // block and the theme block open and close on content lines, and
    // a '<script>' inside a comment must not count.
    const opens = lines.filter((l) => l.startsWith('<script>')).length;
    const closes = lines.filter((l) => l.endsWith('</script>')).length;
    expect(opens).toBe(45); // merge re-sum: +content-i18n block, one engine
    expect(closes).toBe(45);
    // لا محتوى بعد </html> إلا فراغ
    expect(html.slice(html.indexOf('</html>') + '</html>'.length).trim()).toBe(
      '',
    );
  });
  it('وظيفة Excel كما هي وقبل إغلاق body', () => {
    const bodyEnd = html.indexOf('</body>');
    for (const fn of [
      'function prodImportBiz()',
      'function downloadProductTemplate()',
      'function importProductsExcel()',
      'function prodImportResultHTML()',
    ]) {
      expect(html).toContain(fn);
      expect(html.indexOf(fn)).toBeLessThan(bodyEnd);
    }
  });
});
