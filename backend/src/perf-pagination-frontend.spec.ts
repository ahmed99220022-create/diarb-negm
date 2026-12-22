// PERF-PAGINATION-DTO (2026-12-12) — واجهة: جلب الكتالوج صفحاتٍ
// (100/طلب) + صور خاصة (روشتة/إيصال/سيرة) تُجلب مفردة عند الفتح
// بدل سفرها base64 مع كل قائمة. اختبار سلوكي يستخرج dnPagedGet
// وينفّذه فعلًا (vm) + تثبيت مواضع الربط في index.html.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

type PagedGetSandbox = {
  console: Console;
  apiGet: (url: string) => Promise<number[]>;
  dnPagedGet?: (
    path: string,
    onPage?: (page: unknown[]) => void,
  ) => Promise<unknown[]>;
};

function requireDnPagedGet(
  sandbox: PagedGetSandbox,
): NonNullable<PagedGetSandbox['dnPagedGet']> {
  if (!sandbox.dnPagedGet) {
    throw new Error('dnPagedGet was not defined by the frontend module');
  }
  return sandbox.dnPagedGet;
}

function slice(startMarker: string, endMarker: string): string {
  const start = HTML.indexOf(startMarker);
  const end = HTML.indexOf(endMarker, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

describe('dnPagedGet — صفحات الكتالوج', () => {
  it('يجلب 100 ثم 100 ثم الباقي ويقف، وonPage مع كل صفحة', async () => {
    const calls: string[] = [];
    const sandbox: PagedGetSandbox = {
      console,
      apiGet: (url: string) => {
        calls.push(url);
        const offset = Number(/offset=(\d+)/.exec(url)?.[1] ?? 0);
        const n = offset >= 200 ? 37 : 100;
        return Promise.resolve(Array.from({ length: n }, (_, i) => offset + i));
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(
      slice('function dnPagedGet(', 'function refreshServerVendors()'),
      sandbox,
    );
    const pages: number[] = [];
    const all = await requireDnPagedGet(sandbox)(
      '/vendors?withSubs=1',
      (p: unknown[]) => pages.push(p.length),
    );
    expect(all).toHaveLength(237);
    expect(pages).toEqual([100, 100, 37]);
    expect(calls).toEqual([
      '/vendors?withSubs=1&limit=100&offset=0',
      '/vendors?withSubs=1&limit=100&offset=100',
      '/vendors?withSubs=1&limit=100&offset=200',
    ]);
  });

  it('صفحة واحدة قصيرة = طلب واحد (حجم البذرة الحالي)', async () => {
    const calls: string[] = [];
    const sandbox: PagedGetSandbox = {
      console,
      apiGet: (url: string) => {
        calls.push(url);
        return Promise.resolve([1, 2, 3]);
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(
      slice('function dnPagedGet(', 'function refreshServerVendors()'),
      sandbox,
    );
    await expect(requireDnPagedGet(sandbox)('/products')).resolves.toEqual([
      1, 2, 3,
    ]);
    expect(calls).toEqual(['/products?limit=100&offset=0']);
  });
});

describe('ربط الواجهة بالـDTO النحيف', () => {
  it('الأنشطة والمنتجات عبر dnPagedGet', () => {
    expect(HTML).toContain("dnPagedGet('/vendors?withSubs=1', function(page)");
    expect(HTML).toContain('dnPagedGet(path, function(page)');
  });
  it('الروشتة والإيصال والسيرة تُجلب مفردة عند الفتح', () => {
    expect(HTML).toContain("'/private-image?kind=rx'");
    expect(HTML).toContain("'/private-image?kind=receipt'");
    expect(HTML).toContain(
      "'/jobs/applications/' + encodeURIComponent(id) + '/cv'",
    );
    expect(HTML).toContain('hasRxImage');
    expect(HTML).toContain('hasReceiptPhoto');
  });
  it('w3HasReceipt يعترف بعلم الصورة بلا الصورة نفسها', () => {
    expect(HTML).toContain(
      'ent.receiptNumber || ent.receiptPhotoUrl || ent.hasReceiptPhoto',
    );
  });
});
