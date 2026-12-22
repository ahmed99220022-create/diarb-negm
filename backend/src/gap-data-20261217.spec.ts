// Gap inventory 2026-12-17 (data / migrations / backup / integration /
// interfaces) — cases the earlier suites did NOT cover, found by
// comparing code against existing tests. Each test here either
// proves a previously-untested behaviour or pins a fix made on
// branch test/gap-data-20261217. DB-level evidence (migration chain
// on fresh/partial/registry-wiped DB, audit triggers) was run live
// against a private throwaway PG and is recorded in
// docs/gap-data-20261217.md; the static checks below keep the
// chain/mirror invariants from regressing in unit CI.
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';
import * as webpush from 'web-push';
import {
  parseArNumber,
  parseCsv,
  parseProductImportFile,
  parseXlsx,
  validateProductImport,
  zipStore,
  ProductImportFileError,
} from './catalog/product-excel';
import {
  encryptBackupBuffer,
  decryptBackupBuffer,
  parseBackupKey,
} from './backup/backup-crypto';
import { InProcessQueue, RedisQueue } from './scale/queue';
import { InProcessEventBus, type BusEvent } from './scale/pubsub';
import { PushService, type PushSenderFn } from './push/push.module';
import {
  translateArToEn,
  translateEnToAr,
  ensureLocalTranslation,
} from './content-i18n';
import { AUDIT_APPEND_ONLY_SQL } from './audit-append-only';

const MIG = join(__dirname, '..', 'migrations');
const FRONT = join(__dirname, '..', '..', 'frontend', 'index.html');

/** Minimal xlsx from raw sheet XML (store zip, like the template). */
function xlsxWithSheet(sheetBody: string, shared?: string): Buffer {
  const files = [
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        '<?xml version="1.0"?><workbook xmlns:r="urn:r"><sheets>' +
          '<sheet name="المنتجات" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        '<?xml version="1.0"?><Relationships>' +
          '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.from(
        `<?xml version="1.0"?><worksheet><sheetData>${sheetBody}</sheetData></worksheet>`,
      ),
    },
  ];
  if (shared !== undefined) {
    files.push({
      name: 'xl/sharedStrings.xml',
      data: Buffer.from(`<?xml version="1.0"?><sst>${shared}</sst>`),
    });
  }
  return zipStore(files);
}
const HEAD =
  '<row r="1">' +
  '<c r="A1" t="inlineStr"><is><t>اسم المنتج</t></is></c>' +
  '<c r="B1" t="inlineStr"><is><t>السعر</t></is></c></row>';

describe('gap: Excel ملفات متنوعة وحدود', () => {
  it('سعر Excel بالصيغة العلمية (1.2E+06) يتقري بقيمته لا يترفض', () => {
    expect(parseArNumber('1.2E+06')).toBe(1200000);
    expect(parseArNumber('2.5e2')).toBe(250);
    expect(parseArNumber('+150')).toBe(150);
    expect(parseArNumber('1e999')).toBeNull(); // Infinity never a price
    const grid = parseXlsx(
      xlsxWithSheet(
        HEAD +
          '<row r="2"><c r="A2" t="inlineStr"><is><t>ثلاجة</t></is></c>' +
          '<c r="B2"><v>1.25E4</v></c></row>',
      ),
    );
    const v = validateProductImport(grid, {});
    expect(v.errors).toEqual([]);
    expect(v.valid[0].data.price).toBe(12500);
  });

  it('خلية خطأ Excel (#DIV/0!) لا تدخل كاسم منتج ولا كسعر', () => {
    const grid = parseXlsx(
      xlsxWithSheet(
        HEAD +
          '<row r="2"><c r="A2" t="e"><v>#DIV/0!</v></c><c r="B2"><v>10</v></c></row>' +
          '<row r="3"><c r="A3" t="inlineStr"><is><t>عسل</t></is></c>' +
          '<c r="B3" t="e"><v>#VALUE!</v></c></row>',
      ),
    );
    const v = validateProductImport(grid, {});
    expect(v.valid).toEqual([]);
    expect(v.errors.map((e) => e.row)).toEqual([2, 3]);
  });

  it('صف/خلية مكررة في xlsx ترفض الملف — لا كتابة صامتة فوق صف', () => {
    const dupRow = xlsxWithSheet(
      HEAD +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>أول</t></is></c><c r="B2"><v>10</v></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>ثاني</t></is></c><c r="B2"><v>99</v></c></row>',
    );
    expect(() => parseXlsx(dupRow)).toThrow(ProductImportFileError);
    const dupCell = xlsxWithSheet(
      HEAD +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>عسل</t></is></c>' +
        '<c r="B2"><v>10</v></c><c r="B2"><v>999</v></c></row>',
    );
    expect(() => parseXlsx(dupCell)).toThrow(ProductImportFileError);
  });

  it('sharedString خارج النطاق يرفض الملف بدل فراغ صامت', () => {
    const bad = xlsxWithSheet(
      HEAD +
        '<row r="2"><c r="A2" t="s"><v>77</v></c><c r="B2"><v>10</v></c></row>',
      '<si><t>واحد بس</t></si>',
    );
    expect(() => parseXlsx(bad)).toThrow(ProductImportFileError);
  });

  it('CRC تالف في مدخل xlsx يرفض الملف (فساد بنفس الطول)', () => {
    const good = xlsxWithSheet(
      HEAD +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>عسل</t></is></c><c r="B2"><v>10</v></c></row>',
    );
    const corrupt = Buffer.from(good);
    const at = corrupt.indexOf(Buffer.from('<v>10</v>'));
    corrupt[at + 3] = '9'.charCodeAt(0); // price 10 -> 90, same length
    expect(() => parseXlsx(corrupt)).toThrow(ProductImportFileError);
    expect(parseXlsx(good)[1][1]).toBe('10');
  });

  it('CSV: اقتباس غير مقفول يرفض، وعلامة اقتباس وسط خلية حرفية', () => {
    expect(() => parseCsv('الاسم,السعر\n"عسل,150')).toThrow(
      ProductImportFileError,
    );
    const rows = parseCsv('الاسم,السعر\nعسل "بلدي,150');
    expect(rows[1]).toEqual(['عسل "بلدي', '150']);
  });

  it('مطابقة يدوية لعمودي الإنجليزية تعمل (nameEn/descriptionEn)', () => {
    const grid = [
      ['الاسم', 'الثمن', 'English Title', 'English Text'],
      ['عسل بلدي', '150', 'Raw Honey', 'Pure raw honey'],
    ];
    const v = validateProductImport(grid, {
      mapping: { nameAr: 0, price: 1, nameEn: 2, descriptionEn: 3 },
    });
    expect(v.errors).toEqual([]);
    expect(v.valid[0].data.nameEn).toBe('Raw Honey');
    expect(v.valid[0].data.descriptionEn).toBe('Pure raw honey');
  });

  it('حدود: 500 صف بالضبط يدخل، وملف .xlsx بمحتوى CSV يترفض عربيًا', () => {
    const rows = [['اسم المنتج', 'السعر']];
    for (let i = 0; i < 500; i++) rows.push([`منتج ${i}`, '10']);
    expect(validateProductImport(rows, {}).valid).toHaveLength(500);
    expect(() =>
      parseProductImportFile(Buffer.from('a,b\n1,2'), 'x.xlsx'),
    ).toThrow(ProductImportFileError);
  });
});

describe('gap: نسخ مشفر — بيانات معقدة ومفتاح غلط وعبث', () => {
  const key = parseBackupKey(randomBytes(32).toString('base64'));
  const other = parseBackupKey(randomBytes(32).toString('base64'));

  it('عربي+إيموجي+ثنائي+فاضي+كبير: round-trip حرفي', () => {
    const samples = [
      Buffer.alloc(0),
      Buffer.from('{"اسم":"ديرب نجم 🛒","مبلغ":١٢٣٫٤٥}', 'utf8'),
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      randomBytes(1024 * 1024),
    ];
    for (const plain of samples) {
      const enc = encryptBackupBuffer(plain, key, { context: 'gap-test' });
      expect(
        decryptBackupBuffer(enc, key, { context: 'gap-test' }).equals(plain),
      ).toBe(true);
      expect(() =>
        decryptBackupBuffer(enc, other, { context: 'gap-test' }),
      ).toThrow(/backup-decryption-failed/);
    }
  });

  it('عبث في كل منطقة (ترويسة/نص مشفر/وسم) واقتطاع بنايت واحد يفشل مغلقًا', () => {
    const enc = encryptBackupBuffer(
      Buffer.from('بيانات سرية '.repeat(50)),
      key,
      { context: 'gap-test' },
    );
    const headerLen = enc.readUInt32BE(7);
    for (const at of [
      11,
      11 + headerLen - 2,
      11 + headerLen + 5,
      enc.length - 1,
    ]) {
      const tampered = Buffer.from(enc);
      tampered[at] ^= 0xff;
      expect(() =>
        decryptBackupBuffer(tampered, key, { context: 'gap-test' }),
      ).toThrow(/backup-decryption-failed/);
    }
    expect(() =>
      decryptBackupBuffer(enc.subarray(0, enc.length - 1), key, {
        context: 'gap-test',
      }),
    ).toThrow(/backup-decryption-failed/);
    expect(() =>
      decryptBackupBuffer(enc, key, { context: 'other-purpose' }),
    ).toThrow(/backup-decryption-failed/);
  });

  it('key_id في الترويسة لا يطابق المفتاح = رفض حتى لو التشفير سليم الشكل', () => {
    // Re-encrypt with `other`, then present `key`: GCM would fail
    // anyway; the explicit key_id check must reject BEFORE decrypt
    // with the same fail-closed error (no oracle difference).
    const enc = encryptBackupBuffer(Buffer.from('x'), other, {
      context: 'gap-test',
    });
    expect(() =>
      decryptBackupBuffer(enc, key, { context: 'gap-test' }),
    ).toThrow(/backup-decryption-failed/);
  });
});

describe('gap: طابور/Redis — تكرار وتأخر وسقوط ورجوع', () => {
  it('InProcess: dedupe ينتهي بانتهاء النافذة، والمهمة المتأخرة لا تضيع', async () => {
    const q = new InProcessQueue(1, 10, 20, 5);
    const seen: string[] = [];
    q.register<string>('t', (job) => {
      seen.push(job.payload);
      return Promise.resolve();
    });
    expect((await q.enqueue('t', 'a', { idempotencyKey: 'k1' })).deduped).toBe(
      false,
    );
    expect((await q.enqueue('t', 'a', { idempotencyKey: 'k1' })).deduped).toBe(
      true,
    );
    await q.drain();
    await new Promise<void>((r) => {
      setTimeout(r, 90);
    });
    expect((await q.enqueue('t', 'a2', { idempotencyKey: 'k1' })).deduped).toBe(
      false,
    );
    await q.drain();
    expect(seen).toEqual(['a', 'a2']);
    q.close();
  });

  it('InProcess: close يلغي إعادة المحاولة المعلقة ويرفض enqueue جديد', async () => {
    const q = new InProcessQueue(1, 10, 1000, 20);
    let calls = 0;
    q.register('boom', () => {
      calls++;
      return Promise.reject(new Error('down'));
    });
    await q.enqueue('boom', null);
    await new Promise<void>((r) => {
      setTimeout(r, 5);
    }); // first attempt failed, retry pending
    q.close();
    await expect(q.enqueue('boom', null)).rejects.toThrow(/closed/);
    await new Promise<void>((r) => {
      setTimeout(r, 80);
    });
    expect(calls).toBe(1); // retry never fired after close
  });

  it('Redis sweep: غلاف claimed تالف (poison) يروح DLQ لا يفضل للأبد', async () => {
    const q = new RedisQueue('redis://127.0.0.1:6399', 'dn:gap:jobs', 1, {
      visibilityTimeoutMs: 1000,
      sweepIntervalMs: 0,
    });
    const lists = new Map<string, string[]>([
      ['dn:gap:jobs:claimed', ['not-json{{{', JSON.stringify({ job: 42 })]],
      ['dn:gap:jobs:processing', []],
      ['dn:gap:jobs:dlq', []],
      ['dn:gap:jobs', []],
    ]);
    Object.assign(q, {
      producer: {
        command: (cmd: string, ...args: string[]) => {
          if (cmd === 'LRANGE')
            return Promise.resolve([...(lists.get(args[0]) ?? [])]);
          if (cmd === 'LPUSH') {
            lists.get(args[0])!.unshift(args[1]);
            return Promise.resolve(1);
          }
          if (cmd === 'LTRIM') return Promise.resolve('OK');
          if (cmd === 'LREM') {
            const l = lists.get(args[0])!;
            const i = l.indexOf(args[2]);
            if (i < 0) return Promise.resolve(0);
            l.splice(i, 1);
            return Promise.resolve(1);
          }
          return Promise.reject(new Error(`unexpected ${cmd}`));
        },
        close: () => undefined,
      },
      worker: { close: () => undefined },
    });
    const res = await q.sweepOnce(Date.now());
    expect(res.claimed).toBe(0);
    expect(lists.get('dn:gap:jobs:claimed')).toEqual([]);
    expect(lists.get('dn:gap:jobs:dlq')).toHaveLength(2);
    q.close();
  });

  it('EventBus: نشر بعد close لا يوصل، واشتراك مكرر لا يضاعف بصمت', async () => {
    const bus = new InProcessEventBus('gap');
    const got: string[] = [];
    const handler = (e: BusEvent) => got.push(e.kind);
    await bus.subscribe(handler);
    await bus.subscribe(handler);
    await bus.publish({ userId: 'u1', kind: 'notification', at: 1 });
    // Same handler subscribed twice = one delivery (idempotent subscribe).
    expect(got).toEqual(['notification']);
    bus.close();
    await bus.publish({ userId: 'u1', kind: 'notification', at: 2 });
    expect(got).toEqual(['notification']);
  });
});

describe('gap: إشعارات — حالات الإرسال', () => {
  const OLD = { ...process.env };
  beforeAll(() => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
  });
  afterAll(() => {
    process.env = { ...OLD };
  });

  interface SubRow {
    id: string;
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  }
  function svcWith(
    sender: jest.Mock<
      Promise<{ statusCode: number }>,
      [{ endpoint: string }, string?]
    >,
    rows: SubRow[],
  ) {
    const repo = {
      find: jest.fn(() => Promise.resolve(rows)),
      delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    return {
      svc: new PushService(
        repo as unknown as ConstructorParameters<typeof PushService>[0],
        sender as unknown as PushSenderFn,
      ),
      repo,
    };
  }
  const row = (id: string) => ({
    id,
    userId: 'u1',
    endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
    p256dh:
      'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  });

  it('429/500 لا يحذف الاشتراك، 410 يحذفه، والنجاح يعدّ صح', async () => {
    const sender = jest.fn<
      Promise<{ statusCode: number }>,
      [{ endpoint: string }, string?]
    >((sub) => {
      if (sub.endpoint.endsWith('/gone'))
        return Promise.reject(
          Object.assign(new Error('gone'), { statusCode: 410 }),
        );
      if (sub.endpoint.endsWith('/busy'))
        return Promise.reject(
          Object.assign(new Error('busy'), { statusCode: 429 }),
        );
      if (sub.endpoint.endsWith('/err'))
        return Promise.reject(
          Object.assign(new Error('err'), { statusCode: 500 }),
        );
      return Promise.resolve({ statusCode: 201 });
    });
    const { svc, repo } = svcWith(sender, [
      row('ok'),
      row('gone'),
      row('busy'),
      row('err'),
    ]);
    const res = await svc.sendToUser('u1', {
      title: 'طلبك اتحرك',
      body: 'في الطريق',
      tag: 'order-1',
    });
    expect(res.sent).toBe(1);
    expect(res.failed).toBe(3);
    expect(repo.delete).toHaveBeenCalledTimes(1);
    expect(repo.delete).toHaveBeenCalledWith({ id: 'gone' });
  });

  it('رابط إشعار خارجي/خطير يُستبدل بمسار داخلي، وقص العنوان لا يكسر إيموجي', async () => {
    const bodies: string[] = [];
    const sender = jest.fn((_sub: { endpoint: string }, body: string) => {
      bodies.push(body);
      return Promise.resolve({ statusCode: 201 });
    });
    const { svc } = svcWith(sender, [row('ok')]);
    await svc.sendToUser('u1', {
      title: '🛒'.repeat(80),
      body: 'x'.repeat(300),
      url: 'https://evil.example/phish',
      tag: 'order-2',
    });
    const payload = JSON.parse(bodies[0]) as { url: string; title: string };
    // PWA P1-5 (e7ca303e): home fallback is './' (SW-scope relative),
    // never '/' (origin root, outside /diarb-negm/ on GitHub Pages);
    // pinned in pwa-extra.spec.ts. This expectation was stale '/'.
    expect(payload.url).toBe('./');
    expect(payload.title.length).toBeLessThanOrEqual(100);
    // No lone surrogate at the cut point.
    const last = payload.title.charCodeAt(payload.title.length - 1);
    expect(last < 0xd800 || last > 0xdbff).toBe(true);
    await svc.sendToUser('u1', {
      title: 't',
      body: 'b',
      url: '/orders/123',
      tag: 'order-3',
    });
    expect((JSON.parse(bodies[1]) as { url: string }).url).toBe('/orders/123');
  });
});

describe('gap: ترجمة — تغطية وجودة', () => {
  it('أرقام وأسعار وعملات لا تتغير قيمتها في الجهتين', () => {
    expect(translateArToEn('السعر ١٥٠٫٥٠ جنيه')).toContain('150');
    expect(translateEnToAr('Price 150.50 EGP')).toContain('150.50');
    expect(ensureLocalTranslation('منتج جديد ٢٤ ساعة', 'en')).toContain('24');
  });
  it('نص مخلوط عربي/إنجليزي/ماركة يفضل سليمًا بلا رموز تحكم', () => {
    for (const s of [
      'iPhone 15 برو ماكس',
      'Samsung غسالة 7 كيلو',
      'كفتة & ريش (كيلو)',
    ]) {
      const en = ensureLocalTranslation(s, 'en');
      expect(en.length).toBeGreaterThan(0);
      expect([...en].some((ch) => ch.charCodeAt(0) <= 8)).toBe(false);
    }
    expect(ensureLocalTranslation('iPhone 15 برو', 'en')).toContain('iPhone');
    expect(ensureLocalTranslation('   ', 'en')).toBe('');
    expect(ensureLocalTranslation(null, 'ar')).toBe('');
  });
});

describe('gap: هجرات وأوديت — ثوابت ثابتة', () => {
  it('كل ملف هجرة على القرص داخل السلسلة أو convergent أو rollback وحيد', () => {
    const runAll = readFileSync(join(MIG, 'run-all.sh'), 'utf8');
    const files = readdirSync(MIG).filter((f) => f.endsWith('.sql'));
    const orphans = files.filter((f) => !runAll.includes(f));
    expect(orphans).toEqual([]);
  });
  it('مرآة الأوديت: SQL الهجرة = SQL الإقلاع (نفس الزنادين)', () => {
    const mig = readFileSync(join(MIG, 'audit-append-only.sql'), 'utf8');
    for (const needle of [
      'trg_audit_log_append_only',
      'trg_audit_log_no_truncate',
      'BEFORE UPDATE OR DELETE',
      'BEFORE TRUNCATE',
    ]) {
      expect(mig).toContain(needle);
      expect(AUDIT_APPEND_ONLY_SQL).toContain(needle);
    }
  });
  it('كل جدول جديد في هجرة له ENABLE ROW LEVEL SECURITY في نفس الملف', () => {
    // AGENTS.md rule. Legacy files predate it and are immutable
    // (checksum) — they are covered by rls-deny-all-tables.sql at
    // the end of the chain; pin that cover instead of rewriting
    // history. Any NEW file (not in the legacy allowlist snapshot)
    // must carry its own RLS enable.
    const legacy = new Set([
      // Snapshot 2026-12-17: only these applied (immutable) files
      // create tables without same-file RLS; the chain-end sweep
      // covers them (verified live: 97 tables, 0 without RLS).
      'archive-estate-listing-fee.sql',
      'fresh-schema-convergence.sql',
      'r2-forms-coupons.sql',
      'r35-receipt-partial-unique-index.sql',
      'recurring-orders.sql',
    ]);
    const offenders: string[] = [];
    for (const f of readdirSync(MIG).filter((x) => x.endsWith('.sql'))) {
      const sql = readFileSync(join(MIG, f), 'utf8');
      const created = [
        ...sql.matchAll(
          /CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?"?(\w+)"?/gi,
        ),
      ].map((m) => m[1]);
      for (const table of created) {
        const rls = new RegExp(
          `ALTER TABLE (?:public\\.)?"?${table}"? ENABLE ROW LEVEL SECURITY`,
          'i',
        );
        if (!rls.test(sql) && !legacy.has(f)) offenders.push(`${f}:${table}`);
      }
    }
    expect(offenders).toEqual([]);
    const sweep = readFileSync(join(MIG, 'rls-deny-all-tables.sql'), 'utf8');
    expect(sweep).toMatch(/ENABLE ROW LEVEL SECURITY/);
  });
});

describe('gap: واجهة — عرض مقابل سيرفر وتبديل لغة RTL/LTR', () => {
  const html = readFileSync(FRONT, 'utf8');
  it('تبديل اللغة في نفس الشاشة: dir/lang يتبدلان بلا إعادة تحميل', () => {
    expect(html).toContain(
      "document.documentElement.setAttribute('dir', lang==='en' ? 'ltr' : 'rtl')",
    );
    expect(html).toContain(
      "document.documentElement.setAttribute('lang', lang)",
    );
    const setLang = html.slice(
      html.indexOf('function setLang(next, opts)'),
      html.indexOf('function setLang(next, opts)') + 3000,
    );
    expect(setLang).not.toMatch(/location\.reload|location\.href\s*=/);
  });
  it('عرض الفلوس دايمًا خانتين عشريتين زي السيرفر (piastre-exact)', () => {
    expect(html).toMatch(
      /function egp\(n\)[^}]*minimumFractionDigits: 2, maximumFractionDigits: 2/,
    );
  });
  it('حذف مستخدم: الحارس المالي واليتامى موجودان في الكود', () => {
    const admin = readFileSync(
      join(__dirname, 'admin', 'admin.module.ts'),
      'utf8',
    );
    // Slice to the next method (prettier expanded deleteUser past
    // the old fixed 30000-char window; OrderMessage sits beyond it).
    const del = admin.slice(
      admin.indexOf('async deleteUser('),
      admin.indexOf('async deleteCourierCompany('),
    );
    // Money guard: non-zero wallet / unsettled own refund / card
    // session refuse with 409 before anything is deleted.
    expect(del).toContain('WALLET_BALANCE_NOT_ZERO');
    expect(del).toContain('UNSETTLED_OWN_REFUND');
    // Orphan cascade rows that used to survive the account.
    for (const name of [
      'Favorite',
      'StockWatcher',
      'VendorTeamInvitation',
      'OrderMessage',
    ]) {
      expect(del).toContain(name);
    }
  });
});
