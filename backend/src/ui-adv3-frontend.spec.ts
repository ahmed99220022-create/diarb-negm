// Adversarial audit round 3 (2026-12-21) — UI/CI closures:
// P1-1 stored XSS via fashion product sizes (frontend esc() +
//      server-side size charset on create/update/Excel/copy),
// P2-1 composite dnPick registering a rejected pair that rewrote
//      to the literal text "undefined" + incomplete guest-action
//      map, P2-2 EN->AR reverse map prototype pollution-by-lookup,
// P2-6 maps pathname/port + push-notification scope tightening,
// P2-5 gate summary missing-result failure (behavioural).
// (P1-2 delete-vendor pin, P2-3 lint fingerprints, P2-4 CI pins
// and P2-7 execute negatives live in their existing suites.)
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import { normalizeSizes } from './catalog/catalog.module';
import { isValidProductSize } from './product-quantity';

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);

function slice(startMarker: string, endMarker: string): string {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return html.slice(a, b);
}

describe('P1-1 fashion sizes cannot break out of the <option> (XSS)', () => {
  it('frontend renders size value and text escaped', () => {
    expect(html).toContain(
      `sizeOpts.map(function(s){ return '<option value="'+esc(s)+'">'+esc(s)+'</option>'; })`,
    );
    expect(html).not.toContain(`'<option value="'+s+'">'+s+'</option>'`);
  });

  it('server rejects markup-bearing / overlong sizes, accepts real ones', () => {
    for (const ok of ['S', 'XL', '52', '38-40', '38–46', 'مقاس كبير', '1/2']) {
      expect(isValidProductSize(ok)).toBe(true);
      expect(normalizeSizes([ok])).toEqual([ok]);
    }
    const payloads = [
      '"></option></select><img src=x onerror=alert(1)>',
      "XL' onclick='alert(1)",
      '<script>alert(1)</script>',
      'a=b',
      'x'.repeat(33),
      '-XL',
    ];
    for (const bad of payloads) {
      expect(isValidProductSize(bad)).toBe(false);
      expect(() => normalizeSizes([bad])).toThrow();
      expect(() => normalizeSizes(`S,${bad}`)).toThrow();
    }
    expect(() =>
      normalizeSizes(Array.from({ length: 51 }, (_, i) => `S${i}`)),
    ).toThrow();
    expect(normalizeSizes('S, M، L')).toEqual(['S', 'M', 'L']);
    expect(normalizeSizes(null)).toBeNull();
  });

  it('Excel import enforces the same size charset (no back door)', () => {
    const excel = fs.readFileSync(
      path.join(root, 'backend', 'src', 'catalog', 'product-excel.ts'),
      'utf-8',
    );
    expect(excel).toContain('sizes.some((x) => !isValidProductSize(x))');
  });
});

describe('P2-1 composite dnPick pairs never rewrite to "undefined"', () => {
  it('mergePickPairs builds phrase regexes from accepted pairs only', () => {
    const code = slice('var pickMergedCount', 'var AR =');
    const dict: Record<string, string> = { 'تسجيل الدخول': 'Sign in' };
    const sandbox: Record<string, unknown> = {
      DICT: dict,
      AR_LETTER: '[\\u0621-\\u064A\\u0671-\\u06D3]',
      translateCache: null,
      escRe: (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      window: {
        __dnPickPairs: {
          // Composite guest-gate shape: Arabic twin (unmapped
          // action) — merge refuses it, and it must NOT enter
          // pickPhraseRes (that rewrote it via DICT[k] === undefined).
          'سجلت دخولك — «حجز سيارة للإيجار» ما اتنفذش لوحده':
            'سجلت دخولك — «حجز سيارة للإيجار» ما اتنفذش لوحده',
          'عبارة واجهة جديدة': 'New UI phrase',
        },
      },
    };
    vm.runInNewContext(code, sandbox);
    (sandbox.mergePickPairs as () => void)();
    const res = sandbox.pickPhraseRes as Array<{ k: string }>;
    expect(res.map((r) => r.k)).toEqual(['عبارة واجهة جديدة']);
    expect(dict['عبارة واجهة جديدة']).toBe('New UI phrase');
  });

  it('every guardCustomerAction/goGuestGate action has an English twin', () => {
    const actions = new Set<string>([
      ...[...html.matchAll(/guardCustomerAction\('([^']+)'\)/g)].map(
        (m) => m[1],
      ),
      ...[...html.matchAll(/goGuestGate\('([^']+)'\)/g)].map((m) => m[1]),
      'حجز مكان الألعاب', // ternary branch
    ]);
    const mapBody = slice('var DN_GUEST_ACTION_EN = {', '};');
    const keys = new Set([...mapBody.matchAll(/'([^']+)':/g)].map((m) => m[1]));
    expect([...actions].filter((a) => !keys.has(a))).toEqual([]);
  });
});

describe('P2-2 EN->AR reverse map is prototype-safe', () => {
  it('rev has no prototype; constructor/toString stay untranslated', () => {
    const code = slice('  var REV_PREFERRED', '  /* EN->AR composites');
    const sandbox: Record<string, unknown> = {
      DICT: { 'تسجيل الدخول': 'Sign in' },
      window: { __dnPickPairs: {} },
    };
    vm.runInNewContext(code, sandbox);
    const rev = sandbox.rev as Record<string, string>;
    expect('hasOwnProperty' in rev).toBe(false);
    expect(rev['Sign in']).toBe('تسجيل الدخول');
    expect(rev['constructor']).toBeUndefined();
    const inherited: string = 'toString';
    expect(rev[inherited]).toBeUndefined();
    expect('constructor' in rev).toBe(false);
  });

  it('reverseComposite helpers use null-prototype maps', () => {
    expect(html).toContain('var revPhrasesByHead = Object.create(null);');
    expect(html).toContain('var seenTok = Object.create(null);');
    expect(html).toContain('Object.setPrototypeOf(REV_UNITS, null);');
  });
});

describe('P2-6 override residues tightened', () => {
  it('push notification click stays inside the registration scope', () => {
    const sw = fs.readFileSync(path.join(root, 'frontend', 'sw.js'), 'utf-8');
    expect(sw).toContain('target.indexOf(scope) !== 0');
    expect(sw).toContain('var scope = self.registration.scope;');
  });
});

describe('P2-5 gate summary fails on a missing job result', () => {
  function runSummary(env: Record<string, string>): {
    code: number;
    out: string;
  } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-summary-'));
    try {
      const out = execFileSync(
        'bash',
        [path.join(root, '.github', 'ci', 'run-summary.sh'), dir, '16'],
        {
          encoding: 'utf8',
          env: { ...process.env, ONLY_SUITE: '', ...env },
        },
      );
      return { code: 0, out };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return {
        code: err.status ?? 1,
        out: `${err.stdout ?? ''}${err.stderr ?? ''}`,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('empty results are MISSING failures, never a green summary', () => {
    const r = runSummary({});
    expect(r.code).toBe(1);
    for (const job of ['e2e', 'lint', 'unit', 'frontend', 'python-full']) {
      expect(r.out).toContain(`${job} job result: MISSING`);
    }
  });

  it('all-success results are reported, coverage failure still fails', () => {
    const r = runSummary({
      E2E_RESULT: 'success',
      LINT_RESULT: 'success',
      UNIT_RESULT: 'success',
      FRONTEND_RESULT: 'success',
      PYTHON_FULL_RESULT: 'success',
    });
    // Empty artifacts dir: coverage verification must still fail.
    expect(r.code).toBe(1);
    expect(r.out).toContain('lint job result: success');
    expect(r.out).not.toContain('MISSING');
  });
});
