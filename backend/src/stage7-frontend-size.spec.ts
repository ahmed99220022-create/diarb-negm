// Stage7 frontend size budget (2026-12-22): after the single dedent
// pass on the stage7 merge head, frontend/index.html was still over
// the frontend-size-check.sh budget (raw 6,303,969 > 6,300,000 and
// gzip-9 1,701,014 > 1,700,000). The budget was NOT raised and no
// second dedent was run. Closure is genuine dedupe + asset
// compression only: the identical .toast-x declaration block shared
// by .toast and .dn-inline-banner is declared once, and the inline
// logo WebP (192x192, displayed at most 104px) is re-encoded at a
// lower quality with the same dimensions. No content or function
// is removed. This spec fails on the pre-fix tree (over budget,
// duplicate block) and passes after.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..');
const indexPath = path.join(root, 'frontend', 'index.html');
const html = fs.readFileSync(indexPath, 'utf-8');

describe('stage7 frontend size budget', () => {
  it('index.html is within the raw and gzip-9 budgets (not raised)', () => {
    const raw = fs.statSync(indexPath).size;
    // Canonical measurement is frontend-size-check.sh: `gzip -9 -c`.
    // Node zlib level 9 is a different encoder (~9KB larger here)
    // and must not be substituted for the budget tool.
    const gz = execFileSync('gzip', ['-9', '-c', indexPath], {
      maxBuffer: 4 * 1024 * 1024,
    }).length;
    expect(raw).toBeLessThanOrEqual(6300000);
    expect(gz).toBeLessThanOrEqual(1700000);
  });

  it('toast-x declarations are declared once for toast and banner', () => {
    expect(html).toContain(
      '.toast .toast-x,.dn-inline-banner .toast-x{margin-inline-start:auto;',
    );
    const blocks = html.match(/\.toast-x\{margin-inline-start:auto;/g) || [];
    expect(blocks).toHaveLength(1);
  });

  it('inline logo stays a 192x192 WebP data URI', () => {
    const m = html.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/);
    expect(m).not.toBeNull();
    const buf = Buffer.from((m as RegExpMatchArray)[1], 'base64');
    // RIFF/WEBP magic + VP8 frame header carries 14-bit dimensions.
    expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
    expect(buf.toString('ascii', 8, 12)).toBe('WEBP');
    expect(buf.toString('ascii', 12, 16)).toBe('VP8 ');
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    expect(width).toBe(192);
    expect(height).toBe(192);
    expect(html).toContain('function logoSVG()');
  });
});
