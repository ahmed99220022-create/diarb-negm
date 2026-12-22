// Stage5 DB/backup audit P2x4 fix (2026-12-22, above 92d637f7).
// Synthetic fakes only: no DB, no B2, no production.
import * as fs from 'fs';
import * as path from 'path';
import { MailerService } from './mail/mailer.service';
import {
  isRuntimeAppConfigCounterKey,
  isRuntimeAppConfigKey,
  RUNTIME_APP_CONFIG_KEY_PREFIXES,
} from './backup/backup-math';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

/** In-memory app_config honouring the exact SQL shapes
 *  reserveMailQuota issues (bump / dec / addr claim / addr
 *  release / delete), with optional failure injection per key
 *  fragment. */
function fakeMailDs(failOnKeyFragment?: string) {
  const store = new Map<string, number>();
  const query = async (sql: string, params: unknown[]) => {
    await Promise.resolve();
    const key = String(params[0]);
    if (
      failOnKeyFragment &&
      params.some((p) => String(p).includes(failOnKeyFragment))
    ) {
      throw new Error('synthetic db failure');
    }
    if (sql.includes('WITH claim AS')) {
      // Atomic claim+distinct statement: both apply or neither.
      const addrN = (store.get(key) ?? 0) + 1;
      store.set(key, addrN);
      let distinctN: number | null = null;
      if (addrN === 1) {
        const dk = String(params[1]);
        distinctN = (store.get(dk) ?? 0) + 1;
        store.set(dk, distinctN);
      }
      return [{ addr_n: addrN, distinct_n: distinctN }];
    }
    if (sql.includes('INSERT INTO app_config')) {
      const n = (store.get(key) ?? 0) + 1;
      store.set(key, n);
      return [{ n }];
    }
    if (sql.includes('WITH rel AS')) {
      // Atomic release: 1->0 transition decs distinct in the same
      // statement; the zeroed addr row is kept for the next claim.
      const cur = store.get(key) ?? 0;
      if (cur > 0) {
        store.set(key, cur - 1);
        if (cur - 1 === 0 && params[2] === true) {
          const dk = String(params[1]);
          store.set(dk, Math.max((store.get(dk) ?? 0) - 1, 0));
        }
        return [{ n: cur - 1 }];
      }
      return [{ n: null }];
    }
    if (sql.includes('DELETE FROM app_config')) {
      store.delete(key);
      return [];
    }
    if (sql.includes('UPDATE app_config')) {
      const n = Math.max((store.get(key) ?? 0) - 1, 0);
      if (store.has(key)) store.set(key, n);
      return [{ n }];
    }
    return [];
  };
  return { store, ds: { query } };
}

function reserve(svc: MailerService, email: string) {
  return (
    svc as unknown as {
      reserveMailQuota: (e: string) => Promise<() => Promise<void>>;
    }
  ).reserveMailQuota(email);
}

describe('P2-1 mail quota partial-reservation rollback + addr refcount', () => {
  it('day bump failure rolls the hour counter back (no leak)', async () => {
    const { store, ds } = fakeMailDs('mail-rate:d:');
    const svc = new MailerService(ds as never);
    await expect(reserve(svc, 'a@example.com')).rejects.toThrow();
    for (const [k, n] of store) expect([k, n][1]).toBe(0);
  });

  it('distinct bump failure rolls hour/day back and drops the addr claim', async () => {
    const { store, ds } = fakeMailDs('mail-rate:distinct-count:');
    const svc = new MailerService(ds as never);
    await expect(reserve(svc, 'a@example.com')).rejects.toThrow();
    expect([...store.keys()].some((k) => k.includes(':distinct:2'))).toBe(
      false,
    );
    for (const n of store.values()) expect(n).toBe(0);
  });

  it('creator release does not delete an addr a concurrent send relies on', async () => {
    const { store, ds } = fakeMailDs();
    const svc = new MailerService(ds as never);
    const release1 = await reserve(svc, 'same@example.com');
    const release2 = await reserve(svc, 'same@example.com');
    const addrKey = [...store.keys()].find((k) =>
      k.startsWith('mail-rate:distinct:2'),
    )!;
    const distinctKey = [...store.keys()].find((k) =>
      k.includes('distinct-count'),
    )!;
    expect(store.get(addrKey)).toBe(2);
    expect(store.get(distinctKey)).toBe(1);
    await release1();
    // Second holder still counted: addr row and distinct stay.
    expect(store.get(addrKey)).toBe(1);
    expect(store.get(distinctKey)).toBe(1);
    await release2();
    expect(store.get(addrKey)).toBe(0);
    expect(store.get(distinctKey)).toBe(0);
    // Release is idempotent — no double decrement.
    await release2();
    expect(store.get(distinctKey)).toBe(0);
  });
});

describe('P2-2 import preview proof upsert + vendor scope', () => {
  const catalog = read('catalog/catalog.module.ts');
  it('store is an atomic ON CONFLICT upsert on a real DataSource', () => {
    expect(catalog).toContain('Stage5 DB-audit P2-2: atomic upsert');
    expect(catalog).toContain(
      "INSERT INTO app_config (key, value, description)\n         VALUES ($1, $2::jsonb, 'product import preview proof')\n         ON CONFLICT (key) DO UPDATE",
    );
  });
  it('actor scope decision is documented (vendor-scoped, gates re-run)', () => {
    expect(catalog).toContain('the proof is vendor-scoped, not actor-bound');
  });
});

describe('P2-3 runtime app_config rows vs backup/restore', () => {
  it('predicate covers counters + preview, not settings/import records', () => {
    expect(isRuntimeAppConfigKey('mail-rate:h:2026-12-22T01')).toBe(true);
    expect(isRuntimeAppConfigKey('wa-metrics:2026-12-22:sent')).toBe(true);
    expect(isRuntimeAppConfigKey('product-import-preview:v:f')).toBe(true);
    expect(isRuntimeAppConfigKey('commission_global')).toBe(false);
    expect(isRuntimeAppConfigKey('product-import-idem:v:k')).toBe(false);
    expect(isRuntimeAppConfigCounterKey('mail-rate:d:2026-12-22')).toBe(true);
    expect(isRuntimeAppConfigCounterKey('product-import-preview:v:f')).toBe(
      false,
    );
  });

  it('operator tool prefixes match backup-math exactly', () => {
    // Operator tool is plain CJS with no types; require is the
    // only way to load its exported constants for the parity pin.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const tool = require('../tools/restore-backup.js') as {
      RUNTIME_APP_CONFIG_KEY_PREFIXES: string[];
      isRuntimeAppConfigKey: (k: unknown) => boolean;
    };
    expect(tool.RUNTIME_APP_CONFIG_KEY_PREFIXES).toEqual([
      ...RUNTIME_APP_CONFIG_KEY_PREFIXES,
    ]);
    expect(tool.isRuntimeAppConfigKey('mail-rate:d:x')).toBe(true);
    expect(tool.isRuntimeAppConfigKey('commission_global')).toBe(false);
  });

  it('backup creation excludes runtime rows; restore preserves counters, drops previews', () => {
    const svc = read('backup/backup.service.ts');
    expect(svc).toContain('isRuntimeAppConfigKey(r.key)');
    const restore = read('backup/backup-restore.ts');
    expect(restore).toContain('runtimeCountersBefore');
    expect(restore).toContain('excludeRuntimeAppConfigKeys');
    expect(restore).toContain(
      'Mail/WhatsApp runtime counters (mail-rate/wa-metrics) never rewind',
    );
    // No B2 deletion is enabled by this fix.
    expect(restore).not.toContain('BACKUP_OFFSITE_ENABLED=true');
  });
});

describe('P2-4 extraProductIds delete guard', () => {
  const catalog = read('catalog/catalog.module.ts');
  it('both delete paths count jsonb extra references', () => {
    expect(catalog).toContain('extraProductBookingRefs');
    expect(catalog).toContain(
      '"extraProductIds" @> jsonb_build_array($1::text)',
    );
    expect(catalog).toContain(
      'if (itemRefs > 0 || bookingRefs > 0 || extraRefs > 0)',
    );
    expect(catalog).toContain('this.extraProductBookingRefs(prodId, manager)');
  });
});
