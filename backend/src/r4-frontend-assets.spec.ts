// R4-D427..D431 — frontend assets regression (static/unit, no e2e).
//
// D427 vendor verification document sent a fake example.invalid URL
// with a false success toast — superseded by the real private upload
// (kind=document -> photos-private, server-validated reference), so
// this spec now pins THAT path behaviourally instead of the interim
// "upload unavailable" state; D428 dynamic URLs had no scheme
// allowlist and some window.open calls lacked noopener; D429
// tesseract.js floated on @5; D430 broken-image fallback existed only
// in prodCard and seed photos were hotlinks; D431 PWA icons were
// missing (empty favicon, manifest without icons, push without icon).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const ROOT = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(ROOT, 'frontend', 'index.html'),
  'utf-8',
);
const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'frontend', 'manifest.webmanifest'), 'utf-8'),
) as { icons?: { sizes: string }[] };
const SW = fs.readFileSync(path.join(ROOT, 'frontend', 'sw.js'), 'utf-8');
const STAMP = fs.readFileSync(
  path.join(ROOT, 'tools', 'stamp-version.sh'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('R4-D427 vendor document: real private upload, no fake/false success', () => {
  it('frontend contains no example.invalid anywhere', () => {
    expect(HTML).not.toContain('example.invalid');
  });

  // The interim "upload unavailable" state this spec used to pin is
  // gone: submitVendorDoc now uploads the chosen file with
  // kind='document' (private bucket, signed links only — backend
  // SENSITIVE_PHOTO_KINDS) and only then posts the server-issued
  // reference, which the badges endpoint re-validates as an
  // app-issued photos-private/document/<uploader>/<uuid> ref
  // (parseVerificationDocumentRef). Pin that whole path, plus every
  // failure branch, so neither the fake URL nor a false success
  // toast can return.
  function loadSubmit(opts: {
    file?: { size: number } | null;
    docType?: string;
    upload?: (f: unknown, kind: string) => Promise<string>;
    post?: (url: string, body: unknown) => Promise<unknown>;
  }) {
    const calls: {
      upload: unknown[][];
      post: unknown[][];
      toast: unknown[][];
    } = { upload: [], post: [], toast: [] };
    const sandbox: Record<string, unknown> = {
      console,
      document: {
        getElementById: (id: string) =>
          id.startsWith('vdoc-type-')
            ? { value: opts.docType ?? 'national_id' }
            : id.startsWith('vdoc-file-')
              ? { files: opts.file ? [opts.file] : [] }
              : null,
      },
      toast: (...a: unknown[]) => calls.toast.push(a),
      uploadPhotoFile: (f: unknown, kind: string) => {
        calls.upload.push([f, kind]);
        return opts.upload
          ? opts.upload(f, kind)
          : Promise.resolve(
              'https://x.supabase.co/storage/v1/object/photos-private/document/u1/abc.jpg',
            );
      },
      apiPost: (url: string, body: unknown) => {
        calls.post.push([url, body]);
        return opts.post ? opts.post(url, body) : Promise.resolve({});
      },
      srvErrMsg: (e: unknown, fallback: string) =>
        e instanceof Error ? e.message : fallback,
      render: () => undefined,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(
      slice('function submitVendorDoc(bizId){', 'window.dnSweepMyPhotos'),
      ctx,
    );
    const submit = (ctx as { submitVendorDoc: (id: string) => void })
      .submitVendorDoc;
    return { calls, submit };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  it('no file / oversize file: honest error, nothing uploaded or posted', async () => {
    for (const file of [null, { size: 5 * 1024 * 1024 + 1 }]) {
      const { calls, submit } = loadSubmit({ file });
      submit('biz 1');
      await flush();
      expect(calls.upload).toHaveLength(0);
      expect(calls.post).toHaveLength(0);
      expect(calls.toast).toHaveLength(1);
      expect(calls.toast[0][1]).toBe(true); // error toast, never success
    }
  });

  it('valid file: private document upload first, then encoded post of the issued ref, success only after both', async () => {
    const file = { size: 1024 };
    const { calls, submit } = loadSubmit({ file, docType: 'tax_card' });
    submit('biz/1 x');
    await flush();
    await flush();
    expect(calls.upload).toEqual([[file, 'document']]);
    expect(calls.post).toEqual([
      [
        '/badges/vendors/biz%2F1%20x/documents',
        {
          docType: 'tax_card',
          fileUrl:
            'https://x.supabase.co/storage/v1/object/photos-private/document/u1/abc.jpg',
        },
      ],
    ]);
    expect(calls.toast).toHaveLength(1);
    expect(String(calls.toast[0][0])).toContain(
      'اتبعت المستند للإدارة للمراجعة',
    );
    expect(calls.toast[0][1]).toBeUndefined();
  });

  it('upload or post failure: error toast, no false success, no post after failed upload', async () => {
    const up = loadSubmit({
      file: { size: 1 },
      upload: () => Promise.reject(new Error('upload boom')),
    });
    up.submit('b1');
    await flush();
    await flush();
    expect(up.calls.post).toHaveLength(0);
    expect(up.calls.toast).toEqual([['upload boom', true]]);

    const post = loadSubmit({
      file: { size: 1 },
      post: () => Promise.reject(new Error('post boom')),
    });
    post.submit('b1');
    await flush();
    await flush();
    expect(post.calls.upload).toHaveLength(1);
    expect(post.calls.toast).toEqual([['post boom', true]]);
  });

  it('server override delegates to the same implementation (no second path)', () => {
    const server = slice(
      'submitVendorDoc = function(){',
      'adminTrust = function(){',
    );
    expect(server).toContain('return __w4orig_submitVendorDoc(arguments[0])');
    expect(server).not.toContain('apiPost');
    expect(server).not.toContain('example.invalid');
  });

  it('vendor trust box offers the real file picker + send button with the private-storage notice', () => {
    const box = slice(
      'function vendorTrustBoxHTML(b){',
      '/* لوحة الإدارة: الأنشطة الموثوقة',
    );
    expect(box).not.toContain('trust-doc-name');
    expect(box).toContain('id="vdoc-type-\'');
    expect(box).toContain('id="vdoc-file-\'');
    expect(box).toContain('type="file"');
    expect(box).toContain('accept="image/jpeg,image/png,image/webp"');
    expect(box).toContain('aria-label="صورة مستند التوثيق"');
    expect(box).toContain("onclick=\"submitVendorDoc(\\''+escJs(b.id)+'\\')\"");
    expect(box).toContain('إرسال المستند للمراجعة');
    expect(box).toContain('حتى 5 ميجا');
    expect(box).toContain('مخزن خاص وروابطها موقّعة، مش عامة');
    // the stale interim notice must not be shown to vendors again
    expect(box).not.toContain('مش مطلوب منك تبعت أي مستند');
    expect(box).not.toContain('رفع مستندات التوثيق غير متاح');
  });
});

describe('R4-D428 dynamic URL scheme allowlist', () => {
  const opened: unknown[][] = [];
  const sandbox: Record<string, unknown> = {
    console,
    window: {
      open: (...args: unknown[]) => {
        opened.push(args);
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(slice('function esc(s){', 'function ltr(x){'), ctx);
  const { safeUrl, openSafeUrl } = ctx as unknown as {
    safeUrl: (u: unknown, o?: Record<string, boolean>) => string;
    openSafeUrl: (u: unknown, o?: Record<string, boolean>) => boolean;
  };

  it('allows https (maps/billing/activation/wa.me) and rejects dangerous schemes', () => {
    expect(
      safeUrl('https://www.google.com/maps/search/?api=1&query=1,2'),
    ).toContain('google.com');
    expect(safeUrl('https://wa.me/201012345678')).toContain('wa.me');
    expect(safeUrl('javascript:alert(1)')).toBe('');
    expect(safeUrl('JaVaScRiPt:alert(1)')).toBe('');
    expect(safeUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(safeUrl('http://example.com/x')).toBe('');
    expect(safeUrl('//evil.example/x')).toBe('');
    expect(safeUrl(' https://example.com/a b ')).toBe('');
    expect(safeUrl('')).toBe('');
    expect(safeUrl(null)).toBe('');
  });
  it('tel only with {tel:true} and plain digits', () => {
    expect(safeUrl('tel:+201012345678', { tel: true })).toBe(
      'tel:+201012345678',
    );
    expect(safeUrl('tel:+201012345678')).toBe('');
    expect(safeUrl('tel:123;evil', { tel: true })).toBe('');
  });
  it('data:image only for image/img contexts, SVG never as navigable href', () => {
    expect(safeUrl('data:image/png;base64,AAAA', { image: true })).toContain(
      'data:image/png',
    );
    expect(safeUrl('data:image/png;base64,AAAA')).toBe('');
    expect(
      safeUrl('data:image/svg+xml;charset=utf-8,<svg/>', { image: true }),
    ).toBe('');
    expect(
      safeUrl('data:image/svg+xml;charset=utf-8,<svg/>', { img: true }),
    ).toContain('svg');
    expect(safeUrl('/local.png', { img: true })).toBe('/local.png');
    expect(safeUrl('//evil.example/x.png', { img: true })).toBe('');
  });
  it('openSafeUrl refuses javascript: and opens https with noopener,noreferrer', () => {
    opened.length = 0;
    expect(openSafeUrl('javascript:alert(1)')).toBe(false);
    expect(opened).toHaveLength(0);
    expect(openSafeUrl('https://example.com/activate')).toBe(true);
    expect(opened).toEqual([
      ['https://example.com/activate', '_blank', 'noopener,noreferrer'],
    ]);
  });
  it('every window.open in the frontend carries noopener (CV included)', () => {
    const calls = HTML.match(/window\.open\([^)]*\)/g) || [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toContain('noopener');
  });
  it('no bare rel="noopener" remains (all upgraded to noopener noreferrer)', () => {
    expect(HTML).not.toContain('rel="noopener"');
    expect(HTML).toContain('rel="noopener noreferrer"');
  });
  it('billing link falls back to the official Railway URL, never href="" (delta)', () => {
    // Regression: `'<a href="' + safeHref(u) || fallback + '"'` parses as
    // `('<a href="' + safeHref(u)) || (fallback + '"')`, so an invalid
    // billingUrl rendered href="" (page reload) and the fallback was dead.
    // Extract the actual href expression from adminHosting and run it.
    const at = HTML.indexOf('safeHref(H.payResult.billingUrl)');
    expect(at).toBeGreaterThan(-1);
    // The href literal is the tail of a longer string ('…<br /><a href="'),
    // so anchor on the '(' of the parenthesised fallback itself.
    expect(HTML[at - 1]).toBe('(');
    const endMark = '\'" target="_blank"';
    const end = HTML.indexOf(endMark, at);
    expect(end).toBeGreaterThan(at);
    // …through the '" that closes the href value; the source literal
    // continues ('" target=…'), so close the extracted literal ourselves.
    const expr = "'<a href=\"' + " + HTML.slice(at - 1, end + 2) + "'";
    expect(expr).toContain(
      "(safeHref(H.payResult.billingUrl) || 'https://railway.com/account/billing')",
    );
    const render = (billingUrl: unknown): string => {
      sandbox.H = { payResult: { billingUrl } };
      return vm.runInContext(expr, ctx) as string;
    };
    for (const bad of [
      'javascript:alert(1)',
      'http://evil.example/x',
      '',
      null,
      undefined,
    ]) {
      expect(render(bad)).toBe('<a href="https://railway.com/account/billing"');
    }
    expect(render('https://railway.com/account/billing?x=1')).toBe(
      '<a href="https://railway.com/account/billing?x=1"',
    );
  });
  it('CV open refuses non-pdf/image data URLs', () => {
    const cv = slice(
      'function w8OpenCv(id){',
      'function w8LoadVendorApplications(){',
    );
    expect(cv).toContain('application\\/pdf');
    expect(cv).toContain('noopener,noreferrer');
  });
});

describe('R4-D429 tesseract pinned', () => {
  it('script, worker and core are self-hosted at a full version, no CDN', () => {
    // Capacity-debt: vendored under frontend/vendor/tesseract-5.1.1/
    // (hash-pinned), OEM pinned to LSTM_ONLY so only the vendored
    // LSTM cores + best_int language data are ever requested.
    expect(HTML).not.toContain('tesseract.js@5/');
    expect(HTML).toContain('vendor/tesseract-5.1.1/');
    expect(HTML).toContain("w3TessBase() + 'tesseract.min.js'");
    expect(HTML).toContain("workerPath: w3TessBase() + 'worker.min.js'");
    expect(HTML).toContain("T.createWorker('ara+eng', 1, {");
    expect(HTML).not.toContain('cdn.jsdelivr.net');
  });
  it('manual fallback copy remains', () => {
    expect(HTML).toContain('اكتب رقم الإيصال يدوي');
  });
});

describe('R4-D430 image fallback + no seed hotlinks', () => {
  it('frontend seed introduces no hotlink hosts', () => {
    for (const host of [
      'images.unsplash.com',
      'images.pexels.com',
      'upload.wikimedia.org',
      'thumb.wikimedia.org',
    ]) {
      expect(HTML).not.toContain(host);
    }
    expect(HTML).toContain('var PROD_IMG = {};');
    expect(HTML).toContain('var BIZ_SEED_IMG = {};');
  });
  it('every dynamic <img> has an onerror fallback (logo data-URI exempt)', () => {
    const lines = HTML.split('\n').filter(
      (l) => l.includes('<img src=') && !l.includes('data:image/webp'),
    );
    expect(lines.length).toBeGreaterThanOrEqual(6); // dynamic imgs consolidated by lazy-loading/perf + content-i18n work; all 6 carry onerror
    for (const l of lines) {
      if (l.trim().startsWith('/*') || l.trim().startsWith('-')) continue;
      expect(l).toContain('onerror=');
    }
  });
  it('__imgFallback is one-shot (no error loop)', () => {
    const src = slice(
      'window.__imgFallback = function(el){',
      'function ltr(x){',
    );
    expect(src).toContain('el.__dnImgFb');
    expect(src).toContain('el.onerror = null');
  });
});

describe('R4-D431 PWA icons', () => {
  function pngSize(file: string): [number, number] {
    const buf = fs.readFileSync(path.join(ROOT, 'frontend', file));
    expect(buf.subarray(1, 4).toString()).toBe('PNG');
    return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  }
  it('icon files exist at the declared sizes', () => {
    expect(pngSize('icon-192.png')).toEqual([192, 192]);
    expect(pngSize('icon-512.png')).toEqual([512, 512]);
    expect(pngSize('apple-touch-icon.png')).toEqual([180, 180]);
    expect(pngSize('favicon.png')).toEqual([48, 48]);
  });
  it('manifest declares 192+512 icons; head links favicon + apple-touch-icon', () => {
    const sizes = (MANIFEST.icons || []).map((i: { sizes: string }) => i.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
    expect(HTML).toContain('href="./favicon.png"');
    expect(HTML).toContain('rel="apple-touch-icon"');
    expect(HTML).not.toContain('<link rel="icon" href="data:," />');
  });
  it('push notifications carry icon+badge; stamp copies and preflight-checks icons', () => {
    expect(SW).toContain("icon: new URL('icon-192.png'");
    expect(SW).toContain("badge: new URL('favicon.png'");
    for (const f of [
      'icon-192.png',
      'icon-512.png',
      'apple-touch-icon.png',
      'favicon.png',
    ]) {
      expect(STAMP).toContain(f);
    }
    expect(STAMP).toContain('refusing to publish index.html alone');
  });
});
