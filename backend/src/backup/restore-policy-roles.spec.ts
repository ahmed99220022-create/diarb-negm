// Regression: prod-shaped restore crashed with
// "(p.roles || []).join is not a function" — pg_policies.roles is
// name[], which node-pg returns as the string "{anon,authenticated}"
// unless cast to text[] at capture. Restore must accept both the new
// array shape and the legacy string shape found in existing backups.
const { parsePgTextArray, policyRolesSql } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../tools/restore-backup.js') as {
    parsePgTextArray: (value: unknown, label?: string) => string[];
    policyRolesSql: (value: unknown) => string;
  };

describe('restore policy roles — prod-shaped (deny-all) backups', () => {
  it('accepts the legacy PG array-literal string', () => {
    expect(parsePgTextArray('{anon,authenticated}')).toEqual([
      'anon',
      'authenticated',
    ]);
    expect(policyRolesSql('{anon,authenticated}')).toBe(
      '"anon", "authenticated"',
    );
  });
  it('accepts the new text[] array shape', () => {
    expect(parsePgTextArray(['anon', 'authenticated'])).toEqual([
      'anon',
      'authenticated',
    ]);
    expect(policyRolesSql(['anon', 'authenticated'])).toBe(
      '"anon", "authenticated"',
    );
  });
  it('handles public, empty, null and bare values', () => {
    expect(policyRolesSql('{public}')).toBe('PUBLIC');
    expect(policyRolesSql([])).toBe('');
    expect(policyRolesSql(null)).toBe('');
    expect(policyRolesSql(undefined)).toBe('');
    expect(parsePgTextArray('{}')).toEqual([]);
    expect(parsePgTextArray('anon')).toEqual(['anon']);
  });
  it('parses quoted elements with commas/quotes and quotes idents', () => {
    expect(parsePgTextArray('{"weird,role","quo\\"te"}')).toEqual([
      'weird,role',
      'quo"te',
    ]);
    expect(policyRolesSql(['weird,role', 'quo"te'])).toBe(
      '"weird,role", "quo""te"',
    );
    // A hostile role name cannot break out of the TO clause.
    expect(policyRolesSql(['x; DROP TABLE users; --'])).toBe(
      '"x; DROP TABLE users; --"',
    );
  });
  it('rejects malformed literals (fail closed)', () => {
    expect(() => parsePgTextArray('{anon,authenticated')).toThrow();
    expect(() => parsePgTextArray('{"anon}')).toThrow();
    expect(() => parsePgTextArray('{anon,}')).toThrow();
    expect(() => parsePgTextArray('{NULL}')).toThrow();
    expect(() => parsePgTextArray(42)).toThrow();
  });
  it('enum labels share the same normalization', () => {
    expect(parsePgTextArray('{pending,paid}', 'enum labels')).toEqual([
      'pending',
      'paid',
    ]);
    expect(parsePgTextArray(['pending', 'paid'], 'enum labels')).toEqual([
      'pending',
      'paid',
    ]);
  });
});
