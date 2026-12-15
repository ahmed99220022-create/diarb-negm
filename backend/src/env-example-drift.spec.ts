// .env.example drift gate — every env var the backend code reads
// must be documented in backend/.env.example (active or commented),
// and the example must not document vars no code reads. The scanner
// and its documented allowlist live in tools/env-example-drift.js;
// this spec wires it into the unit gate so drift fails CI, not the
// next operator who copies a stale example.
interface DriftCheck {
  readCount: number;
  documentedCount: number;
  missing: { name: string; files: string[] }[];
  extra: string[];
  duplicates: string[];
  allowlisted: string[];
  ok: boolean;
}
interface DriftTool {
  check: () => DriftCheck;
  isAllowlisted: (name: string) => boolean;
  collectFromSource: (
    src: string,
    file: string,
    into: Map<string, Set<string>>,
  ) => void;
  parseExample: (text: string) => {
    documented: Map<string, { active: boolean; value: string }>;
    duplicates: string[];
  };
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const drift = require('../tools/env-example-drift') as DriftTool;

describe('env-example drift', () => {
  it('backend/.env.example documents every env var the code reads', () => {
    const result = drift.check();
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual([]);
    expect(result.duplicates).toEqual([]);
    expect(result.ok).toBe(true);
    // Sanity: the scan really covers the codebase, not an empty set.
    expect(result.readCount).toBeGreaterThan(100);
    expect(result.documentedCount).toBeGreaterThan(100);
  });

  it('only the test-only WIPE_TEST_PAUSE vars are allowlisted', () => {
    const result = drift.check();
    expect(result.allowlisted).toEqual([
      'WIPE_TEST_PAUSE_<PHASE>_MS',
      'WIPE_TEST_PAUSE_IN_SEED_AFTER',
    ]);
    expect(drift.isAllowlisted('WIPE_TEST_PAUSE_IN_TX_MS')).toBe(true);
    expect(drift.isAllowlisted('JWT_SECRET')).toBe(false);
  });

  it('scanner recognises the read patterns used in this codebase', () => {
    const into = new Map<string, Set<string>>();
    drift.collectFromSource(
      [
        'const a = process.env.ALPHA_ONE;',
        'const b = env.BETA_TWO;',
        "const c = process.env['GAMMA_THREE'];",
        "const d = flag(env, 'DELTA_FOUR');",
        "const e = intIn(env, 'EPSILON_FIVE', 1, 0, 9, warnings);",
        "const f = sub('ZETA_SIX');",
        "const g = p2('ETA_SEVEN');",
        "const key = admin ? 'AUTH_IDLE_SESSION_DAYS_ADMIN'",
        "  : 'AUTH_IDLE_SESSION_DAYS_CUSTOMER';",
        '// process.env.COMMENT_ONLY must not count',
        '/* env.BLOCK_COMMENT_ONLY must not count */',
      ].join('\n'),
      'src/example.ts',
      into,
    );
    expect([...into.keys()].sort()).toEqual([
      'ALPHA_ONE',
      'AUTH_IDLE_SESSION_DAYS_ADMIN',
      'AUTH_IDLE_SESSION_DAYS_CUSTOMER',
      'BETA_TWO',
      'DELTA_FOUR',
      'EPSILON_FIVE',
      'ETA_SEVEN',
      'GAMMA_THREE',
      'ZETA_SIX',
    ]);
  });

  it('example parser counts commented vars and flags duplicates', () => {
    const { documented, duplicates } = drift.parseExample(
      [
        'ACTIVE_ONE=1',
        '# COMMENTED_TWO=CHANGE_ME',
        '# prose mentioning ACTIVE_ONE=1 mid-sentence is not an entry',
        'ACTIVE_ONE=2',
      ].join('\n'),
    );
    expect(documented.get('ACTIVE_ONE')?.active).toBe(true);
    expect(documented.get('COMMENTED_TWO')?.active).toBe(false);
    expect(duplicates).toEqual(['ACTIVE_ONE']);
  });
});
