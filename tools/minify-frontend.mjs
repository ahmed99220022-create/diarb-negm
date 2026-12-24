#!/usr/bin/env node
// تصغير الواجهة عند النشر (perf-frontend-minify) — يُستدعى من stamp-version.sh
// بعد ختم DN_BUILD، على نسخة مؤقتة، فملف المصدر frontend/index.html لا يتغيّر أبدًا.
//
// الاستعمال: node tools/minify-frontend.mjs <input.html> <output.html>
//
// قواعد الأمان (الواجهة تعتمد على أسماء عامة في onclick داخل HTML وفي
// سلاسل نصية مولّدة، وعلى متغيرات مشتركة بين بلوكات <script> منفصلة):
// - JS بـ terser مع mangle/compress على المستوى المحلي فقط
//   (toplevel:false): أسماء الدوال والمتغيرات العامة لا تتغيّر أبدًا،
//   فمعالجات onclick والمراجع بين البلوكات تفضل شغالة. keep_fnames
//   يحافظ على أسماء الدوال المحلية أيضًا (fn.name / تتبّع الأخطاء).
// - لا حذف console ولا تغيير سلوك: compress الافتراضي الآمن فقط
//   (بدون أي خيارات unsafe).
// - CSS وHTML بتصغير محافظ مكتوب هنا: حذف التعليقات وطيّ المسافات
//   خارج السلاسل النصية فقط، من غير لمس محتوى أي سلسلة عربية أو غيرها.
// - تحققات قبل الكتابة: عدد البلوكات ثابت، ختم DN_BUILD موجود مرة واحدة،
//   حارس النسخة '__DN_BUILD__' باقي، صفر localhost جديد، وكل بلوك JS
//   مصغّر يتحلّل نحويًا (vm.Script). أي فشل = خروج بخطأ من غير كتابة،
//   فالنشر يقف بدل ما ينشر ملفًا مكسورًا.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const [inputPath, outputPath] = process.argv.slice(2);
if (
  inputPath &&
  outputPath &&
  (path.resolve(inputPath) === path.resolve(outputPath) ||
    !outputPath.endsWith('.html') ||
    !fs.existsSync(path.dirname(path.resolve(outputPath))))
) {
  console.error(
    'minify: output must be a .html path in an existing directory, different from input',
  );
  process.exit(2);
}
if (!inputPath || !outputPath) {
  console.error(
    'usage: node tools/minify-frontend.mjs <input.html> <output.html>',
  );
  process.exit(2);
}

// terser اعتماد تطويري في backend/package.json؛ نبحث عنه بجوار هذا
// السكربت أولًا ثم في مجلد التشغيل، حتى يعمل الختم من أي worktree.
function loadTerser() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const req = createRequire(import.meta.url);
  // Coverage-infra P2-15: resolve terser only beside this script —
  // never from the caller's cwd (code execution from whatever
  // directory the operator happened to run in).
  const searchPaths = [path.join(here, '..', 'backend'), here];
  try {
    return req(req.resolve('terser', { paths: searchPaths }));
  } catch {
    console.error(
      'minify: terser not found — run `cd backend && npm ci` in the main worktree first ' +
        '(or publish unminified once with DN_MINIFY=0).',
    );
    process.exit(1);
  }
}

// تصغير CSS محافظ: السلاسل النصية (بين علامتي اقتباس) تمرّ حرفيًا،
// وما عداها تُحذف تعليقاته وتُطوى مسافاته وتُحذف المسافة حول علامات
// ترقيم آمنة فقط. لا نحذف المسافة قبل ':' (محدّد مثل `a :hover` معناه
// مختلف عن `a:hover`) ولا حول '+'/'-' (calc تشترطها) ولا قبل '('
// (استعلامات الوسائط مثل `and (`).
function minifyCss(css) {
  const segments = []; // {str:true/false, text}
  let buf = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      if (buf) segments.push({ str: false, text: buf });
      buf = '';
      let j = i + 1;
      while (j < css.length && css[j] !== ch) {
        if (css[j] === '\\') j++;
        j++;
      }
      segments.push({
        str: true,
        text: css.slice(i, Math.min(j + 1, css.length)),
      });
      i = j + 1;
    } else if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      // مسافة مكان التعليق حتى لا يلتصق محدّدان كانا مفصولين به.
      buf += ' ';
      i = end === -1 ? css.length : end + 2;
    } else {
      buf += ch;
      i++;
    }
  }
  if (buf) segments.push({ str: false, text: buf });
  return segments
    .map((s) =>
      s.str
        ? s.text
        : s.text
            .replace(/\s+/g, ' ')
            .replace(/ ?([{};,>~]) ?/g, '$1')
            .replace(/: /g, ':')
            .replace(/\( /g, '(')
            .replace(/ \)/g, ')')
            .replace(/ !/g, '!')
            .replace(/! /g, '!')
            .replace(/;}/g, '}'),
    )
    .join('')
    .trim();
}

// تصغير HTML محافظ: حذف التعليقات وطيّ المسافات خارج الوسوم وداخلها،
// مع إبقاء قيم الخصائص (بين علامتي اقتباس) حرفيًا — فيها onclick
// ونصوص عربية لا يجوز لمسها. مسافة واحدة تبقى بين الوسوم والنصوص
// حتى لا يتغيّر تباعد العناصر inline.
function minifyHtml(html) {
  let out = '';
  let i = 0;
  let inTag = false;
  let quote = null;
  let pendingSpace = false;
  const flushSpace = (nextCh) => {
    if (!pendingSpace) return;
    pendingSpace = false;
    if (!out) return; // لا مسافة في أول الملف
    if (nextCh === '>') return; // لا مسافة قبل إغلاق الوسم
    if (nextCh === '/' && html[i + 1] === '>') return; // ولا قبل />
    out += ' ';
  };
  while (i < html.length) {
    const ch = html[i];
    if (!inTag && html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end === -1 ? html.length : end + 3;
      pendingSpace = true; // التعليق كان فاصلًا محتملًا بين عنصرين
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      i++;
      continue;
    }
    flushSpace(ch);
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (inTag && (ch === '"' || ch === "'")) quote = ch;
    out += ch;
    i++;
  }
  return out.trim();
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

async function main() {
  const Terser = loadTerser();
  const html = fs.readFileSync(inputPath, 'utf8');
  const bytesIn = Buffer.byteLength(html);

  // استخراج بلوكات script/style (وpre/textarea حرفيًا) بعلامات مؤقتة
  // حتى لا يلمسها تصغير HTML؛ أي بلوك بخصائص غير متوقعة (src أو type
  // غير JS/CSS) يمرّ كما هو من غير تصغير بدل تخمين معناه.
  const token = '\u0000DNMIN';
  if (html.includes(token))
    throw new Error('minify: placeholder token already in input');
  const blocks = [];
  const blockRe = /<(script|style|pre|textarea)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  let skeleton = '';
  let last = 0;
  let m;
  while ((m = blockRe.exec(html)) !== null) {
    skeleton += html.slice(last, m.index) + token + blocks.length + '\u0000';
    blocks.push({
      tag: m[1].toLowerCase(),
      attrs: m[2] || '',
      code: m[3],
      raw: m[0],
    });
    last = m.index + m[0].length;
  }
  skeleton += html.slice(last);

  // لو بقي وسم إغلاق script/style في الهيكل فمعناه بلوك لم يُلتقط
  // (مثلًا سلسلة فيها </script>) — نقف بدل نشر ملف مشوّه.
  if (/<\/?(script|style)\b/i.test(skeleton)) {
    throw new Error(
      'minify: unmatched <script>/<style> tag outside extracted blocks',
    );
  }

  let jsBlocks = 0;
  let cssBlocks = 0;
  let skipped = 0;
  for (const b of blocks) {
    const typeMatch = /\btype\s*=\s*["']([^"']*)["']/i.exec(b.attrs);
    const type = typeMatch ? typeMatch[1].toLowerCase() : '';
    if (
      b.tag === 'script' &&
      !/\bsrc\s*=/i.test(b.attrs) &&
      (type === '' ||
        type === 'text/javascript' ||
        type === 'application/javascript')
    ) {
      const result = await Terser.minify(b.code, {
        compress: { toplevel: false },
        mangle: { toplevel: false, keep_fnames: true },
        format: { comments: false },
      });
      if (result.error) throw result.error;
      // تحليل نحوي للخرج قبل قبوله، ورفض أي خرج فيه إغلاق وسم مبكر.
      new vm.Script(result.code);
      if (/<\/script/i.test(result.code))
        throw new Error('minify: JS output contains </script>');
      b.out = '<script' + b.attrs + '>' + result.code + '</script>';
      jsBlocks++;
    } else if (b.tag === 'style' && (type === '' || type === 'text/css')) {
      const css = minifyCss(b.code);
      if (/<\/style/i.test(css))
        throw new Error('minify: CSS output contains </style>');
      b.out = '<style' + b.attrs + '>' + css + '</style>';
      cssBlocks++;
    } else {
      b.out = b.raw;
      skipped++;
    }
  }

  let out = minifyHtml(skeleton);
  blocks.forEach((b, idx) => {
    out = out.split(token + idx + '\u0000').join(b.out);
  });
  out += '\n';
  const bytesOut = Buffer.byteLength(out);

  // تحققات الختم والحارس: الإدخال مختوم أصلًا من stamp-version.sh،
  // فالختم DN_BUILD='<sha>' موجود مرة واحدة ويجب أن يبقى مرة واحدة،
  // وplaceholder الحارس '__DN_BUILD__' يبقى في سلسلة المقارنة وحدها
  // (نسخة التعليق تختفي مع التعليقات — هذا متوقّع وآمن).
  const assignIn = (html.match(/DN_BUILD\s*=\s*['"][^'"]*['"]/g) || []).length;
  const assignOut = (out.match(/DN_BUILD\s*=\s*['"][^'"]*['"]/g) || []).length;
  if (assignIn !== assignOut) {
    throw new Error(
      `minify: DN_BUILD assignment count changed ${assignIn} -> ${assignOut}`,
    );
  }
  if (count(html, '__DN_BUILD__') > 0 && count(out, '__DN_BUILD__') === 0) {
    throw new Error('minify: __DN_BUILD__ version guard placeholder was lost');
  }
  // adv6-sec P2-1: comment stripping legitimately DROPS localhost
  // mentions (the dev-guard comment); what must never happen is a
  // NEW localhost ref or a loopback CSP entry in the output.
  if (count(out, 'localhost') > count(html, 'localhost')) {
    throw new Error('minify: new localhost reference appeared');
  }
  if (/http:\/\/(127\.0\.0\.1|localhost):\*/.test(out)) {
    throw new Error('minify: loopback connect-src entry in output');
  }
  // عيّنة نص عربي: إن وُجدت في الإدخال يجب أن تبقى حرفيًا في الخرج.
  for (const sample of ['المنصة الخدمية', 'ديرب نجم']) {
    if (html.includes(sample) && !out.includes(sample)) {
      throw new Error(`minify: Arabic sample lost: ${sample}`);
    }
  }
  if (bytesOut >= bytesIn) {
    throw new Error(`minify: output not smaller (${bytesIn} -> ${bytesOut})`);
  }

  fs.writeFileSync(outputPath, out);
  console.log(
    `minify: ${bytesIn} -> ${bytesOut} bytes ` +
      `(${((1 - bytesOut / bytesIn) * 100).toFixed(1)}% smaller), ` +
      `JS blocks ${jsBlocks}, CSS blocks ${cssBlocks}, skipped ${skipped}`,
  );
}

main().catch((err) => {
  console.error('minify failed:', err && err.message ? err.message : err);
  process.exit(1);
});
