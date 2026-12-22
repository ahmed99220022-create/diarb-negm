// Company-task delete — live re-check 2026-12-08, build 73a9696.
//
// السبب الجذري: زر «حذف نهائيًا» (شريحة الفجوات، fix-finish-gaps)
// يفتح w6ConfirmDo بـ kind = 'company-task'، لكن w6ResolveDelRecord
// لم يكن فيه فرع لهذا النوع إطلاقًا — فحارس التأكيد في w6ConfirmRun
// كان يحصل على null لكل مهمة شركة ويُلغي الحذف برسالة «لم يعد هذا
// السجل موجودًا» قبل أن يعمل run() أصلًا، فتبقى المهمة في القائمة حتى
// بعد تحديث الصفحة. الخادم نفسه (DELETE /admin/company-tasks/:id)
// سليم ومغطى باختبار fix-gaps.e2e-spec.ts (GAPS-1).
//
// هذا الملف يثبّت الإصلاح سلوكيًا: يُستخرج كود الواجهة الحقيقي من
// frontend/index.html ويُنفَّذ في vm مع بدائل (stubs) للاعتماديات،
// فيُختبر مسار الحذف الكامل (زر → تأكيد → apiDelete) لا مجرد النص.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

// كتل الكود الحقيقية المستخرجة من الصفحة (بالترتيب الذي تُنفَّذ به).
const RESOLVER_SRC = slice(
  'function w6ResolveDelRecord(kind, id){',
  '/* R9/D1: مقبرة الحذف',
);
const TOMBSTONE_SRC = slice('var __w9deleted = {};', 'function w6ConfirmDo(');
const CONFIRM_SRC = slice(
  'function w6ConfirmDo(title, textHtml, btnLabel, spec){',
  'function w6AskDeleteVendor(id){',
);
const DELETE_HANDLER_SRC = slice(
  'function w6AskDeleteCompanyTask(taskId){',
  'var editingNews = null;',
);
// Delete handler now gates on the real guardCode/hasCode — extract both;
// the owner sandbox below passes as a real owner session, as in the page.
const GUARD_SRC = slice('function hasCode(code){', '/* أحمد (2026-12-15):');

const TASK_UUID = 'a96d16fe-1111-4222-8333-444455556666';

// escU الفعلية من الصفحة (استخراج harness كان ناقصًا: الكود
// المستخرج يناديها فمات بـ ReferenceError قبل أي assertion).
const escU = vm.runInNewContext(
  slice('function esc(s){', '/* ADV6-UI P2-7') +
    slice('function escU(s){', '/* محتوى مترجم') +
    '; escU',
) as (s: string | number | null | undefined) => string;

function makeSandbox() {
  const calls: {
    apiDelete: string[];
    toasts: string[];
    sticky: string[];
    modals: string[];
    renders: number;
  } = {
    apiDelete: [],
    toasts: [],
    sticky: [],
    modals: [],
    renders: 0,
  };
  const sandbox: Record<string, unknown> = {
    console,
    actingAs: null,
    denyPerm: () => undefined,
    S: {
      isOwner: true,
      internalTasks: [
        {
          id: TASK_UUID,
          no: 'TSK-a96d16fe',
          title: 'Test task — delete check Dec 8 2026',
          status: 'new',
        },
        {
          id: '0caa8319-7777-4888-9999-000011112222',
          no: 'TSK-0caa8319',
          title: 'اختبار مهمة داخلية جديدة',
          status: 'new',
        },
        { id: 'tsk-local-1', no: 'TSK-101', title: '', status: 'new' },
      ],
      reports: [{ id: 'rp-1', no: 'RP-101' }],
    },
    W4: {},
    window: {},
    __w6confirmSeq: 0,
    __w6confirmRegistry: {},
    bizOf: () => null,
    esc: (s: string | number | null | undefined) => String(s ?? ''),
    escU,
    icon: () => '',
    openModal: (html: string) => {
      calls.modals.push(html);
    },
    closeModal: () => undefined,
    toast: (msg: string) => {
      calls.toasts.push(String(msg));
    },
    toastSticky: (msg: string) => {
      calls.sticky.push(String(msg));
    },
    render: () => {
      calls.renders++;
    },
    saveState: () => undefined,
    apiDelete: (p: string) => {
      calls.apiDelete.push(p);
      return Promise.resolve({ deleted: true });
    },
    w4SyncTasks: () => Promise.resolve([]),
    w4IsOwner: () => true,
    w7EffectiveOwner: () => true,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    GUARD_SRC +
      '\n' +
      RESOLVER_SRC +
      '\n' +
      TOMBSTONE_SRC +
      '\n' +
      CONFIRM_SRC +
      '\n' +
      DELETE_HANDLER_SRC,
    ctx,
  );
  return { ctx, calls, sandbox };
}

function openDeleteDialog(ctx: vm.Context): string {
  const fn = (
    ctx as unknown as { w6AskDeleteCompanyTask: (id: string) => void }
  ).w6AskDeleteCompanyTask;
  fn(TASK_UUID);
  const registry = (
    ctx as unknown as {
      __w6confirmRegistry: Record<string, { run: () => void }>;
    }
  ).__w6confirmRegistry;
  const tokens = Object.keys(registry);
  expect(tokens).toHaveLength(1);
  return tokens[0];
}

function fakeConfirmButton(token: string, id: string) {
  return {
    disabled: false,
    innerHTML: '',
    getAttribute: (a: string) =>
      a === 'data-del-token' ? token : a === 'data-del-id' ? id : null,
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('Company-task delete — confirm-time resolver (live re-check 2026-12-08)', () => {
  it('source pin: w6ResolveDelRecord has a company-task branch resolving from S.internalTasks', () => {
    expect(RESOLVER_SRC).toContain("kind === 'company-task'");
    expect(RESOLVER_SRC).toContain('(S.internalTasks || [])');
    expect(RESOLVER_SRC).toContain("String(ct.title || ct.no || '')");
  });

  it('source pin: the delete handler still opens the confirm with kind company-task', () => {
    expect(DELETE_HANDLER_SRC).toContain("kind: 'company-task'");
    expect(DELETE_HANDLER_SRC).toContain(
      "apiDelete('/admin/company-tasks/' + taskId)",
    );
  });

  it('resolver: a listed company task resolves to {name: title}', () => {
    const { ctx } = makeSandbox();
    const resolve = (
      ctx as unknown as {
        w6ResolveDelRecord: (k: string, id: string) => { name: string } | null;
      }
    ).w6ResolveDelRecord;
    expect(resolve('company-task', TASK_UUID)).toEqual({
      name: 'Test task — delete check Dec 8 2026',
    });
  });

  it('resolver: title-less task resolves to its number (no), matching entry.name', () => {
    const { ctx } = makeSandbox();
    const resolve = (
      ctx as unknown as {
        w6ResolveDelRecord: (k: string, id: string) => { name: string } | null;
      }
    ).w6ResolveDelRecord;
    expect(resolve('company-task', 'tsk-local-1')).toEqual({ name: 'TSK-101' });
  });

  it('resolver: a genuinely missing task still resolves to null (guard kept)', () => {
    const { ctx } = makeSandbox();
    const resolve = (
      ctx as unknown as {
        w6ResolveDelRecord: (k: string, id: string) => unknown;
      }
    ).w6ResolveDelRecord;
    expect(resolve('company-task', 'no-such-id')).toBeNull();
  });

  it('resolver: the sibling user-report kind still resolves (no regression)', () => {
    const { ctx } = makeSandbox();
    const resolve = (
      ctx as unknown as {
        w6ResolveDelRecord: (k: string, id: string) => { name: string } | null;
      }
    ).w6ResolveDelRecord;
    expect(resolve('user-report', 'rp-1')).toEqual({ name: 'RP-101' });
  });

  it('full flow: click delete → confirm → DELETE /admin/company-tasks/:uuid, success toast, task gone', async () => {
    const { ctx, calls, sandbox } = makeSandbox();
    const token = openDeleteDialog(ctx);
    const run = (ctx as unknown as { w6ConfirmRun: (b: unknown) => void })
      .w6ConfirmRun;
    run(fakeConfirmButton(token, TASK_UUID));
    await tick();
    await tick();
    expect(calls.apiDelete).toEqual(['/admin/company-tasks/' + TASK_UUID]);
    expect(calls.toasts).toContain('اتمسح المهمة نهائي.'); // RTL wave: نفس الرسالة بالصياغة المصرية
    expect(calls.toasts.join(' ')).not.toContain('مبقاش هذا السجل موجودًا'); // RTL wave: نفس رسالة الحارس بالصياغة المصرية
    const tasks = (sandbox.S as { internalTasks: { id: string }[] })
      .internalTasks;
    expect(tasks.some((t) => t.id === TASK_UUID)).toBe(false);
    expect(
      tasks.some((t) => t.id === '0caa8319-7777-4888-9999-000011112222'),
    ).toBe(true);
  });

  it('full flow: task removed between open and confirm → guard cancels, no DELETE', async () => {
    const { ctx, calls, sandbox } = makeSandbox();
    const token = openDeleteDialog(ctx);
    // The record genuinely disappears while the dialog is open.
    (sandbox.S as { internalTasks: { id: string }[] }).internalTasks = (
      sandbox.S as { internalTasks: { id: string }[] }
    ).internalTasks.filter((t) => t.id !== TASK_UUID);
    const run = (ctx as unknown as { w6ConfirmRun: (b: unknown) => void })
      .w6ConfirmRun;
    run(fakeConfirmButton(token, TASK_UUID));
    await tick();
    expect(calls.apiDelete).toEqual([]);
    expect(calls.toasts).toContain(
      'مبقاش هذا السجل موجودًا — اتلغى المسح وستُحدَّث القائمة.',
    ); // RTL wave
  });

  it('full flow: title changed between open and confirm → name guard cancels, no DELETE', async () => {
    const { ctx, calls, sandbox } = makeSandbox();
    const token = openDeleteDialog(ctx);
    const task = (
      sandbox.S as { internalTasks: { id: string; title: string }[] }
    ).internalTasks.find((t) => t.id === TASK_UUID);
    if (task) task.title = 'عنوان مختلف تمامًا';
    const run = (ctx as unknown as { w6ConfirmRun: (b: unknown) => void })
      .w6ConfirmRun;
    run(fakeConfirmButton(token, TASK_UUID));
    await tick();
    expect(calls.apiDelete).toEqual([]);
    expect(
      calls.toasts.some((m) => m.indexOf('تغيّرت بيانات هذا السجل') > -1),
    ).toBe(true);
  });
});
