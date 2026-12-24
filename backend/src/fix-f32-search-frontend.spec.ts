// F32 search-export — frontend pieces lost in merges, restored 2026-12-10.
//
// شريحة F32 (كوميت 422a2b4، فرع fix-f32-search) مدمجة ظاهريًا في main
// والباك إند موجود (بحث/ترقيم audit + users/search + ledger +
// notifications)، لكن أجزاء واجهة ضاعت في الدمجات اللاحقة: بحث
// منتجات/طلبات التاجر، بحث سجل التوصيلات و«مهامي»، بحث سجل التدقيق
// + «عرض سجلات أقدم»، «عرض المزيد» في دليل الأعضاء، ترقيم الاعتمادات
// 50/صفحة، «عرض حركات أقدم» في الدفتر، وتعريفا بحث الجرس
// (w45BellSearch/w45BellClearSearch — المستدعي كان موجودًا والبحث
// مكسورًا) + beforeId في تحميل الإشعارات الأقدم.
//
// هذا الملف يثبّت الاسترجاع سلوكيًا: يُستخرج كود الواجهة الحقيقي من
// frontend/index.html ويُنفَّذ في vm مع بدائل للاعتماديات، فتُختبر
// مسارات البحث/الترقيم نفسها لا مجرد وجود النص. القطع التي لم تضِع
// (تطبيع w45FilterCards/w6Match، استرجاع الاستعلامات، بحث المجمّع،
// CSV التقارير) والقطع المعاد تنفيذها خادميًا (CSV المالي: بلوك
// الاعتمادات في report.csv + زر دفتر منفصل ledger.csv) مثبّتة
// بنصوص مصدر حتى لا تُكسر أو تُكرَّر.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const BUDGET_EXPORT = fs.readFileSync(
  path.join(__dirname, 'finance', 'budget-export.ts'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

// w4SyncAudit now gates on the real hasCode('admin.audit') — extract it too
// (owner sandbox below passes as a real owner session, as in the page).
const HASCODE_SRC = slice(
  'function hasCode(code){',
  'function guardCode(code, label){',
);
const AUDIT_SRC =
  HASCODE_SRC + slice('function w4SyncAudit(){', '/* R19 (P19-2)');
const DIR_SRC = slice(
  'function w4DirSearch(showAll){',
  'function w4DirBaseRoleAr',
);
const BELL_SRC = slice(
  '/* F32 (search-export) مسترجعة: بحث الخادم في الجرس',
  '/* R18 (P18-21',
);
// R4-D451: صف الاعتماد يعرض الدور/الإجراء بتسميات عربية
// (roleLabelAr/actionLabelAr) — تُستخرج معه حتى يُنفَّذ كما في الصفحة.
const LABEL_AR_SRC = slice(
  'function arHasArabic',
  '/* ملخص تفاصيل سجل التدقيق',
);
const APPR_SRC =
  LABEL_AR_SRC +
  slice('var __wfinApprPage = 0;', 'function wfinCostsByCategoryHTML');
const LEDGER_MORE_SRC = slice(
  'function wfinLoadLedgerMore(view){',
  '/* التقرير الكامل',
);

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function baseSandbox(extra: Record<string, unknown> = {}) {
  const calls = {
    apiGet: [] as string[],
    renders: 0,
    modals: 0,
    toasts: [] as string[],
  };
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    window: {},
    W4: {},
    S: { isOwner: true },
    actingAs: null,
    esc: (s: unknown) =>
      s == null
        ? ''
        : typeof s === 'string' ||
            typeof s === 'number' ||
            typeof s === 'boolean'
          ? String(s)
          : '',
    escU: (s: unknown) =>
      '<bdi data-no-i18n data-user-content>' +
      (typeof s === 'string' || typeof s === 'number' || typeof s === 'boolean'
        ? String(s)
        : '') +
      '</bdi>',
    fmt: (n: unknown) => String(n),
    egp: (n: unknown) => String(n),
    w3FmtCairo: (t: unknown) => String(t),
    render: () => {
      calls.renders++;
    },
    toast: (m: string) => {
      calls.toasts.push(String(m));
    },
    w4LogErr: () => undefined,
    w4Err: () => undefined,
    w4IsOwner: () => true,
    w4OpenNotificationsModal: () => {
      calls.modals++;
    },
    apiGet: (url: string) => {
      calls.apiGet.push(url);
      return Promise.resolve([]);
    },
    ...extra,
  };
  const ctx = vm.createContext(sandbox);
  return { ctx, calls, sandbox };
}

describe('F32 restored — source pins (search inputs, buttons, grids)', () => {
  it.each([
    'w45-vendor-prod-q',
    'w45-vendor-prod-grid',
    'w45-vendor-ord-q',
    'w45-vendor-ord-grid',
    'w45-courier-hist-q',
    'w3-history-grid',
    'w45-mytasks-q',
    'wfin-mytasks-grid',
    'w45-audit-q',
  ])(
    '%s exists exactly once as an id and once as its label/grid reference',
    (id) => {
      expect(HTML.split(`id="${id}"`).length - 1).toBe(1);
    },
  );

  it('load-more buttons exist with their handlers', () => {
    expect(HTML).toContain(
      'onclick="w4LoadMoreAudit()">عرض سجلات أقدم</button>',
    );
    expect(HTML).toContain('onclick="w4DirMore()">عرض المزيد</button>');
    expect(HTML).toContain('>عرض حركات أقدم</button>');
    expect(HTML).toContain("wfinLoadLedgerMore(\\'' + escJs(view) + '\\')");
  });

  it('pieces that never got lost are still there (not duplicated)', () => {
    for (const marker of [
      'function w45FilterCards(',
      'function w45RestoreQueries(',
      'function w14ReportsExportCSV(',
      'id="w45-pool-q"',
      'id="w3-pool-grid"',
    ]) {
      expect(HTML.split(marker).length - 1).toBe(1);
    }
    // Arabic-normalised in-panel filter + panel search kept.
    expect(HTML).toContain('function w6Match(s, q){ var norm = (typeof normAr');
  });

  it('finance CSV completeness is the server-side reimplementation (approvals block + separate ledger export)', () => {
    expect(HTML).toContain("'/finance/export/report.csv'");
    expect(HTML).toContain("'/finance/export/ledger.csv'");
    expect(BUDGET_EXPORT).toContain('اعتمادات الموظفين');
    expect(BUDGET_EXPORT).toContain('دفتر العمليات المالية');
  });
});

describe('F32 restored — audit log server search + load older', () => {
  function auditSandbox(pages: unknown[][]) {
    let i = 0;
    const { ctx, calls, sandbox } = baseSandbox({
      apiGet: (url: string) => {
        calls.apiGet.push(url);
        return Promise.resolve(pages[Math.min(i++, pages.length - 1)]);
      },
    });
    vm.runInContext(AUDIT_SRC, ctx);
    return { ctx, calls, sandbox };
  }
  const rows = (n: number, start: number) =>
    Array.from({ length: n }, (_, k) => ({
      id: `a${start + k}`,
      createdAt: `2026-12-01T00:00:${String(start + k).padStart(2, '0')}Z`,
    }));

  it('first page sends q + limit=100 and flags hasMore on a full page', async () => {
    const { ctx, calls, sandbox } = auditSandbox([rows(100, 0)]);
    (sandbox.W4 as Record<string, unknown>)._auditQ = 'اعتماد';
    await (
      ctx as unknown as { w4SyncAudit: () => Promise<unknown> }
    ).w4SyncAudit();
    expect(calls.apiGet[0]).toBe(
      '/admin/audit-log?q=' + encodeURIComponent('اعتماد') + '&limit=100',
    );
    expect((sandbox.W4 as Record<string, unknown>)._auditHasMore).toBe(true);
  });

  it('load older appends by (createdAt,id) cursor with q, dedupes, clears hasMore on short page', async () => {
    const page2 = [
      ...rows(3, 100),
      { id: 'a99', createdAt: '2026-12-01T00:01:39Z' },
    ]; // a99 = dupe of last
    const { ctx, calls, sandbox } = auditSandbox([rows(100, 0), page2]);
    const W4 = sandbox.W4 as Record<string, unknown>;
    W4._auditQ = 'x';
    const c = ctx as unknown as {
      w4SyncAudit: () => Promise<unknown>;
      w4LoadMoreAudit: () => Promise<unknown>;
    };
    await c.w4SyncAudit();
    await c.w4LoadMoreAudit();
    expect(calls.apiGet[1]).toContain(
      'before=' + encodeURIComponent('2026-12-01T00:00:99Z'),
    );
    expect(calls.apiGet[1]).toContain('beforeId=a99');
    expect(calls.apiGet[1]).toContain('&q=x');
    const audit = W4.audit as { id: string }[];
    expect(audit).toHaveLength(103);
    expect(new Set(audit.map((a) => a.id)).size).toBe(103);
    expect(W4._auditHasMore).toBe(false);
    // No further fetch once exhausted.
    await c.w4LoadMoreAudit();
    expect(calls.apiGet).toHaveLength(2);
  });

  it('debounced search records the query and refetches page one', async () => {
    const { ctx, calls, sandbox } = auditSandbox([rows(2, 0)]);
    const search = (ctx as unknown as { w4AuditSearch: (el: unknown) => void })
      .w4AuditSearch;
    search({ id: 'w45-audit-q', value: ' دفع ' });
    expect((sandbox.W4 as Record<string, unknown>)._auditQ).toBe('دفع');
    expect(
      (
        (sandbox.window as Record<string, unknown>).__w45q as Record<
          string,
          string
        >
      )['w45-audit-q'],
    ).toBe(' دفع ');
    await sleep(500);
    expect(calls.apiGet).toEqual([
      '/admin/audit-log?q=' + encodeURIComponent('دفع') + '&limit=100',
    ]);
  });
});

describe('F32 restored — members directory «عرض المزيد» paging', () => {
  it('pages 50 at a time with offset, appends deduped, show-all resets state', async () => {
    const users = (n: number, start: number) =>
      Array.from({ length: n }, (_, k) => ({
        id: `u${start + k}`,
        fullName: `مستخدم ${start + k}`,
      }));
    const box = { innerHTML: '' };
    const inputs: Record<string, { value?: string; innerHTML?: string }> = {
      'w4-dir-q': { value: 'احمد' },
      'w4-dir-from': { value: '' },
      'w4-dir-to': { value: '' },
      'w4-dir-results': box,
    };
    let page = 0;
    const pages = [
      users(50, 0),
      [...users(10, 50), { id: 'u49', fullName: 'مكرر' }],
    ];
    const { ctx, calls, sandbox } = baseSandbox({
      document: { getElementById: (id: string) => inputs[id] || null },
      w4DirListHTML: () => '<p>الكل</p>',
      w6ClearDrafts: () => undefined,
      w4DirRowHTML: (u: { fullName: string }) => `<div>${u.fullName}</div>`,
      apiGet: (url: string) => {
        calls.apiGet.push(url);
        return Promise.resolve(pages[Math.min(page++, pages.length - 1)]);
      },
    });
    vm.runInContext(DIR_SRC, ctx);
    const c = ctx as unknown as {
      w4DirSearch: (all?: boolean) => void;
      w4DirMore: () => void;
    };
    c.w4DirSearch();
    await tick();
    await tick();
    expect(calls.apiGet[0]).toContain(
      '/admin/users/search?q=' +
        encodeURIComponent('احمد') +
        '&limit=50&offset=0',
    );
    expect(box.innerHTML).toContain('50 نتيجة');
    expect(box.innerHTML).toContain('عرض المزيد');
    c.w4DirMore();
    await tick();
    await tick();
    expect(calls.apiGet[1]).toContain('offset=50');
    expect(box.innerHTML).toContain('60 نتيجة');
    expect(box.innerHTML).not.toContain('عرض المزيد');
    expect(
      (sandbox.W4 as Record<string, unknown>)._dirResults as unknown[],
    ).toHaveLength(60);
    c.w4DirSearch(true);
    const W4 = sandbox.W4 as Record<string, unknown>;
    expect(W4._dirOffset).toBe(0);
    expect(W4._dirHasMore).toBe(false);
    expect(box.innerHTML).toBe('<p>الكل</p>');
  });
});

describe('F32 restored — bell server search + beforeId cursor', () => {
  it('search hits /notifications?q= into notifsSearch only; clear restores', async () => {
    const { ctx, calls, sandbox } = baseSandbox({
      apiGet: (url: string) => {
        calls.apiGet.push(url);
        return Promise.resolve([{ id: 'n9' }]);
      },
    });
    const W4 = sandbox.W4 as Record<string, unknown>;
    W4.notifs = [{ id: 'n1' }];
    vm.runInContext(BELL_SRC, ctx);
    const c = ctx as unknown as {
      w45BellSearch: (el: unknown) => void;
      w45BellClearSearch: () => void;
    };
    c.w45BellSearch({ id: 'w45-bell-q', value: 'انضمام' });
    await sleep(500);
    expect(calls.apiGet).toEqual([
      '/notifications?q=' + encodeURIComponent('انضمام') + '&limit=100',
    ]);
    expect(W4.notifsSearch).toEqual([{ id: 'n9' }]);
    expect(W4.notifs).toEqual([{ id: 'n1' }]); // unread badge source untouched
    c.w45BellClearSearch();
    expect(W4._bellSearchQ).toBe('');
    expect(W4.notifsSearch).toBeNull();
  });

  it('load older notifications sends beforeId of the oldest row (smallest id on tied createdAt)', async () => {
    const { ctx, calls, sandbox } = baseSandbox({
      apiGet: (url: string) => {
        calls.apiGet.push(url);
        return Promise.resolve([
          { id: 'n0', server: { createdAt: '2026-11-30T00:00:00Z' } },
        ]);
      },
    });
    const W4 = sandbox.W4 as Record<string, unknown>;
    W4._notifsHasMore = true;
    W4.notifs = [
      { id: 'n5', server: { createdAt: '2026-12-01T00:00:00Z' } },
      { id: 'n3', server: { createdAt: '2026-12-01T00:00:00Z' } },
      { id: 'n9', server: { createdAt: '2026-12-02T00:00:00Z' } },
    ];
    vm.runInContext(BELL_SRC, ctx);
    await (
      ctx as unknown as { w4LoadMoreNotifs: () => Promise<unknown> }
    ).w4LoadMoreNotifs();
    expect(calls.apiGet[0]).toContain(
      'before=' + encodeURIComponent('2026-12-01T00:00:00Z'),
    );
    expect(calls.apiGet[0]).toContain('beforeId=n3');
    expect(W4.notifs as unknown[]).toHaveLength(4);
    expect(W4._notifsHasMore).toBe(false);
  });
});

describe('F32 restored — approvals pager (50/page)', () => {
  it('renders one page with count + prev/next and clamps out-of-range page', () => {
    const { ctx } = baseSandbox();
    vm.runInContext(APPR_SRC, ctx);
    const c = ctx as unknown as {
      wfinApprovalsHTML: (a: unknown[]) => string;
      wfinApprPage: (n: number) => void;
    };
    const approvals = Array.from({ length: 120 }, (_, i) => ({
      time: 't',
      actorName: `موظف${i}`,
      actorRole: 'r',
      action: 'x',
      resourceName: 'y',
    }));
    const p1 = c.wfinApprovalsHTML(approvals);
    expect(p1).toContain('صفحة 1 من 3');
    expect(p1.match(/<tr><td>/g) || []).toHaveLength(50);
    expect(p1).toContain('التالي');
    expect(p1).not.toContain('>السابق</button>');
    c.wfinApprPage(2);
    const p3 = c.wfinApprovalsHTML(approvals);
    expect(p3).toContain('صفحة 3 من 3');
    expect(p3.match(/<tr><td>/g) || []).toHaveLength(20);
    expect(p3).toContain('>السابق</button>');
    c.wfinApprPage(99);
    expect(c.wfinApprovalsHTML(approvals)).toContain('صفحة 3 من 3');
    expect(c.wfinApprovalsHTML([])).toContain('لا توجد اعتمادات');
  });
});

describe('F32 restored — ledger «عرض حركات أقدم» (adapted to {items,total,truncated})', () => {
  it('appends next page by tracked offset, dedupes, updates total/truncated', async () => {
    const st: Record<string, unknown> = {
      ledger: [{ id: 'l1' }, { id: 'l2' }],
      ledgerTotal: 5,
      ledgerTruncated: true,
      ledgerOffset: 2,
    };
    const { ctx, calls } = baseSandbox({
      wfinState: () => st,
      wfinQS: () => '?from=2026-12-01',
      apiGet: (url: string) => {
        calls.apiGet.push(url);
        return Promise.resolve({
          items: [{ id: 'l2' }, { id: 'l3' }, { id: 'l4' }],
          total: 5,
          truncated: true,
        });
      },
    });
    vm.runInContext(LEDGER_MORE_SRC, ctx);
    const loadMore = (
      ctx as unknown as { wfinLoadLedgerMore: (v: string) => void }
    ).wfinLoadLedgerMore;
    loadMore('owner');
    await tick();
    await tick();
    expect(calls.apiGet[0]).toBe(
      '/finance/ledger?from=2026-12-01&limit=500&offset=2',
    );
    expect((st.ledger as { id: string }[]).map((r) => r.id)).toEqual([
      'l1',
      'l2',
      'l3',
      'l4',
    ]);
    expect(st.ledgerOffset).toBe(5); // advances by rows returned, dupes included
    expect(st.ledgerTruncated).toBe(true);
    // Exhausted state: no fetch when not truncated.
    st.ledgerTruncated = false;
    loadMore('owner');
    await tick();
    expect(calls.apiGet).toHaveLength(1);
  });
});
