// AppConfig retention (2026-12-22): old-row cleanup across
// mail-rate / wa-* / product-import-* prefixes. Dynamic proof on
// isolated synthetic PG (seeded old+current rows, verbatim SQL
// extracted from source) lives in the evidence dir; this spec pins
// the source contract so the poison-row regression cannot return:
// a bare (value->>'expiresAt')::timestamptz cast let ONE
// missing/malformed date fail the whole catalog DELETE (error
// swallowed), permanently stopping preview/batch/idem/latest
// cleanup, and dateless rows leaked forever.
import * as fs from 'fs';
import * as path from 'path';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const catalog = read('catalog/catalog.module.ts');
const mailer = read('mail/mailer.service.ts');
const whatsapp = read('whatsapp/whatsapp.module.ts');

describe('app_config retention cleanup', () => {
  it('mail-rate rows older than 2 days are deleted', () => {
    expect(mailer).toContain("key LIKE 'mail-rate:%'");
    expect(mailer).toContain("interval '2 days'");
  });

  it('wa-claim/wa-rate/wa-metrics rows older than 35 days are deleted', () => {
    expect(whatsapp).toContain("key LIKE 'wa-claim:%'");
    expect(whatsapp).toContain("key LIKE 'wa-rate:%'");
    expect(whatsapp).toContain("key LIKE 'wa-metrics:%'");
    expect(whatsapp).toContain("interval '35 days'");
  });

  it('catalog cleanup covers preview/batch/idem/latest at 31 days', () => {
    for (const p of [
      'product-import-preview:%',
      'product-import-batch:%',
      'product-import-idem:%',
      'product-import-latest:%',
    ])
      expect(catalog).toContain(`key LIKE '${p}'`);
    expect(catalog).toContain("interval '31 days'");
  });

  it('stored-date casts are regex-guarded (no poison row)', () => {
    // Every ::timestamptz cast of a stored JSON date in the cleanup
    // must be preceded by the strict-ISO regex guard, with an
    // updatedAt-age fallback for missing/malformed dates.
    expect(catalog).toContain("value->>'expiresAt' ~ ${isoDate}");
    expect(catalog).toContain("value->>'createdAt' ~ ${isoDate}");
    expect(catalog).toContain(
      "COALESCE(value->>'expiresAt', '') !~ ${isoDate}",
    );
    expect(catalog).toContain(
      "COALESCE(value->>'createdAt', '') !~ ${isoDate}",
    );
    // Offset/year must stay cast-safe: +99:99 and year 0000 matched
    // the looser shape and could still poison the whole DELETE.
    expect(catalog).toContain('(19|20|21)');
    expect(catalog).toContain('14:?00');
    expect(catalog).not.toContain('[+-][0-9]{2}:?[0-9]{2}');
    // The unguarded pre-fix shape (cast as the sole condition).
    expect(catalog).not.toContain(
      "key LIKE 'product-import-preview:%'\n                   AND (value->>'expiresAt')::timestamptz",
    );
  });

  it('WhatsApp OFF/not-connected skips write no durable metric', () => {
    expect(whatsapp).toContain("reason !== 'disabled'");
    expect(whatsapp).toContain("reason !== 'not-connected'");
    expect(whatsapp).toContain("reason !== 'app-secret-missing'");
    expect(whatsapp).toContain("if (!s.enabled) return this.skip('disabled')");
    expect(whatsapp).toContain("if (!s?.enabled) return this.skip('disabled')");
  });

  it('mail/wa cleanup triggers are deterministic, not 1% coin flips', () => {
    // A Math.random()<0.01 trigger can skip cleanup for weeks at
    // low volume; first eligible call per process per 6h must run it.
    expect(mailer).toContain('lastMailRateCleanupAt');
    expect(whatsapp).toContain('lastWaCleanupAt');
    expect(mailer).not.toContain('Math.random() < 0.01');
    expect(whatsapp).not.toContain('Math.random() < 0.01');
  });

  it('retention windows are documented as temporary pending sign-off', () => {
    for (const src of [mailer, whatsapp, catalog])
      expect(src).toContain('TEMPORARY decision pending');
  });
});
