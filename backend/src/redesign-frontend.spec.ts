import * as fs from 'fs';
import * as path from 'path';
const html = fs.readFileSync(
  path.join(__dirname, '../../frontend/index.html'),
  'utf8',
);
describe('redesign 2026-12-16', () => {
  it('uses navy/violet + coral identity, not the old green palette', () => {
    expect(html).toContain('--green-950:#172554');
    expect(html).toContain('--green-700:#4f46e5');
    expect(html).toContain('--gold:#f27c69');
    expect(html).not.toContain('--green-900:#0b3d2a');
    expect(html).toContain('REDESIGN-20261216');
  });
  it('expressive category and default product imagery', () => {
    expect(html).toContain(
      '.cat-band{display:flex;align-items:center;justify-content:center;height:92px;',
    );
    expect(html).toContain('.cat-ic svg{width:42px;height:42px}');
    expect(html).toContain('linearGradient id="g"');
    expect(html).toContain('name.slice(0,1)');
  });
});
describe('dashboard accents + employee wording revise', () => {
  it('dashboards use varied violet/coral/pink/blue/amber accents, no pale-green headings', () => {
    expect(html).toContain('.panel-head::before');
    expect(html).toContain(
      '.stat-grid>.stat-card:nth-child(5n+3){border-top-color:#0f766e}',
    );
    expect(html).toContain(
      '.tab-btn.active{background:linear-gradient(135deg,var(--green-700),#0f766e)',
    );
    expect(html).not.toContain('#cfe6d6');
    expect(html).not.toContain('أخضر ديرب نجم');
  });
  it('employee wording is team member and EN permission note has no Arabic residue', () => {
    expect(html).toContain("'Team member'");
    expect(html).toContain('عضو فريق في نشاط');
    expect(html).toContain('This section is outside your permissions');
    expect(html).not.toContain('Business employee');
  });
});
