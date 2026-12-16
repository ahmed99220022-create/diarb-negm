import * as fs from 'fs';
import * as path from 'path';
const html = fs.readFileSync(path.join(__dirname, '../../frontend/index.html'), 'utf8');
describe('redesign 2026-12-16', () => {
  it('uses navy/violet + coral identity, not the old green palette', () => {
    expect(html).toContain('--green-950:#171233');
    expect(html).toContain('--green-700:#4b3ca3');
    expect(html).toContain('--gold:#ff8a5c');
    expect(html).not.toContain('--green-900:#0b3d2a');
    expect(html).toContain('REDESIGN-20261216');
  });
  it('expressive category and default product imagery', () => {
    expect(html).toContain('.cat-band{display:flex;align-items:center;justify-content:center;height:118px;');
    expect(html).toContain('.cat-ic svg{width:42px;height:42px}');
    expect(html).toContain('linearGradient id="g"');
    expect(html).toContain('name.slice(0,1)');
  });
});
