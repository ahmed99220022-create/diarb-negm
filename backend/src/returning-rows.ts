/** TypeORM's pg driver (PostgresQueryRunner.query) resolves raw
 *  UPDATE/DELETE as `[rows, rowCount]` ALWAYS — with or without
 *  RETURNING — while INSERT/SELECT resolve as the rows array itself
 *  (verified on a real synthetic PG 2026-12-22: UPDATE..RETURNING
 *  miss -> `[[], 0]`, INSERT..RETURNING miss -> `[]`).
 *
 *  Treating the tuple as rows makes `.length` a constant 2: CAS /
 *  lease / one-time-approval guards always "succeed", counts report
 *  2, batch prunes break after the first batch, and `rows[0]` is the
 *  rows array itself (every field undefined). That killed the
 *  current session in revoke-all (dynmig5 P1-A) and silently
 *  disabled the preview-approval consume check (returning sweep
 *  2026-12-22).
 *
 *  Unwrap both shapes: the real driver tuple and the plain rows
 *  array fake DataSources in unit specs return. Wrap EVERY raw
 *  RETURNING consumption in this — INSERT sites too, so the sweep
 *  stays auditable by grep. */
export function returningRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}
