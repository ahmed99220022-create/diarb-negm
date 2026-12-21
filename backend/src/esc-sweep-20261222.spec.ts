// esc/escU unified sweep (2026-12-22) — frontend/index.html only.
// Rule: user content in an HTML text node goes through escU (escaped +
// <bdi data-no-i18n data-user-content>, so the EN dictionary can never
// mangle a name/text the user wrote); system text, enums, dates, ids
// and attribute/option/textarea/SVG-text values stay on esc (a <bdi>
// tag is invalid there and would corrupt the value). Mixed strings
// (translatable honorific/title + user name) are split: title via esc
// outside the bdi, name via escU inside it.
// Behaviour is extracted from the real frontend/index.html; no DB/HTTP.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}
function fnBody(name: string): string {
  return extract(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
}

const PAYLOAD = '<img src=x onerror=alert(1)>منتجات طازة';
const ESCAPED = '&lt;img src=x onerror=alert(1)&gt;منتجات طازة';

type Env = {
  esc: (s: unknown) => string;
  escU: (s: unknown) => string;
  w4TitledCustomerNameHtml: (x: unknown) => string;
  w4BizOwnerLabelText: (biz: unknown) => string;
};

function makeEnv(): Env {
  const code = [
    extract(/^function esc\(.*$/m),
    extract(/^function escU\(.*$/m),
    // stubs for the owner-label dependencies (title/name sources)
    `function w4BizOwnerName(biz){ return biz && biz.__ownerName ? biz.__ownerName : ''; }`,
    `function w4VendorTitleFor(biz){ return biz && biz.__title ? biz.__title : null; }`,
    `function w4VendorSlugOf(biz){ return biz && biz.__slug ? biz.__slug : null; }`,
    `function w4GenderOfUser(){ return null; }`,
    fnBody('w4CustomerNameOf'),
    fnBody('w4CustomerGenderOf'),
    fnBody('w4TitledCustomerNameHtml'),
    fnBody('w4BizOwnerLabelText'),
    'return { esc, escU, w4TitledCustomerNameHtml, w4BizOwnerLabelText };',
  ].join('\n');
  return vm.runInNewContext(`(function(){ ${code} })()`, {}) as Env;
}

describe('esc-sweep — esc vs escU primitives', () => {
  const env = makeEnv();
  it('esc escapes a real payload and strips bidi controls', () => {
    expect(env.esc(PAYLOAD)).toBe(ESCAPED);
    expect(env.esc('a\u202Eb')).toBe('ab');
    expect(env.esc(null)).toBe('');
  });
  it('escU escapes AND wraps in bdi data-no-i18n', () => {
    expect(env.escU(PAYLOAD)).toBe(
      `<bdi data-no-i18n data-user-content>${ESCAPED}</bdi>`,
    );
  });
});

describe('esc-sweep — titled customer name split (honorific esc, name escU)', () => {
  const env = makeEnv();
  it('male: السيد stays outside the bdi, payload name escaped inside it', () => {
    const out = env.w4TitledCustomerNameHtml({
      customerName: PAYLOAD,
      gender: 'male',
    });
    expect(out).toBe(
      `السيد <bdi data-no-i18n data-user-content>${ESCAPED}</bdi>`,
    );
    expect(out).not.toContain('<img');
    expect(out.indexOf('السيد')).toBeLessThan(out.indexOf('<bdi'));
  });
  it('female: السيدة outside the bdi', () => {
    const out = env.w4TitledCustomerNameHtml({
      customerName: PAYLOAD,
      gender: 'female',
    });
    expect(out.startsWith('السيدة <bdi data-no-i18n')).toBe(true);
    expect(out).not.toContain('<img');
  });
  it('unknown gender: bare name is pure user content', () => {
    const out = env.w4TitledCustomerNameHtml({ customerName: PAYLOAD });
    expect(out).toBe(
      `<bdi data-no-i18n data-user-content>${ESCAPED}</bdi>`,
    );
  });
  it('server customerTitle pre-joined is split the same way', () => {
    const out = env.w4TitledCustomerNameHtml({
      customerTitle: `السيدة ${PAYLOAD}`,
    });
    expect(out).toBe(
      `السيدة <bdi data-no-i18n data-user-content>${ESCAPED}</bdi>`,
    );
    const out2 = env.w4TitledCustomerNameHtml({
      customerTitle: `العميل ${PAYLOAD}`,
    });
    expect(out2.startsWith('العميل <bdi data-no-i18n')).toBe(true);
    expect(out2).not.toContain('<img');
  });
  it('bare generic «عميل» is system text — no bdi, stays translatable', () => {
    expect(env.w4TitledCustomerNameHtml({ customerTitle: 'عميل' })).toBe(
      'عميل',
    );
  });
  it('unrecognised customerTitle shape is escU whole, never raw', () => {
    const out = env.w4TitledCustomerNameHtml({ customerTitle: PAYLOAD });
    expect(out).toBe(
      `<bdi data-no-i18n data-user-content>${ESCAPED}</bdi>`,
    );
  });
  it('no name -> empty string so the caller system fallback applies', () => {
    expect(env.w4TitledCustomerNameHtml(null)).toBe('');
    expect(env.w4TitledCustomerNameHtml({})).toBe('');
    expect(env.w4TitledCustomerNameHtml({ customerName: '' })).toBe('');
  });
  it('no HTML call site wraps the plain titled name in esc/escU any more', () => {
    expect(html).not.toMatch(/\bescU?\(w4TitledCustomerName\(/);
    const sites = html.match(/w4TitledCustomerNameHtml\(/g) || [];
    // 1 definition + 23 render sites
    expect(sites.length).toBeGreaterThanOrEqual(24);
  });
});

describe('esc-sweep — vendor owner label split', () => {
  const env = makeEnv();
  it('title outside bdi, owner payload name escaped inside bdi', () => {
    const out = env.w4BizOwnerLabelText({
      __ownerName: PAYLOAD,
      __title: 'التاجر',
    });
    expect(out).toBe(
      `التاجر: <b><bdi data-no-i18n data-user-content>${ESCAPED}</bdi></b>`,
    );
    expect(out).not.toContain('<img');
  });
  it('neutral fallback title stays translatable, name still escU', () => {
    const out = env.w4BizOwnerLabelText({ __ownerName: PAYLOAD });
    expect(out.startsWith('صاحب النشاط: <b>')).toBe(true);
    expect(out).toContain(`<bdi data-no-i18n data-user-content>${ESCAPED}</bdi>`);
  });
});

describe('esc-sweep — wrong-context escU removed (textarea/option/SVG text)', () => {
  it('no escU feeds a textarea value, an option, or SVG <text>', () => {
    const lines = html.split('\n');
    const bad: string[] = [];
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/\bescU\(/g)) {
        const before = line.slice(0, m.index);
        const after = line.slice(m.index);
        if (
          before.lastIndexOf('<textarea') > before.lastIndexOf('</textarea') &&
          after.includes('</textarea>')
        )
          bad.push(`textarea:${i + 1}`);
        if (
          before.lastIndexOf('<option') > before.lastIndexOf('</option') &&
          after.includes('</option>')
        )
          bad.push(`option:${i + 1}`);
        if (
          before.lastIndexOf('<text') > before.lastIndexOf('</text') &&
          after.includes('</text>')
        )
          bad.push(`svg-text:${i + 1}`);
      }
    });
    expect(bad).toEqual([]);
  });
  it('textarea/option values still escaped via esc', () => {
    expect(html).toContain("esc(ep?ep.desc:");
    expect(html).toContain("esc(rb?rb.name:'')");
    expect(html).toContain('esc(zj.name)');
  });
});

describe('esc-sweep — converted user-content text nodes (pins)', () => {
  it.each([
    'escU(r.comment', // review comment
    'escU(o.items', // order items string (product names)
    'escU(t.from', // delivery task address
    'escU(zoneName(', // owner delivery-zone name
    'escU(adPublicOwnerName(', // classified owner name
    'escU(w4EmpNameOf(', // employee name
    'escU(courierName(', // courier name
    'escU(cityName()', // owner-set city name
    'escU(r.rejectReason', // free-text rejection reason
    'escU(j.employer', // job employer
    'escU(a.label', // saved-address label
    'escU(i.categoryName', // expense category (user-created)
  ])('%s present', (pin) => {
    expect(html).toContain(pin);
  });
});

describe('esc-sweep — system text stays on esc (pins)', () => {
  it.each([
    'esc(methodLabel(', // payment-method system label
    'esc(orderStatusLabel(', // order-status system label
    'esc(statusLabelAr(', // status system label
    'esc(cancelReasonLabel(', // cancel-reason system label
    'esc(w3FmtCairo(', // formatted date
    'esc(bk.no', // booking number identifier
  ])('%s present', (pin) => {
    expect(html).toContain(pin);
  });
  it('attribute values stay on esc (bdi would break the attribute)', () => {
    expect(html).toMatch(/value="'\+esc\(/);
    expect(html).not.toMatch(/value="'\+escU\(/);
    expect(html).not.toMatch(/aria-label="[^"]*'\+escU\(/);
    expect(html).not.toMatch(/placeholder="[^"]*'\+escU\(/);
  });
});
