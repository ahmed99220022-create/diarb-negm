#!/usr/bin/env node
// تقليص حجم frontend/index.html تحت ميزانية frontend-size-check.sh
// (2026-12-22) من غير حذف أي وظيفة أو نص أو ترجمة: إزالة حتى 4
// مسافات بادئة من كل سطر داخل بلوكات <script> و<style> فقط.
// محتوى كل سطر بعد المسافات البادئة يبقى حرفيًا كما هو، وHTML خارج
// البلوكات لا يُلمس، فلا يتغير سلوك ولا نص معروض ولا مدخل DICT.
//
// لماذا أداة لا تعديل يدوي: التعديل يمسّ أغلب الأسطر، فدمجه نصيًا مع
// فروع تعدّل index.html سيتعارض في كل مكان. الطريقة الصحيحة عند
// الدمج: ادمج فروع الواجهة أولًا، ثم شغّل هذه الأداة مرة واحدة على
// رأس الدمج (idempotent تقريبًا: تشغيل ثانٍ يزيل 4 أخرى، فلا تُشغّل
// إلا مرة واحدة على ملف لم يُقلّص بعد، وتحقق من الحجم قبلها).
//
// الاستعمال: node tools/dedent-frontend.mjs <input.html> <output.html>
// تحققات قبل الكتابة (أي فشل = خروج بخطأ من غير كتابة):
// - كل بلوك JS يُحلَّل بـ acorn (من backend/node_modules كأداة
//   التصغير) قبل وبعد، وشجرة AST متطابقة بعد حذف المواضع،
//   ونصوص التعليقات متطابقة بالترتيب.
// - الأسطر التي تبدأ داخل template literal متعدد الأسطر لا تُقلّص
//   (مسافاتها محتوى نصي). حاليًا لا توجد قوالب كهذه في الملف.
// - لا استمرار سطر بـ backslash-newline داخل البلوكات (مسافات
//   السطر التالي جزء من السلسلة النصية حينها) — وجوده يوقف الأداة.
// - محتوى <style> بعد حذف المسافات البادئة من كل سطر متطابق قبل/بعد.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const DEDENT = 4;
const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error(
    'usage: node tools/dedent-frontend.mjs <input.html> <output.html>',
  );
  process.exit(2);
}

function loadAcorn() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const req = createRequire(import.meta.url);
  try {
    return req(
      req.resolve('acorn', { paths: [path.join(here, '..', 'backend')] }),
    );
  } catch {
    console.error(
      'dedent: acorn not found — run `cd backend && npm ci` first.',
    );
    process.exit(1);
  }
}
const acorn = loadAcorn();

const html = fs.readFileSync(inputPath, 'utf8');

// مواضع بلوكات script/style (المحتوى فقط، لا الوسوم).
const blocks = [];
for (const m of html.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g)) {
  const start = m.index + m[1].length + 2;
  blocks.push({ tag: m[1], start, end: start + m[2].length, code: m[2] });
}
if (!blocks.length) {
  console.error('dedent: no script/style blocks found');
  process.exit(1);
}
for (const b of blocks) {
  if (b.code.includes('\\\n')) {
    console.error('dedent: backslash-newline inside a block — refusing');
    process.exit(1);
  }
}

// أسطر تبدأ داخل template literal: لا تُقلّص.
const protectedLines = new Set();
const lineStarts = [0];
for (let i = 0; i < html.length; i++) {
  if (html[i] === '\n') lineStarts.push(i + 1);
}
const lineOf = (idx) => {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

function parseBlock(code) {
  const comments = [];
  const ast = acorn.parse(code, {
    ecmaVersion: 2022,
    // نص التعليق بلا مسافات بادئة لكل سطر: الـdedent يغيّر محاذاة
    // أسطر التعليق الداخلية، لا كلماته.
    onComment: (isBlock, text) =>
      comments.push(
        (isBlock ? '/*' : '//') +
          text
            .split('\n')
            .map((l) => l.replace(/^ +/, ''))
            .join('\n'),
      ),
  });
  return { ast, comments };
}
function stripPositions(node) {
  if (typeof node === 'bigint') return `bigint:${node}`;
  if (node instanceof RegExp) return `regexp:${node}`;
  if (Array.isArray(node)) return node.map(stripPositions);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range')
        continue;
      out[k] = stripPositions(v);
    }
    return out;
  }
  return node;
}

const before = blocks.map((b) => {
  if (b.tag !== 'script') return null;
  const { ast, comments } = parseBlock(b.code);
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'TemplateLiteral') {
      for (const q of node.quasis) {
        const s = b.start + q.start;
        const e = b.start + q.end;
        for (let li = lineOf(s) + 1; li <= lineOf(Math.max(s, e - 1)); li++) {
          protectedLines.add(li);
        }
      }
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object' && v.type) walk(v);
    }
  })(ast);
  return { ast: JSON.stringify(stripPositions(ast)), comments };
});

// التحويل: داخل البلوكات فقط، حتى DEDENT مسافات من أول السطر.
const inBlock = new Array(html.split('\n').length).fill(false);
for (const b of blocks) {
  // سطرا وسم الفتح والإغلاق مستثنيان: مسافاتهما البادئة HTML خارج
  // البلوك، لا كود داخله.
  for (let li = lineOf(b.start) + 1; li < lineOf(b.end); li++) {
    inBlock[li] = true;
  }
}
const outLines = html.split('\n').map((line, i) => {
  if (!inBlock[i] || protectedLines.has(i) || !line.trim()) return line;
  const lead = line.length - line.replace(/^ +/, '').length;
  let cut = Math.min(DEDENT, lead);
  // سطر إغلاق كان مندفعًا يبقى بمسافة واحدة على الأقل: عشرات
  // الـspecs تستخرج جسم دالة حتى أول "\n}" عند العمود صفر، فوصول
  // قوس داخلي للعمود صفر يقطع الاستخراج مبكرًا.
  if (lead > 0 && /^[}\])]/.test(line.trim()) && lead - cut < 1) {
    cut = lead - 1;
  }
  return line.slice(cut);
});
const out = outLines.join('\n');

// تحقق بعد التحويل قبل الكتابة.
const outBlocks = [...out.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g)].map(
  (m) => ({ tag: m[1], code: m[2] }),
);
if (outBlocks.length !== blocks.length) {
  console.error('dedent: block count changed — refusing to write');
  process.exit(1);
}
outBlocks.forEach((b, i) => {
  if (b.tag === 'script') {
    const { ast, comments } = parseBlock(b.code);
    if (JSON.stringify(stripPositions(ast)) !== before[i].ast) {
      console.error(`dedent: AST changed in script block ${i} — refusing`);
      process.exit(1);
    }
    if (JSON.stringify(comments) !== JSON.stringify(before[i].comments)) {
      console.error(`dedent: comments changed in script block ${i} — refusing`);
      process.exit(1);
    }
  } else {
    const norm = (s) =>
      s
        .split('\n')
        .map((l) => l.replace(/^ +/, ''))
        .join('\n');
    if (norm(b.code) !== norm(blocks[i].code)) {
      console.error('dedent: style content changed — refusing');
      process.exit(1);
    }
  }
});
// HTML خارج البلوكات حرفي.
const outside = (s) => s.replace(/<(script|style)>[\s\S]*?<\/\1>/g, '');
if (outside(out) !== outside(html)) {
  console.error('dedent: HTML outside blocks changed — refusing');
  process.exit(1);
}

fs.writeFileSync(outputPath, out);
console.log(
  `dedent: ${Buffer.byteLength(html)} -> ${Buffer.byteLength(out)} bytes ` +
    `(saved ${Buffer.byteLength(html) - Buffer.byteLength(out)}), ` +
    `${blocks.length} blocks, ${protectedLines.size} protected template lines`,
);
