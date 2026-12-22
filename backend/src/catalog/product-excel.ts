// استيراد منتجات التاجر من Excel/CSV (Phase A-1، 2026-12-10).
//
// وحدة نقية (بلا Nest وبلا قاعدة بيانات) — نفس نمط budget-export.ts —
// حتى يغطيها unit spec دون تشغيل أي شيء. الخدمة في catalog.module.ts
// تفرض الصلاحيات وبوابات التفعيل/القسم ثم تستدعي هنا للقراءة والتحقق.
//
// ليه بلا مكتبة؟ المشروع مفيهوش أي مكتبة xlsx (اتفحص 2026-12-10)،
// وملف .xlsx في الحقيقة ZIP فيه XML. القراءة والكتابة هنا بأدوات
// Node المدمجة بس (zlib) — صفر اعتماد جديد وصفر وزن على النشر.
// القارئ يقرأ أول ورقة (أو ورقة «المنتجات» لو موجودة)، ويفهم
// sharedStrings وinlineStr والقيم الرقمية/النصية وقيم المعادلات
// المخزّنة (cached). الكاتب يبني قالب .xlsx حقيقي بورقتين:
// «المنتجات» (العناوين بس) و«الشرح والمثال».
//
// قرار الاستيراد: جزئي من ناحية التحقق (الصفوف السليمة تدخل
// والفاسدة ترجع بأخطاء عربية لكل صف) وذري من ناحية الكتابة
// (الخدمة تكتب السليم كله في transaction واحدة). الإضافة على دفعات
// متكررة مسموحة (أحمد 2026-12-10): الاسم المكرر (بعد تطبيع عربي)
// يُرفض داخل نفس الملف بس — لا مقابل منتجات التاجر الموجودة ولا
// بين دفعة ودفعة. الوصف والسعر إجباريان لكل صف والسعر أكبر من
// صفر؛ الصورة اختيارية (بلا صورة يُعيَّن افتراضي مناسب خادميًا).
import { inflateRawSync } from 'zlib';
import {
  PRODUCT_DESCRIPTION_MAX,
  PRODUCT_NAME_MAX,
  QuantityType,
  MAX_QUANTITY,
  PRODUCT_SIZES_MAX_COUNT,
  isValidProductSize,
  PRODUCT_SIZE_INVALID_MESSAGE_AR,
} from '../product-quantity';
import { isSafeProductImageUrl } from '../product-contract';
import { round2 } from '../money';
import { moneyHasValidScale } from '../education-resources';
import { bilingualPair } from '../content-i18n';

export const PRODUCT_IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const PRODUCT_IMPORT_MAX_ROWS = 500;
/** R3-D303 — رسالة حجم الملف الواحدة لكل المسارات (فلتر multer في
 *  catalog.module + فحص الخدمة): عربية وتذكر الحدين صراحة. */
export const PRODUCT_IMPORT_TOO_LARGE_MESSAGE_AR =
  'الملف كبير أوي — الحد الأقصى 2 ميجابايت (2MB) و500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني — مفيش أي منتج اتضاف.';

/** عناوين أعمدة القالب بالترتيب — العقد اللي التاجر بيملاه. */
export const PRODUCT_IMPORT_HEADERS = [
  'اسم المنتج *',
  'السعر (ج.م) *',
  'السعر قبل الخصم (ج.م)',
  'الوصف',
  'نوع الكمية',
  'الكمية بالمخزون',
  'وحدة البيع',
  'رابط الصورة',
  'المقاسات',
  'النوع',
  'متاح للبيع؟',
  'القسم',
  'اسم المنتج بالإنجليزية (اختياري — يتولد تلقائيًا)',
  'الوصف بالإنجليزية (اختياري — يتولد تلقائيًا)',
] as const;

export interface ImportedProductData {
  nameAr: string;
  /** إنجليزي مولد/مكتوب — أحمد 2026-12-15. */
  nameEn: string;
  descriptionEn: string;
  price: number;
  oldPrice: number | null;
  description: string;
  /** محدودة/مفتوحة — نفس عقد النموذج (product-quantity.ts). */
  quantityType: QuantityType;
  stock: number;
  unit: string;
  imageUrl: string;
  sizes: string[] | null;
  kind: 'product' | 'service';
  isAvailable: boolean;
}

export interface ImportRowError {
  row: number;
  name: string;
  errors: string[];
}
export interface ImportRowWarning {
  row: number;
  name: string;
  warnings: string[];
}
export type ProductImportField =
  | 'nameAr'
  | 'price'
  | 'oldPrice'
  | 'description'
  | 'quantityType'
  | 'stock'
  | 'unit'
  | 'imageUrl'
  | 'sizes'
  | 'kind'
  | 'isAvailable'
  | 'category'
  | 'nameEn'
  | 'descriptionEn';
export const PRODUCT_IMPORT_FIELDS: ProductImportField[] = [
  'nameAr',
  'price',
  'oldPrice',
  'description',
  'quantityType',
  'stock',
  'unit',
  'imageUrl',
  'sizes',
  'kind',
  'isAvailable',
  'category',
  'nameEn',
  'descriptionEn',
];
export interface ImportValidation {
  totalRows: number;
  valid: Array<{ row: number; data: ImportedProductData }>;
  errors: ImportRowError[];
  warnings: ImportRowWarning[];
  /** مطابقة الأعمدة المكتشفة/المختارة: حقل -> رقم عمود (0-based) وعنوانه. */
  mapping: Partial<
    Record<ProductImportField, { column: number; header: string }>
  >;
  detectedHeaders: string[];
  unmappedHeaders: Array<{ column: number; header: string }>;
}

/** خطأ ملف كامل (مش صف) — رسالته عربية جاهزة للعرض على التاجر. */
export class ProductImportFileError extends Error {}

/* ---------------- تطبيع عربي وأرقام ---------------- */

/** تطبيع للمقارنة بس (عناوين/أسماء مكررة): تشكيل وتطويل يتشالوا،
 *  وهمزات/تاء مربوطة/ألف مقصورة تتوحّد — «كفتة» و«كفته» نفس المنتج. */
const scalarText = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    ? String(v)
    : '';

export function normalizeAr(s: unknown): string {
  return scalarText(s)
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeader(s: unknown): string {
  return normalizeAr(s)
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** رقم من خلية: أرقام عربية (٠١٢٣) وفاصلة عشرية وفواصل آلاف و«ج.م»
 *  كلها تتفهم. null = مش رقم. */
export function parseArNumber(raw: unknown): number | null {
  let s = scalarText(raw).trim();
  if (!s) return null;
  s = s
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/٬/g, '')
    .replace(/ج\.?\s*م\.?|جنيه|egp/gi, '')
    .replace(/\s+/g, '');
  if (s.includes(',') && s.includes('.')) s = s.replace(/,/g, '');
  else if (s.includes(',')) {
    // فاصلة واحدة وبعدها رقم أو رقمين = عشرية (12,5)؛ غير كده آلاف.
    s = /^-?\d+,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  }
  // Gap 2026-12-17: Excel writes large/small numeric cells in
  // scientific notation (1.25E4) — the raw <v> reached here and
  // was rejected as "not a number". Accept it (finite only), and
  // a leading '+' like typed input.
  if (!/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/* ---------------- ZIP (قراءة وكتابة بلا مكتبة) ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP بطريقة التخزين (store) — كفاية لقالب صغير ويفتحه Excel عادي. */
export function zipStore(
  entries: Array<{ name: string; data: Buffer }>,
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, e.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + e.data.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const ZIP_MAX_ENTRIES = 100;
const ZIP_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** Entries the importer actually reads. Anything else in the zip
 *  (media, embeddings, calcChain…) is never inflated or retained. */
const XLSX_NEEDED_ENTRY =
  /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/;

/** فك ZIP مع حدود ضد zip-bomb: عدد ملفات وحجم مفكوك إجمالي ولكل ملف.
 *  Audit-api-edge H2: the old cap trusted the central directory's
 *  DECLARED rawSize while inflating each entry to 8 MB and
 *  retaining all of them — 100 entries declaring tiny sizes could
 *  expand to ~800 MB retained. Now: only needed entries are
 *  inflated, the cap counts ACTUAL inflated bytes cumulatively
 *  (maxOutputLength shrinks with the remaining budget), and a
 *  declared size that disagrees with the actual output rejects
 *  the file. */
function unzipEntries(buf: Buffer): Map<string, Buffer> {
  const bad = () =>
    new ProductImportFileError(
      'الملف مش ملف Excel سليم (.xlsx) — نزّل القالب من هنا واملاه، أو احفظ ملفك بصيغة Excel ‏(.xlsx) وحاول تاني.',
    );
  let eocd = -1;
  for (
    let i = buf.length - 22;
    i >= Math.max(0, buf.length - 22 - 65536);
    i--
  ) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  const count = buf.readUInt16LE(eocd + 10);
  if (count > ZIP_MAX_ENTRIES) throw bad();
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad();
    const method = buf.readUInt16LE(p + 10);
    const centralCrc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf
      .subarray(p + 46, p + 46 + nameLen)
      .toString('utf8')
      .replace(/^\//, '');
    p += 46 + nameLen + extraLen + commentLen;
    if (nameLen > 512) throw bad();
    // H2: skip (never inflate/retain) entries the importer does
    // not read, and reject duplicate names outright.
    if (!XLSX_NEEDED_ENTRY.test(name)) continue;
    if (out.has(name)) throw bad();
    if (rawSize > ZIP_MAX_ENTRY_BYTES) throw bad();
    if (
      localOffset + 30 > buf.length ||
      buf.readUInt32LE(localOffset) !== 0x04034b50
    )
      throw bad();
    // Gap 2026-12-17: local header must agree with the central
    // directory (method + name) — a swapped local entry used to
    // be read under the central entry's identity.
    if (buf.readUInt16LE(localOffset + 8) !== method) throw bad();
    const lNameLen0 = buf.readUInt16LE(localOffset + 26);
    if (
      buf
        .subarray(localOffset + 30, localOffset + 30 + lNameLen0)
        .toString('utf8')
        .replace(/^\//, '') !== name
    )
      throw bad();
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    if (comp.length !== compSize) throw bad();
    // Actual-bytes budget: this entry may inflate to at most the
    // per-entry cap AND whatever total budget remains.
    const budget = Math.min(ZIP_MAX_ENTRY_BYTES, ZIP_MAX_TOTAL_BYTES - total);
    if (budget <= 0) throw bad();
    let data: Buffer;
    try {
      data =
        method === 0
          ? Buffer.from(comp)
          : method === 8
            ? inflateRawSync(comp, { maxOutputLength: budget })
            : (() => {
                throw bad();
              })();
    } catch (e) {
      if (e instanceof ProductImportFileError) throw e;
      throw bad();
    }
    // Declared-vs-actual mismatch = lying central directory.
    if (data.length !== rawSize) throw bad();
    // Gap 2026-12-17: CRC was never verified — same-length
    // corruption (price digit flipped in transit/storage) parsed
    // as a valid product. Verify against the central directory.
    if (crc32(data) !== centralCrc) throw bad();
    total += data.length;
    if (total > ZIP_MAX_TOTAL_BYTES) throw bad();
    out.set(name, data);
  }
  return out;
}

/* ---------------- XML خفيف ---------------- */

function xmlDecode(s: string): string {
  const cp = (n: number): string => {
    if (
      !Number.isFinite(n) ||
      n < 0 ||
      n > 0x10ffff ||
      (n >= 0xd800 && n <= 0xdfff) ||
      (n < 0x20 && n !== 0x09 && n !== 0x0a && n !== 0x0d)
    )
      throw new ProductImportFileError('ملف الإكسل فيه رموز غير صالحة');
    return String.fromCodePoint(n);
  };
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_: string, h: string) =>
      cp(parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_: string, d: string) => cp(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name.replace(':', '\\:')}="([^"]*)"`).exec(tag);
  return m ? xmlDecode(m[1]) : null;
}

/* P1-1 (uploads-extra 2026-12-21): linear XML element scanner.
 * The old /<row...>([\s\S]*?)<\/row>/g-style regexes are
 * quadratic on a sheet of millions of unclosed <row> tags (each
 * failed match rescans to end-of-text) — one 2 MB import could
 * freeze the single Node thread. This scanner walks with indexOf
 * only: every character is visited a bounded number of times,
 * unclosed/nested elements and over-cap element counts reject
 * immediately, and tag headers are length-capped so attr()
 * regexes only ever run on tiny strings. */
export interface XmlElement {
  attrs: string;
  body: string;
}
const XML_TAG_HEADER_MAX = 4096;
const XLSX_TOO_BIG_AR =
  'الملف كبير أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.';
function xmlBad(): ProductImportFileError {
  return new ProductImportFileError(
    'الملف مش ملف Excel سليم (.xlsx) — نزّل القالب من هنا واملاه وحاول تاني.',
  );
}
export function scanXmlElements(
  xml: string,
  name: string,
  maxCount: number,
): XmlElement[] {
  const out: XmlElement[] = [];
  const open = `<${name}`;
  const close = `</${name}>`;
  let pos = 0;
  for (;;) {
    const start = xml.indexOf(open, pos);
    if (start < 0) return out;
    const after = xml[start + open.length];
    if (after !== '>' && after !== '/' && !/\s/.test(after ?? '')) {
      pos = start + open.length; // e.g. <rowBreaks> is not <row>
      continue;
    }
    if (out.length >= maxCount)
      throw new ProductImportFileError(XLSX_TOO_BIG_AR);
    let gt = -1;
    let quote = '';
    for (let i = start + open.length; i < xml.length; i++) {
      if (i - start > XML_TAG_HEADER_MAX) throw xmlBad();
      const ch = xml[i];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') {
        gt = i;
        break;
      }
    }
    if (gt < 0) throw xmlBad();
    const header = xml.slice(start + open.length, gt);
    if (header.endsWith('/')) {
      out.push({ attrs: header.slice(0, -1), body: '' });
      pos = gt + 1;
      continue;
    }
    const closeAt = xml.indexOf(close, gt + 1);
    if (closeAt < 0) throw xmlBad(); // unclosed: reject, never rescan
    const body = xml.slice(gt + 1, closeAt);
    // Nested same-name element = malformed for every element this
    // importer reads (row/c/si/t/v never legitimately nest).
    if (body.includes(open)) {
      const nested = body.indexOf(open);
      const nAfter = body[nested + open.length];
      if (nAfter === '>' || nAfter === '/' || /\s/.test(nAfter ?? ''))
        throw xmlBad();
    }
    out.push({ attrs: header, body });
    pos = closeAt + close.length;
  }
}
/** Opening tags only (workbook sheets / relationships). */
function scanXmlOpenTags(
  xml: string,
  name: string,
  maxCount: number,
): string[] {
  const out: string[] = [];
  const open = `<${name}`;
  let pos = 0;
  for (;;) {
    const start = xml.indexOf(open, pos);
    if (start < 0) return out;
    const after = xml[start + open.length];
    if (after !== '>' && after !== '/' && !/\s/.test(after ?? '')) {
      pos = start + open.length;
      continue;
    }
    if (out.length >= maxCount)
      throw new ProductImportFileError(XLSX_TOO_BIG_AR);
    const gt = xml.indexOf('>', start);
    if (gt < 0 || gt - start > XML_TAG_HEADER_MAX) throw xmlBad();
    out.push(xml.slice(start, gt + 1));
    pos = gt + 1;
  }
}

/** كل نصوص <t> داخل مقطع XML (shared string أو inlineStr). */
function tTexts(xml: string): string {
  let out = '';
  for (const el of scanXmlElements(xml, 't', 10_000)) out += xmlDecode(el.body);
  return out;
}

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** قراءة .xlsx إلى شبكة نصوص (صف × عمود). أول ورقة، أو «المنتجات». */
export function parseXlsx(buf: Buffer): string[][] {
  const files = unzipEntries(buf);
  const workbook = files.get('xl/workbook.xml')?.toString('utf8');
  if (!workbook)
    throw new ProductImportFileError(
      'الملف مش ملف Excel سليم (.xlsx) — نزّل القالب من هنا واملاه، أو احفظ ملفك بصيغة Excel ‏(.xlsx) وحاول تاني.',
    );
  const rels = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const relMap = new Map<string, string>();
  for (const tag of scanXmlOpenTags(rels, 'Relationship', 1000)) {
    const id = attr(tag, 'Id');
    const target = attr(tag, 'Target');
    if (id && target)
      relMap.set(id, target.replace(/^\/?xl\//, '').replace(/^\//, ''));
  }
  const sheets: Array<{ name: string; path: string }> = [];
  for (const tag of scanXmlOpenTags(workbook, 'sheet', 1000)) {
    const name = attr(tag, 'name') ?? '';
    const rid = attr(tag, 'r:id');
    const target = rid ? relMap.get(rid) : undefined;
    sheets.push({
      name,
      path: target
        ? `xl/${target}`
        : `xl/worksheets/sheet${sheets.length + 1}.xml`,
    });
  }
  if (!sheets.length)
    throw new ProductImportFileError(
      'ملف Excel مفيهوش أي ورقة — نزّل القالب واملا ورقة «المنتجات».',
    );
  const sheet =
    sheets.find((s) => normalizeAr(s.name) === normalizeAr('المنتجات')) ??
    sheets[0];
  const sheetXml = files.get(sheet.path)?.toString('utf8');
  if (!sheetXml)
    throw new ProductImportFileError(
      'ماقدرناش نقرا ورقة المنتجات من الملف — نزّل القالب وحاول تاني.',
    );

  const shared: string[] = [];
  const sharedXml = files.get('xl/sharedStrings.xml')?.toString('utf8');
  if (sharedXml) {
    // H2 bound retained shared strings (500 rows × 12 cols of real
    // data needs nowhere near 20k); the scanner enforces it while
    // walking, in linear time.
    for (const el of scanXmlElements(sharedXml, 'si', 20_000))
      shared.push(tTexts(el.body));
  }

  // H2: row/column indexes are attacker-controlled — cap them
  // BEFORE allocating the grid (r="999999999" used to push a
  // billion empty rows). Legit files: ≤500 products + header.
  const MAX_GRID_ROW = 2000;
  const MAX_GRID_COL = 32;
  const grid: string[][] = [];
  const seenRows = new Set<number>();
  let cellCount = 0;
  for (const rowEl of scanXmlElements(sheetXml, 'row', MAX_GRID_ROW + 2)) {
    const rowAttrs = rowEl.attrs;
    const rAttr = attr(rowAttrs, 'r');
    const rowIdx = rAttr ? parseInt(rAttr, 10) - 1 : grid.length;
    if (!Number.isInteger(rowIdx) || rowIdx < 0 || rowIdx > MAX_GRID_ROW) {
      throw new ProductImportFileError(
        'الملف فيه صفوف كتير أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.',
      );
    }
    // Gap 2026-12-17: a repeated row index silently overwrote the
    // earlier row (last-wins) — reject the file instead.
    if (seenRows.has(rowIdx))
      throw new ProductImportFileError(
        'الملف فيه صف مكرر — نزّل القالب من هنا واملاه وحاول تاني.',
      );
    seenRows.add(rowIdx);
    const cells: string[] = [];
    const seenCols = new Set<number>();
    let nextCol = 0;
    const body = rowEl.body;
    for (const cEl of scanXmlElements(body, 'c', MAX_GRID_COL + 2)) {
      if (++cellCount > 100_000)
        throw new ProductImportFileError(
          'الملف كبير أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.',
        );
      const cAttrs = cEl.attrs;
      const ref = attr(cAttrs, 'r');
      const col = ref ? colIndex(ref) : nextCol;
      if (!Number.isInteger(col) || col < 0 || col > MAX_GRID_COL) {
        throw new ProductImportFileError(
          'الملف فيه أعمدة كتير أوي — نزّل القالب من هنا واملا أعمدته بس وحاول تاني.',
        );
      }
      if (seenCols.has(col))
        throw new ProductImportFileError(
          'الملف فيه خلية مكررة في نفس الصف — نزّل القالب من هنا واملاه وحاول تاني.',
        );
      seenCols.add(col);
      nextCol = col + 1;
      const type = attr(cAttrs, 't');
      const inner = cEl.body;
      let value = '';
      if (type === 'inlineStr') value = tTexts(inner);
      else {
        const v = scanXmlElements(inner, 'v', 2)[0]?.body;
        if (v !== undefined) {
          if (type === 'e') {
            // Gap 2026-12-17: an Excel error cell (#DIV/0!) used
            // to import as a literal product name. It is a missing
            // value — the row validator reports it in Arabic.
            value = '';
          } else if (type === 's') {
            const idx = parseInt(v, 10);
            if (!Number.isInteger(idx) || idx < 0 || idx >= shared.length) {
              throw new ProductImportFileError(
                'الملف مش ملف Excel سليم (.xlsx) — نزّل القالب من هنا واملاه وحاول تاني.',
              );
            }
            value = shared[idx];
          } else {
            value = type === 'b' ? (v === '1' ? 'نعم' : 'لا') : xmlDecode(v);
          }
        }
      }
      while (cells.length <= col) cells.push('');
      cells[col] = value;
    }
    while (grid.length <= rowIdx) grid.push([]);
    grid[rowIdx] = cells;
  }
  return grid;
}

/** قراءة CSV (فاصلة/فاصلة منقوطة/تاب، اقتباس RFC4180، BOM). */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const nlAt = src.search(/\r|\n/);
  const firstLine = nlAt < 0 ? src : src.slice(0, nlAt);
  // P2-9: count delimiters with a capped loop — split() on a
  // million-comma first line materialised a million-entry array.
  const counts = [',', ';', '\t'].map((d) => {
    let n = 0;
    for (let i = 0; i < firstLine.length && n <= 64; i++)
      if (firstLine[i] === d) n++;
    return n;
  });
  const delim = [',', ';', '\t'][counts.indexOf(Math.max(...counts))];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  // H2: a 2 MB CSV of bare newlines/commas must not materialise a
  // million-row grid before validation counts it.
  const pushCell = () => {
    // CATALOG-EXTRA P2-9: cap DURING the scan — a million-comma row
    // used to build a million-entry array before pushRow rejected it,
    // and a giant cell was echoed whole into row-error messages.
    if (row.length >= 64 || cell.length > 10_000) {
      throw new ProductImportFileError(
        'الملف فيه صفوف كتير أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.',
      );
    }
    row.push(cell);
    cell = '';
  };
  const pushRow = () => {
    if (rows.length > 2000 || row.length > 64) {
      throw new ProductImportFileError(
        'الملف فيه صفوف كتير أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.',
      );
    }
    rows.push(row);
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else {
        cell += ch;
        if (cell.length > 10_000)
          throw new ProductImportFileError(
            'الملف فيه خلية كبيرة أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.',
          );
      }
      // Gap 2026-12-17: a quote mid-cell (عسل "بلدي) used to flip
      // into quoted mode and swallow delimiters/newlines; RFC4180
      // quoting only starts at the beginning of a cell.
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) {
      pushCell();
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      pushCell();
      pushRow();
      row = [];
    } else {
      cell += ch;
      if (cell.length > 10_000)
        throw new ProductImportFileError(
          'الملف فيه خلية كبيرة أوي — الحد الأقصى 500 منتج في المرة الواحدة. قسّم المنتجات على ملفات أصغر وحاول تاني.',
        );
    }
  }
  // Gap 2026-12-17: an unterminated quote silently merged the
  // rest of the file into one cell — reject with an Arabic fix.
  if (quoted)
    throw new ProductImportFileError(
      'الملف فيه علامة اقتباس مش مقفولة — راجع الصفوف اللي فيها اقتباس وحاول تاني، أو نزّل القالب من هنا.',
    );
  if (cell !== '' || row.length) {
    pushCell();
    pushRow();
  }
  return rows;
}

/** مدخل واحد: يميّز xlsx من CSV بالمحتوى والامتداد ويرفض الباقي عربيًا. */
export function parseProductImportFile(
  buf: Buffer,
  filename: string,
): string[][] {
  if (!buf.length)
    throw new ProductImportFileError(
      'الملف فاضي — اختر ملف Excel ‏(.xlsx) أو CSV فيه منتجاتك.',
    );
  const lower = (filename || '').toLowerCase();
  const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
  if (lower.endsWith('.xls') && !lower.endsWith('.xlsx')) {
    throw new ProductImportFileError(
      'صيغة Excel القديمة (.xls) مش مدعومة — افتح الملف واحفظه بصيغة Excel ‏(.xlsx) أو نزّل القالب من هنا.',
    );
  }
  if (isZip || lower.endsWith('.xlsx')) {
    if (!isZip)
      throw new ProductImportFileError(
        'الملف ده مش Excel سليم (.xlsx) — نزّل القالب من هنا واملاه وحاول تاني.',
      );
    return parseXlsx(buf);
  }
  if (
    lower.endsWith('.csv') ||
    lower.endsWith('.txt') ||
    !lower.includes('.')
  ) {
    const text = buf.toString('utf8');
    if (text.includes('\uFFFD') && !/[؀-ۿ]/.test(text)) {
      throw new ProductImportFileError(
        'ماقدرناش نقرا الملف — احفظه بصيغة CSV ‏(UTF-8) أو Excel ‏(.xlsx) وحاول تاني.',
      );
    }
    return parseCsv(text);
  }
  throw new ProductImportFileError(
    'نوع الملف مش مدعوم — ارفع ملف Excel ‏(.xlsx) أو CSV بس، أو نزّل القالب الجاهز من هنا.',
  );
}

/* ---------------- قالب .xlsx ---------------- */

function sheetXml(
  rows: string[][],
  widths: number[],
  headerRow = false,
): string {
  const cols = widths
    .map(
      (w, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`,
    )
    .join('');
  const body = rows
    .map((r, ri) => {
      const cells = r
        .map((v, ci) => {
          if (v === '') return '';
          const ref = `${String.fromCharCode(65 + ci)}${ri + 1}`;
          const style = headerRow && ri === 0 ? ' s="1"' : '';
          return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join('');
  const filter = headerRow
    ? `<autoFilter ref="A1:${String.fromCharCode(64 + rows[0].length)}1"/>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" rightToLeft="1">${headerRow ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''}</sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData>${filter}</worksheet>`;
}

/** قالب التاجر: ورقة منتجات بالعناوين + ورقة شرح ومثال (المثال مش
 *  في ورقة المنتجات عشان رفع القالب زي ما هو ما يخلقش منتج وهمي). */
export function buildProductTemplateXlsx(): Buffer {
  const help: string[][] = [
    ['إزاي تملا القالب؟'],
    [
      '١) اكتب كل منتج في صف واحد في ورقة «المنتجات»، ومتغيّرش أسماء الأعمدة في الصف الأول.',
    ],
    [
      '٢) الأعمدة اللي عليها نجمة (*) إجبارية: اسم المنتج والسعر بس. السعر لازم يكون أكبر من صفر. الوصف اختياري (هو اللي يظهر للعميل لو كتبته، وتقدر تكمّله بعدين من اللوحة) وباقي الأعمدة اختيارية.',
    ],
    [
      '٣) نوع الكمية: اكتب «محدودة» لو عندك مخزون حقيقي بينقص مع البيع ويقف عند الصفر (صيدلية/محل)، أو «مفتوحة» لو المنتج بيُجهَّز عند الطلب بلا حد (مطعم). الفاضي = محدودة.',
    ],
    [
      '٤) الكمية بالمخزون (للمحدودة بس): عدد صحيح (٠ أو أكتر). لو سيبتها فاضية مع «محدودة» هتتحسب صفر ويظهر تحذير. مع «مفتوحة» سيبها فاضية — مش هتتحسب ولا هتوقف البيع.',
    ],
    ['٥) وحدة البيع: قطعة أو كيلو أو لتر أو عبوة (الفاضي = قطعة).'],
    [
      '٦) رابط الصورة: رابط إنترنت كامل يبدأ بـ https:// — أو سيبه فاضي وهنحط صورة افتراضية مناسبة للمنتج تلقائيًا (وتقدر ترفع صورتك بعدين من اللوحة).',
    ],
    ['٧) المقاسات: للملابس بس، افصل بينها بفاصلة عربية (،) زي: S، M، L'],
    ['٨) النوع: منتج (يتباع من السلة) أو خدمة (تتحجز) — الفاضي = منتج.'],
    ['٩) متاح للبيع؟: نعم أو لا — الفاضي = نعم.'],
    [
      '١٠) القسم: منتجاتك كلها في قسم نشاطك تلقائيًا — سيب العمود فاضي، أو اكتب اسم قسمك بالظبط.',
    ],
    [
      '١١) بعد الرفع هنقولك كل صف نجح ولا فشل وليه. الصفوف السليمة تدخل حتى لو غيرها فشل، وتصلّح الفاشل وترفعه لوحده.',
    ],
    [
      '١٢) تقدر تضيف منتجاتك على دفعات متكررة، حتى لو الاسم موجود عندك من دفعة قبل كده. الممنوع بس إن نفس الاسم يتكرر مرتين جوه نفس الملف.',
    ],
    [''],
    ['مثال لصف منتج (انسخ الشكل ده في ورقة «المنتجات»):'],
    [...PRODUCT_IMPORT_HEADERS],
    [
      'كفتة مشوية (كيلو)',
      '320',
      '380',
      'كفتة بلدي على الفحم',
      'مفتوحة',
      '',
      'كيلو',
      '',
      '',
      'منتج',
      'نعم',
      '',
    ],
    [
      'عباية سوداء',
      '650',
      '',
      'عباية خليجي بتطريز خفيف',
      'محدودة',
      '12',
      'قطعة',
      '',
      '52، 54، 56',
      'منتج',
      'نعم',
      '',
    ],
  ];
  const files: Array<{ name: string; data: Buffer }> = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookView rightToLeft="1"/><sheets><sheet name="المنتجات" sheetId="1" r:id="rId1"/><sheet name="الشرح والمثال" sheetId="2" r:id="rId2"/></sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    },
    {
      name: 'xl/styles.xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF11603F"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.from(
        sheetXml(
          [[...PRODUCT_IMPORT_HEADERS]],
          [28, 14, 18, 36, 14, 16, 14, 30, 18, 12, 14, 16, 30, 36],
          true,
        ),
      ),
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: Buffer.from(sheetXml(help, [110])),
    },
  ];
  return zipStore(files);
}

/* ---------------- تحقق الصفوف ---------------- */

type Field = ProductImportField;

const HEADER_ALIASES: Record<string, Field> = {};
function alias(field: Field, names: string[]) {
  for (const n of names) HEADER_ALIASES[normalizeHeader(n)] = field;
}
alias('nameAr', [
  'اسم المنتج',
  'الاسم',
  'المنتج',
  'name',
  'product',
  'product name',
]);
alias('price', ['السعر', 'سعر البيع', 'price']);
alias('oldPrice', [
  'السعر قبل الخصم',
  'السعر القديم',
  'قبل الخصم',
  'old price',
]);
alias('description', ['الوصف', 'وصف المنتج', 'description', 'desc']);
alias('quantityType', [
  'نوع الكمية',
  'الكمية مفتوحة ولا محدودة',
  'quantity type',
  'quantitytype',
]);
alias('stock', [
  'الكمية بالمخزون',
  'الكمية',
  'المخزون',
  'العدد',
  'stock',
  'quantity',
  'qty',
]);
alias('unit', ['وحدة البيع', 'الوحدة', 'unit']);
alias('imageUrl', ['رابط الصورة', 'الصورة', 'image', 'image url', 'imageurl']);
alias('sizes', ['المقاسات', 'المقاس', 'sizes', 'size']);
alias('kind', ['النوع', 'نوع العنصر', 'kind', 'type']);
alias('isAvailable', [
  'متاح للبيع؟',
  'متاح',
  'متاح للبيع',
  'available',
  'isavailable',
]);
alias('category', ['القسم', 'الفئة', 'category']);
alias('nameEn', [
  'اسم المنتج بالإنجليزية',
  'الاسم بالإنجليزية',
  'name en',
  'english name',
  'nameen',
]);
alias('descriptionEn', [
  'الوصف بالإنجليزية',
  'وصف بالإنجليزية',
  'description en',
  'english description',
  'descriptionen',
]);

const UNIT_ALIASES: Record<string, string> = {
  [normalizeAr('قطعة')]: 'piece',
  piece: 'piece',
  [normalizeAr('كيلو')]: 'kilo',
  kilo: 'kilo',
  kg: 'kilo',
  [normalizeAr('لتر')]: 'liter',
  liter: 'liter',
  litre: 'liter',
  [normalizeAr('عبوة')]: 'pack',
  pack: 'pack',
};

export interface ImportValidateContext {
  /** قسم النشاط (اسم وسلاج) — عمود القسم لو اتملى لازم يطابقه. */
  categoryName?: string | null;
  categorySlug?: string | null;
  /** مطابقة يدوية من شاشة المعاينة: حقل -> رقم عمود 0-based.
   *  تكسب على العناوين المعروفة؛ -1 يعني تجاهل الحقل. */
  mapping?: Partial<Record<ProductImportField, number>>;
}

/** تحقق شبكة مقروءة صفًا صفًا. أخطاء الملف الكلي ترمي
 *  ProductImportFileError؛ أخطاء الصفوف ترجع في النتيجة. */
export function validateProductImport(
  grid: string[][],
  ctx: ImportValidateContext,
): ImportValidation {
  const isEmptyRow = (r: string[]) => r.every((c) => !String(c ?? '').trim());
  const headerIdx = grid.findIndex((r) => !isEmptyRow(r));
  if (headerIdx < 0)
    throw new ProductImportFileError(
      'الملف فاضي — مفيهوش أي صفوف. نزّل القالب واملا منتجاتك في ورقة «المنتجات».',
    );
  const colOf = new Map<Field, number>();
  const headerOf = new Map<Field, string>();
  const duplicateHeaders: string[] = [];
  grid[headerIdx].forEach((h, i) => {
    const field = HEADER_ALIASES[normalizeHeader(h)];
    if (!field) return;
    if (colOf.has(field)) {
      // R3-D304: عمود معروف مكرر (نفس العنوان أو مرادفه، زي «السعر»
      // مرتين أو «السعر» و«price») كان يكسب الأول بصمت — سعر غلط
      // ممكن يدخل بلا أي إشارة. الرفض الكلي قبل أي صف هو العقد.
      const label = String(h ?? '').trim() || headerOf.get(field) || '';
      if (label && !duplicateHeaders.includes(label))
        duplicateHeaders.push(label);
      return;
    }
    colOf.set(field, i);
    headerOf.set(field, String(h ?? '').trim());
  });
  if (duplicateHeaders.length)
    throw new ProductImportFileError(
      `عمود «${duplicateHeaders.join('» و«')}» مكرر في الصف الأول — كل عمود يظهر مرة واحدة بس. احذف العمود المكرر من الملف وحاول تاني — مفيش أي منتج اتضاف.`,
    );
  // مطابقة يدوية (خطوة ٤): التاجر يربط أعمدة ملفه بنفسه من المعاينة.
  if (ctx.mapping) {
    // CATALOG-EXTRA P2-7: seed the collision map with the
    // auto-detected columns — mapping description onto the detected
    // price column used to make one column serve two fields.
    const usedCols = new Map<number, Field>();
    for (const [f, c] of colOf) usedCols.set(c, f);
    for (const [field, col] of Object.entries(ctx.mapping) as Array<
      [Field, number]
    >) {
      if (!PRODUCT_IMPORT_FIELDS.includes(field)) continue;
      if (col === -1) {
        const prev = colOf.get(field);
        if (prev !== undefined && usedCols.get(prev) === field)
          usedCols.delete(prev);
        colOf.delete(field);
        continue;
      }
      if (!Number.isInteger(col) || col < 0 || col >= grid[headerIdx].length) {
        throw new ProductImportFileError(
          'مطابقة الأعمدة فيها عمود مش موجود في الملف — راجع المطابقة وحاول تاني.',
        );
      }
      const other = usedCols.get(col);
      if (other && other !== field) {
        throw new ProductImportFileError(
          'نفس العمود مربوط بحقلين — كل عمود يروح لحقل واحد بس.',
        );
      }
      const prevCol = colOf.get(field);
      if (
        prevCol !== undefined &&
        prevCol !== col &&
        usedCols.get(prevCol) === field
      )
        usedCols.delete(prevCol);
      usedCols.set(col, field);
      colOf.set(field, col);
      headerOf.set(field, String(grid[headerIdx][col] ?? '').trim());
    }
  }
  if (!colOf.has('nameAr') || !colOf.has('price')) {
    throw new ProductImportFileError(
      'ماقدرناش نلاقي عمودي «اسم المنتج» و«السعر» في الصف الأول — متغيّرش أسماء أعمدة القالب، أو نزّل القالب من هنا واملاه.',
    );
  }
  const dataRows = grid
    .map((cells, i) => ({ cells, row: i + 1 }))
    .slice(headerIdx + 1)
    .filter(({ cells }) => !isEmptyRow(cells));
  if (!dataRows.length)
    throw new ProductImportFileError(
      'الملف فيه العناوين بس ومفيهوش منتجات — اكتب كل منتج في صف تحت العناوين وحاول تاني.',
    );
  if (dataRows.length > PRODUCT_IMPORT_MAX_ROWS)
    throw new ProductImportFileError(
      `الملف فيه ${dataRows.length} منتج — الحد الأقصى ${PRODUCT_IMPORT_MAX_ROWS} منتج في المرة الواحدة. قسّم الملف وحاول تاني.`,
    );

  // CATALOG-EXTRA P2-9: never echo a giant cell whole in an error.
  const short = (v: string): string =>
    v.length > 80 ? `${v.slice(0, 80)}…` : v;
  const cell = (cells: string[], field: Field): string => {
    const i = colOf.get(field);
    return i === undefined ? '' : String(cells[i] ?? '').trim();
  };
  const seenInFile = new Set<string>();
  const valid: ImportValidation['valid'] = [];
  const errors: ImportRowError[] = [];
  const warnings: ImportRowWarning[] = [];

  for (const { cells, row } of dataRows) {
    const errs: string[] = [];
    const warns: string[] = [];
    const nameAr = cell(cells, 'nameAr');
    if (!nameAr) errs.push('اسم المنتج فاضي — اكتب اسم المنتج.');
    else if (nameAr.length > PRODUCT_NAME_MAX)
      errs.push(
        `اسم المنتج طويل أوي (أكتر من ${PRODUCT_NAME_MAX} حرف) — اختصره.`,
      );

    const priceRaw = cell(cells, 'price');
    const price = parseArNumber(priceRaw);
    if (!priceRaw) errs.push('السعر فاضي — اكتب سعر المنتج بالجنيه.');
    else if (price === null)
      errs.push(
        `السعر «${short(priceRaw)}» مش رقم مفهوم — اكتبه أرقام بس زي 150 أو 150.50.`,
      );
    else if (round2(price) <= 0) errs.push('السعر لازم يكون أكبر من صفر.');
    // Money-adv7 P2-8: >2 decimals rejected, never silently
    // rounded (10.005 used to import as 10.01).
    else if (!moneyHasValidScale(price))
      errs.push(
        'السعر لازم يكون بالقرش (خانتين عشريتين كحد أقصى زي 150.50) — راجع الرقم.',
      );
    else if (price > 99999999.99) errs.push('السعر كبير أوي — راجع الرقم.');

    let oldPrice: number | null = null;
    const oldRaw = cell(cells, 'oldPrice');
    if (oldRaw) {
      const parsed = parseArNumber(oldRaw);
      if (parsed === null)
        errs.push(`السعر قبل الخصم «${short(oldRaw)}» مش رقم مفهوم.`);
      else if (price !== null && round2(parsed) <= round2(price))
        errs.push(
          'السعر قبل الخصم لازم يكون أكبر من السعر الحالي — أو سيبه فاضي لو مفيش خصم.',
        );
      else if (!moneyHasValidScale(parsed))
        errs.push(
          'السعر قبل الخصم لازم يكون بالقرش (خانتين عشريتين كحد أقصى) — راجع الرقم.',
        );
      else if (parsed > 99999999.99)
        errs.push('السعر قبل الخصم كبير أوي — راجع الرقم.');
      else oldPrice = round2(parsed);
    }

    // Ahmed 2026-12-15: الوصف اختياري في الاستيراد كمان (اسم+سعر بس إجباريان).
    const description = cell(cells, 'description');
    if (description.length > PRODUCT_DESCRIPTION_MAX)
      errs.push(
        `الوصف طويل أوي (أكتر من ${PRODUCT_DESCRIPTION_MAX} حرف) — اختصره.`,
      );
    const nameEnRaw = cell(cells, 'nameEn');
    if (nameEnRaw.length > PRODUCT_NAME_MAX)
      errs.push(
        `اسم المنتج بالإنجليزية طويل أوي (أكتر من ${PRODUCT_NAME_MAX} حرف) — اختصره.`,
      );
    const descriptionEnRaw = cell(cells, 'descriptionEn');
    if (descriptionEnRaw.length > PRODUCT_DESCRIPTION_MAX)
      errs.push(
        `الوصف بالإنجليزية طويل أوي (أكتر من ${PRODUCT_DESCRIPTION_MAX} حرف) — اختصره.`,
      );

    // نوع الكمية: «مفتوحة» بلا رقم ولا حجب؛ «محدودة» (أو فاضي)
    // تتطلب مخزونًا صحيحًا >= 0، والفراغ = صفر مع تحذير ظاهر.
    let quantityType: QuantityType = 'limited';
    const qtRaw = cell(cells, 'quantityType');
    if (qtRaw) {
      const q = normalizeAr(qtRaw);
      if (
        q === normalizeAr('مفتوحة') ||
        q === normalizeAr('مفتوح') ||
        q === 'open'
      )
        quantityType = 'open';
      else if (
        q === normalizeAr('محدودة') ||
        q === normalizeAr('محدود') ||
        q === 'limited'
      )
        quantityType = 'limited';
      else
        errs.push(
          `نوع الكمية «${short(qtRaw)}» مش معروف — اكتب «محدودة» أو «مفتوحة» (أو سيبه فاضي = محدودة).`,
        );
    }
    let stock = 0;
    const stockRaw = cell(cells, 'stock');
    if (!stockRaw && quantityType === 'limited')
      warns.push(
        'الكمية بالمخزون فاضية فاتحسبت صفر — عدّلها من اللوحة أو في الملف، أو اكتب نوع الكمية «مفتوحة» لو المنتج بيُجهَّز عند الطلب.',
      );
    else if (quantityType === 'open') {
      // مفتوحة: رقم المخزون لا يُطلب ولا يحجب — يُحفظ لو سليم،
      // وغير السليم تحذير ظاهر لا صمت (coverage EX-P2-6).
      const parsed = parseArNumber(stockRaw);
      if (
        parsed !== null &&
        parsed >= 0 &&
        parsed <= MAX_QUANTITY &&
        Math.abs(parsed * 1000 - Math.round(parsed * 1000)) < 1e-6
      )
        stock = parsed;
      else if (stockRaw)
        warns.push(
          `الكمية «${short(stockRaw)}» مش رقم مخزون سليم فاتجاهلت (الكمية مفتوحة فمش هتحجب البيع) — راجعها لو قصدك رقم معين.`,
        );
    } else {
      const parsed = parseArNumber(stockRaw);
      // Food-extra F-14: fractional stock for kilo/liter (0.5).
      if (
        parsed === null ||
        Math.abs(parsed * 1000 - Math.round(parsed * 1000)) >= 1e-6
      )
        errs.push(
          `الكمية «${short(stockRaw)}» لازم تكون رقمًا (كسور الكيلو/اللتر مسموحة، مثال 0.5).`,
        );
      else if (parsed < 0) errs.push('الكمية بالمخزون مينفعش تكون بالسالب.');
      else if (parsed > MAX_QUANTITY)
        errs.push('الكمية كبيرة أوي — راجع الرقم.');
      else stock = parsed;
    }

    let unit = 'piece';
    const unitRaw = cell(cells, 'unit');
    if (unitRaw) {
      const mapped = UNIT_ALIASES[normalizeAr(unitRaw)];
      if (!mapped)
        errs.push(
          `وحدة البيع «${short(unitRaw)}» مش معروفة — اكتب: قطعة أو كيلو أو لتر أو عبوة.`,
        );
      else unit = mapped;
    }
    // Food-extra F-14 cross-check: fractional stock only for
    // kilo/liter — a piece/pack product cannot hold 2.5 units.
    if (
      quantityType === 'limited' &&
      !Number.isInteger(stock) &&
      unit !== 'kilo' &&
      unit !== 'liter'
    )
      errs.push(
        'الكمية الكسرية للكيلو واللتر بس — للقطعة والعبوة اكتب عددًا صحيحًا.',
      );

    const imageUrl = cell(cells, 'imageUrl');
    // R3-D302: نفس مدقق عقد المنتج (https فقط) — لا regex منفصل
    // يسمح بـ http في مسار ويرفضه في آخر.
    if (imageUrl.length > 2000) errs.push('رابط الصورة طويل أوي.');
    else if (imageUrl && !isSafeProductImageUrl(imageUrl)) {
      errs.push(
        'رابط الصورة لازم يكون رابط إنترنت كامل يبدأ بـ https:// — أو سيبه فاضي وهنحط صورة افتراضية مناسبة.',
      );
    }

    const sizesRaw = cell(cells, 'sizes');
    const sizes = sizesRaw
      ? [
          ...new Set(
            sizesRaw
              .split(/[,،]/)
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ]
      : null;
    if (sizes && sizes.join('،').length > 255)
      errs.push('المقاسات طويلة أوي — قلّلها.');
    // ADV3: same server-side size charset as the API write path —
    // Excel must not be the markup-bearing back door.
    if (sizes && sizes.length > PRODUCT_SIZES_MAX_COUNT)
      errs.push('المقاسات كتيرة أوي — قلّلها.');
    if (sizes && sizes.some((x) => !isValidProductSize(x)))
      errs.push(PRODUCT_SIZE_INVALID_MESSAGE_AR);

    let kind: 'product' | 'service' = 'product';
    const kindRaw = cell(cells, 'kind');
    if (kindRaw) {
      const k = normalizeAr(kindRaw);
      if (k === normalizeAr('منتج') || k === 'product') kind = 'product';
      else if (k === normalizeAr('خدمة') || k === 'service') kind = 'service';
      else
        errs.push(
          `النوع «${short(kindRaw)}» مش معروف — اكتب «منتج» أو «خدمة».`,
        );
    }

    let isAvailable = true;
    const availRaw = cell(cells, 'isAvailable');
    if (availRaw) {
      const a = normalizeAr(availRaw);
      if (
        ['نعم', 'ايوه', 'اه', 'yes', 'true', '1'].map(normalizeAr).includes(a)
      )
        isAvailable = true;
      else if (['لا', 'لأ', 'no', 'false', '0'].map(normalizeAr).includes(a))
        isAvailable = false;
      else
        errs.push(
          `«متاح للبيع؟» قيمتها «${short(availRaw)}» مش مفهومة — اكتب نعم أو لا.`,
        );
    }

    const catRaw = cell(cells, 'category');
    if (catRaw) {
      const wanted = [ctx.categoryName, ctx.categorySlug]
        .filter(Boolean)
        .map((v) => normalizeAr(v));
      if (!wanted.length) {
        warns.push(
          `عمود القسم فيه «${short(catRaw)}» وماقدرناش نتحقق منه مقابل قسم نشاطك — المنتج هيتضاف في قسم نشاطك الحالي.`,
        );
      } else if (!wanted.includes(normalizeAr(catRaw))) {
        errs.push(
          `القسم «${short(catRaw)}» مش قسم نشاطك («${ctx.categoryName ?? ''}») — منتجاتك كلها في قسم نشاطك، سيب عمود القسم فاضي.`,
        );
      }
    }

    // Coverage EX-P2-4: formula-shaped text is refused at the door
    // (not just neutralised on export) so no downstream consumer
    // can ever re-open spreadsheet injection from stored data.
    const formulaLike = (v: string) =>
      /^[\t\r\n \ufeff\u00a0]*[=+\-@|%]/.test(v) &&
      /[=+\-@|%]\s*[A-Za-z\u0600-\u06ff(]/.test(v);
    for (const [label, v] of [
      ['اسم المنتج', nameAr],
      ['الوصف', description],
      ['اسم المنتج بالإنجليزية', nameEnRaw],
      ['الوصف بالإنجليزية', descriptionEnRaw],
    ] as const) {
      if (v && formulaLike(v))
        errs.push(
          `${label} بيبدأ بشكل صيغة Excel — اكتبه كنص عادي من غير علامة = أو + أو @ في الأول.`,
        );
    }
    // التكرار داخل نفس الملف بس (دفعات متكررة بنفس الاسم مسموحة).
    // Coverage EX-P2-1: a broken row must not reserve its name —
    // only a row that is itself valid blocks a later same-name row.
    if (nameAr && seenInFile.has(normalizeAr(nameAr))) {
      errs.push(
        'الاسم ده مكرر في الملف نفسه — الصف ده ما اتضافش. احذف التكرار من الملف، أو ارفعه في دفعة لوحده لو قصدك منتج تاني بنفس الاسم.',
      );
    }
    if (nameAr && !errs.length) seenInFile.add(normalizeAr(nameAr));

    if (errs.length) errors.push({ row, name: short(nameAr), errors: errs });
    else {
      valid.push({
        row,
        data: (() => {
          // عربي/إنجليزي أيًا كانت لغة الملف: الأصل محفوظ والترجمة مولدة.
          const nm = bilingualPair(nameAr, nameEnRaw);
          const ds = bilingualPair(description, descriptionEnRaw);
          return {
            nameAr: nm.ar,
            nameEn: nm.en,
            price: round2(price),
            oldPrice,
            description: ds.ar,
            descriptionEn: ds.en,
            quantityType: kind === 'service' ? 'open' : quantityType,
            stock,
            unit,
            imageUrl,
            sizes: sizes?.length ? sizes : null,
            kind,
            isAvailable,
          };
        })(),
      });
      if (warns.length) warnings.push({ row, name: nameAr, warnings: warns });
    }
  }
  const mappedCols = new Set(colOf.values());
  return {
    totalRows: dataRows.length,
    valid,
    errors,
    warnings,
    mapping: Object.fromEntries(
      [...colOf.entries()].map(([f, c]) => [
        f,
        { column: c, header: String(grid[headerIdx][c] ?? '').trim() },
      ]),
    ),
    detectedHeaders: grid[headerIdx].map((h) => String(h ?? '').trim()),
    unmappedHeaders: grid[headerIdx]
      .map((h, c) => ({ column: c, header: String(h ?? '').trim() }))
      .filter(({ column, header }) => header && !mappedCols.has(column)),
  };
}
