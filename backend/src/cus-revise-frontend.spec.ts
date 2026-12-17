import * as fs from 'fs';
import * as path from 'path';
const html = fs.readFileSync(
  path.join(__dirname, '../../frontend/index.html'),
  'utf8',
);
describe('CUS revise screens', () => {
  it('uses calm unified indigo palette, no saturated category colors', () => {
    expect(html).toContain('--green-950:#172554');
    expect(html).toContain('--green-700:#4f46e5');
    for (const bad of [
      "color:'#c2187a'",
      "color:'#2f9e44'",
      "color:'#dc2626'",
      "color:'#db2777'",
    ])
      expect(html).not.toContain(bad);
    expect(html).toContain('--dn-accent');
    expect(html).not.toContain('filter:saturate(.72)');
  });
  it('guest gate, guest help and guest settings are distinct screens', () => {
    expect(html).toContain('function dnGuestGateHTML()');
    expect(html).toContain('function dnGuestSettingsHTML()');
    expect(html).toContain(
      "if(mineTab==='settings') return dnGuestSettingsHTML()",
    );
    expect(html).toContain('محتاج تفتح تذكرة دعم؟');
    expect(html).toContain("'سجّل دخولك عشان تكمل':'Sign in to continue'");
  });
  it('map note is short and offers are anchored and capped', () => {
    expect(html).toContain('زر «الموقع في جوجل مابس» يفتح موقع النشاط على طول');
    expect(html).toContain('id="dn-offers"');
    expect(html).toContain('offers.slice(0,8)');
  });
});
