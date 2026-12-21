// fixF UI/backup pins + behaviour (2026-12-21): EN->AR composites,
// prompt language, bound delete-preview counts, UI perms exact/*,
// DICT duplicate keys, raw onclick interpolations, reconcile hard
// gate, balanceAfter @Check, backup docs status. Functions under
// test are extracted from frontend/index.html and evaluated — not
// re-implemented here.
import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';

const html = readFileSync(join(__dirname, '../../frontend/index.html'), 'utf8');

function extractFn(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} unbalanced`);
}

describe('fixF frontend pins', () => {
  it('no raw quoted handler interpolations without escJs', () => {
    const pat = /\\'["']?\s*\+\s*([^+\n]{1,120}?)\s*\+\s*["']?\\'/g;
    const raw: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = pat.exec(html))) {
      const ctx = html.slice(Math.max(0, m.index - 400), m.index);
      const tail = ctx.split('<').pop() ?? '';
      if (!/on(click|change|input|submit|keydown)=/.test(tail)) continue;
      const expr = m[1].trim();
      if (!expr.startsWith('escJs(')) raw.push(expr);
    }
    expect(raw).toEqual([]);
    expect(html).toContain('escJs(b.id)');
  });

  it('DICT has no duplicate keys (diff-value duplicates unified)', () => {
    const a = html.indexOf('var DICT = {');
    const b = html.indexOf('\n};', a);
    const region = html.slice(a, b);
    const keys: string[] = [];
    const scan = (i: number): [string, number] => {
      let j = i + 1;
      let out = '';
      while (j < region.length) {
        const c = region[j];
        if (c === '\\') {
          out += region.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (c === "'") return [out, j + 1];
        out += c;
        j++;
      }
      return [out, j];
    };
    let i = 0;
    while (i < region.length) {
      if (region[i] === "'") {
        const [k, i2] = scan(i);
        let j = i2;
        while (j < region.length && ' \t'.includes(region[j])) j++;
        if (region[j] === ':') {
          j++;
          while (j < region.length && ' \t'.includes(region[j])) j++;
          if (region[j] === "'") {
            const [, i3] = scan(j);
            keys.push(k);
            i = i3;
            continue;
          }
        }
        i = i2;
      } else i++;
    }
    expect(keys.length).toBeGreaterThan(12000);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('UI perms match backend exact/* (no prefix.* acceptance)', () => {
    expect(html).not.toMatch(/indexOf\([^)]*\.\*'\)/);
    expect(html).not.toContain("c.indexOf('products.') === 0");
    expect(html).toContain('r.permissions.indexOf(code) > -1');
  });

  it('in-app prompt follows UI language like confirm (step-up, U-05)', () => {
    // U-05: native prompt()/confirm() are gone (password was typed in
    // plain sight); dnAskPassword/dnPrompt translate in English mode.
    expect(html).toContain('function dnAskPassword(msg)');
    expect(html).toContain('await dnAskPassword(');
    expect(html).not.toContain('window.prompt = function');
    // step-up call sites keep the Arabic source string; the override
    // translates it in English mode via DICT.
    expect(html).toContain(
      "'لأمان حسابك، أكّد كلمة المرور عشان نكمل الإجراء ده:':'For your account security, confirm your password to continue:'",
    );
  });

  it('restoreAll reverses EN composites (counted + phrase)', () => {
    expect(html).toContain('function reverseComposite(val)');
    expect(html).toContain('revPhrasesByHead');
    expect(html).toContain('REV_UNITS');
  });
});

describe('dnRestoreReconcileBlock (hard gate)', () => {
  const fn = runInNewContext(
    `${extractFn('dnRestoreReconcileBlock')}; dnRestoreReconcileBlock;`,
    {},
  ) as (pv: unknown) => string | null;
  const ok = {
    externalMedia: { reconcile: { status: 'match' } },
    externalMediaStorage: { status: 'match', unverifiedCount: 3 },
  };
  it('match + unverified content does not block (honest, named)', () => {
    expect(fn(ok)).toBeNull();
  });
  it('inventory mismatch/unknown blocks', () => {
    expect(
      fn({ ...ok, externalMedia: { reconcile: { status: 'mismatch' } } }),
    ).toBe('inventory-mismatch');
    expect(
      fn({ ...ok, externalMedia: { reconcile: { status: 'unknown' } } }),
    ).toBe('inventory-unknown');
    expect(fn({ externalMediaStorage: { status: 'match' } })).toBe(
      'inventory-unknown',
    );
  });
  it('storage mismatch/unknown/missing blocks', () => {
    expect(fn({ ...ok, externalMediaStorage: { status: 'mismatch' } })).toBe(
      'storage-mismatch',
    );
    expect(fn({ ...ok, externalMediaStorage: { status: 'unknown' } })).toBe(
      'storage-unknown',
    );
    expect(fn({ externalMedia: ok.externalMedia })).toBe('storage-unknown');
    expect(fn(null)).toBe('no-preview');
  });
  it('confirm UI + execute both consult the gate', () => {
    expect(html).toContain('restore-reconcile-locked');
    expect(html).toContain('if(pv.compatible && !reconcileBlock)');
    expect(html).toContain('if(dnRestoreReconcileBlock(R.preview))');
  });
});

describe('dnDeletePreviewCountsLine (bound counts shown)', () => {
  const fn = runInNewContext(
    `${extractFn('dnDeletePreviewCountsLine')}; dnDeletePreviewCountsLine;`,
    {},
  ) as (p: unknown) => string;
  it('renders every bound count incl. zeros', () => {
    const out = fn({
      counts: { vendors: 2, orders: 5, bookings: 0, refunds: 1 },
      previewHash: 'x',
    });
    expect(out).toContain('أعداد المعاينة المربوطة بالتأكيد:');
    expect(out).toContain('أنشطة يملكها: 2');
    expect(out).toContain('طلبات: 5');
    expect(out).toContain('حجوزات: 0');
    expect(out).toContain('اشتراكات إشعارات فورية: 0');
  });
  it('no counts -> empty, and both dialogs use the bound line', () => {
    expect(fn(null)).toBe('');
    expect(fn({})).toBe('');
    expect(html).toContain('dnDeletePreviewCountsLine(preview)');
    // second path no longer reads counts from /details
    expect(html).not.toContain('w64UserCountsLine(d)');
  });
});

describe('fixF backend/docs pins', () => {
  it('WalletLedgerEntry carries @Check balanceAfter >= 0 (migration twin)', () => {
    const entities = readFileSync(join(__dirname, 'entities.ts'), 'utf8');
    expect(entities).toContain(
      `@Check('CK_dbh_wallet_ledger_balanceAfter', '"balanceAfter" >= 0')`,
    );
    const migration = readFileSync(
      join(__dirname, '../migrations/ultimate-db-hardening.sql'),
      'utf8',
    );
    expect(migration).toContain('CK_dbh_wallet_ledger_balanceAfter');
  });

  it('backup docs no longer claim NOT activated', () => {
    for (const doc of [
      'backup-encryption-operations.md',
      'backup-automation.md',
      'offsite-media-backup.md',
    ]) {
      const text = readFileSync(join(__dirname, '../../docs', doc), 'utf8');
      expect(text).not.toContain('NOT activated');
      expect(text).not.toContain('not activated');
      expect(text).toContain('2026-12-21');
    }
    const automation = readFileSync(
      join(__dirname, '../../docs/backup-automation.md'),
      'utf8',
    );
    expect(automation).toContain('BACKUP_OFFSITE_RETENTION_ENABLED');
    expect(automation).toContain('BACKUP_OFFSITE_RETENTION_KEEP');
  });
});
