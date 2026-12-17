// كاتب .xlsx حرفي عام (batch gaps 2026-12-15) — نفس تقنية قالب
// المنتجات (ZIP store + XML، صفر مكتبات) لكن لأي صفوف تقارير:
// خلايا رقمية حقيقية (typeof number) حتى تجمع Excel الإجماليات،
// ونصوص inlineStr. أي نص يبدأ بـ = + - @ (أو مسافة/تاب قبلها)
// يُسبق بفاصلة عليا — نفس حماية CSV formula injection في
// budget-export csvCell، فلا يتحول اسم نشاط/عميل إلى معادلة.
// الصفوف نفسها التي تُبنى للـ CSV تُمرَّر هنا، فإجماليات الملف =
// إجماليات الشاشة بالبناء لا بإعادة حساب.
import { zipStore, xmlEscape } from './catalog/product-excel';

export type XlsxCell = string | number | null | undefined;

export interface XlsxSheet {
  name: string;
  rows: XlsxCell[][];
  /** عرض الأعمدة (اختياري) — الافتراضي 22. */
  widths?: number[];
  /** الصف الأول عنوان (تنسيق + تجميد + فلتر) — للجداول المسطحة. */
  headerRow?: boolean;
}

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function colName(ci: number): string {
  let n = ci + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** نص آمن من حقن المعادلات — مرآة csvCell في budget-export. */
export function xlsxSafeText(value: string): string {
  if (
    !/^[+-]?\d+(\.\d+)?$/.test(value) &&
    /^[\t\r\n \uFEFF\u00A0\u200B-\u200D\u2060]*[=+\-@|%\uFF1D\uFF0B\uFF0D\uFF20]/.test(
      value,
    )
  )
    return `'${value}`;
  return value;
}

/** Strip XML-1.0-invalid control chars (keep tab/LF/CR): a vendor
 *  name carrying one made Excel refuse the whole file. */
export function xlsxCleanText(value: string): string {
  // Same removed set as the old control-char regex (XML 1.0
  // invalid: U+0000-0008, U+000B, U+000C, U+000E-001F, U+FFFE,
  // U+FFFF; tab/LF/CR kept), spelled as code points.
  return [...String(value)]
    .filter((c) => {
      const n = c.codePointAt(0) ?? 0;
      return !(
        n <= 0x08 ||
        n === 0x0b ||
        n === 0x0c ||
        (n >= 0x0e && n <= 0x1f) ||
        n === 0xfffe ||
        n === 0xffff
      );
    })
    .join('');
}

function sheetXml(sheet: XlsxSheet): string {
  const maxCols = Math.max(1, ...sheet.rows.map((r) => r.length));
  const widths = sheet.widths ?? [];
  const cols = Array.from(
    { length: maxCols },
    (_, i) =>
      `<col min="${i + 1}" max="${i + 1}" width="${widths[i] ?? 22}" customWidth="1"/>`,
  ).join('');
  const body = sheet.rows
    .map((r, ri) => {
      const cells = r
        .map((v, ci) => {
          if (v === null || v === undefined || v === '') return '';
          const ref = `${colName(ci)}${ri + 1}`;
          const style = sheet.headerRow && ri === 0 ? ' s="1"' : '';
          if (typeof v === 'number') {
            if (!Number.isFinite(v)) return '';
            return `<c r="${ref}"${style}><v>${v}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEscape(xlsxSafeText(xlsxCleanText(String(v))))}</t></is></c>`;
        })
        .join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join('');
  const filter =
    sheet.headerRow && sheet.rows.length
      ? `<autoFilter ref="A1:${colName(Math.max(0, sheet.rows[0].length - 1))}1"/>`
      : '';
  const pane = sheet.headerRow
    ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" rightToLeft="1">${pane}</sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData>${filter}</worksheet>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF11603F"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/** اسم ورقة صالح في Excel: ≤31 حرفًا وبلا []:*?/\ */
export function xlsxSheetName(name: string): string {
  const clean = xlsxCleanText(String(name || 'ورقة'))
    .replace(/[[\]:*?/\\]/g, ' ')
    .trim()
    .slice(0, 31)
    .trim();
  return clean || 'ورقة';
}

export function buildXlsx(sheets: XlsxSheet[]): Buffer {
  const list = sheets.length ? sheets : [{ name: 'ورقة', rows: [] }];
  const overrides = list
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('');
  // Excel rejects duplicate sheet names — de-duplicate AFTER
  // cleaning/truncation ('تقرير/المال' and 'تقرير:المال' collide).
  const usedNames = new Set<string>();
  const uniqueNames = list.map((s) => {
    const base = xlsxSheetName(s.name);
    let name = base;
    for (let n = 2; usedNames.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      name = base.slice(0, 31 - suffix.length).trim() + suffix;
    }
    usedNames.add(name.toLowerCase());
    return name;
  });
  const sheetTags = list
    .map(
      (s, i) =>
        `<sheet name="${xmlEscape(uniqueNames[i])}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    )
    .join('');
  const rels =
    list
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${list.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  const files: Array<{ name: string; data: Buffer }> = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookView rightToLeft="1"/><sheets>${sheetTags}</sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`),
    },
    { name: 'xl/styles.xml', data: Buffer.from(STYLES_XML) },
    ...list.map((s, i) => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(sheetXml(s)),
    })),
  ];
  return zipStore(files);
}
