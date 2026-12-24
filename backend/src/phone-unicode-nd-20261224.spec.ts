// Unicode-Nd phone detection (2026-12-24) — lost-fix delta over
// central 53c1266d. containsPhoneNumber folds EVERY Nd digit to
// ASCII, not only Arabic/Persian/fullwidth. Jest NOT RUN for this
// delta (central queue).
import { readFileSync } from 'fs';
import { join } from 'path';
import { containsPhoneNumber, normalizeChatDigits } from './order-chat';

describe('containsPhoneNumber folds all Nd scripts', () => {
  it('mathematical bold, Devanagari, Bengali, Thai, fullwidth, Arabic, Persian', () => {
    // 01001234567 in each script.
    expect(containsPhoneNumber('𝟎𝟏𝟎𝟎𝟏𝟐𝟑𝟒𝟓𝟔𝟕')).toBe(true); // math bold
    expect(containsPhoneNumber('०१००१२३४५६७')).toBe(true); // Devanagari
    expect(containsPhoneNumber('০১০০১২৩৪৫৬৭')).toBe(true); // Bengali
    expect(containsPhoneNumber('๐๑๐๐๑๒๓๔๕๖๗')).toBe(true); // Thai
    expect(containsPhoneNumber('０１００１２３４５６７')).toBe(true); // fullwidth
    expect(containsPhoneNumber('٠١٠٠١٢٣٤٥٦٧')).toBe(true); // Arabic-Indic
    expect(containsPhoneNumber('۰۱۰۰۱۲۳۴۵۶۷')).toBe(true); // Persian
    expect(containsPhoneNumber('𝟘𝟙𝟘𝟘𝟙𝟚𝟛𝟜𝟝𝟞𝟟')).toBe(true); // math double-struck
    expect(containsPhoneNumber('𝟶𝟷𝟶𝟶𝟷𝟸𝟹𝟺𝟻𝟼𝟽')).toBe(true); // math monospace
  });

  it('mixed scripts in one number still fold together', () => {
    expect(containsPhoneNumber('0𝟏0०1২3๔5６7')).toBe(true);
    expect(normalizeChatDigits('a𝟏b०c')).toBe('a1b0c');
  });

  it('one attached letter between groups stays passing (intentional anti-false-positive bound)', () => {
    expect(containsPhoneNumber('0100x1234567')).toBe(false);
    expect(containsPhoneNumber('كلمني 0100x1234567')).toBe(false);
    // Ordinary short numbers with letters stay passing too.
    expect(containsPhoneNumber('الطلب رقم 12345 وسعره 250 جنيه')).toBe(false);
  });
});

describe('_headers logo cache is narrowed to the fingerprinted file', () => {
  it('only /logo-54008947910a.webp is immutable, never /*.webp', () => {
    const headers = readFileSync(
      join(__dirname, '..', '..', 'frontend', '_headers'),
      'utf8',
    );
    expect(headers).toContain('/logo-54008947910a.webp');
    expect(headers).not.toMatch(/^\/\*\.webp$/m);
  });
});
