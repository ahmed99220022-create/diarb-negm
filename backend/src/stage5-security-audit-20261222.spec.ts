// Stage5 independent security audit (2026-12-22) on merged
// cb3841b2: union interactions in the security slice.
// P1-1: dues/dashboard team confinement failed OPEN (DB error,
// missing caller row, or expired team rows widened a confined
// delegate to platform-wide money/counters).
// P1-2: reserved official-name approval accepted ANY DB admin;
// owner-only means the platform-owner identity (rbac single
// definition), so a second admin could land an official body.
import * as fs from 'fs';
import * as path from 'path';
import { isPlatformOwnerIdentity } from './platform-owner';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const admin = read('admin/admin.module.ts');
const catalog = read('catalog/catalog.module.ts');

describe('P1-1 confinement fails closed', () => {
  const counters = admin.slice(
    admin.indexOf('async dashboardCounters'),
    admin.indexOf('async duesSummaryViaPeople'),
  );
  const dues = admin.slice(
    admin.indexOf('async duesSummaryViaPeople'),
    admin.indexOf('private resolveCategoryId'),
  );
  it('dashboard: no catch-to-empty team lookup, expired rows = empty scope', () => {
    expect(counters).not.toContain('.catch(() => [])');
    expect(counters).toContain('if (team.length) scope = [...new Set(active)]');
    expect(counters).toContain('if (scope && !scope.length)');
  });
  it('dues: missing caller 403s, no catch-to-empty, expired rows stay scoped', () => {
    expect(dues).not.toContain('.catch(() => [])');
    expect(dues).toContain('if (!me)');
    expect(dues).toContain('throw new ForbiddenException');
    expect(dues).toContain(
      'if (team.length) return this.people.duesSummary(active)',
    );
    // Platform-wide summary only after the admin/unscoped path.
    expect(dues.indexOf('duesSummary(null)')).toBeGreaterThan(
      dues.indexOf('if (team.length)'),
    );
  });
});

describe('P1-2 reserved official name is owner-identity only', () => {
  it('identity predicate: second admin is not the owner', () => {
    expect(
      isPlatformOwnerIdentity({ role: 'admin', email: 'other@example.com' }),
    ).toBe(false);
    expect(isPlatformOwnerIdentity(null)).toBe(false);
    expect(
      isPlatformOwnerIdentity({
        role: 'vendor',
        email: 'ahmed99220022@gmail.com',
      }),
    ).toBe(false);
  });
  it('both reserved gates use isPlatformOwnerRow, never role===admin', () => {
    const gate = catalog.slice(
      catalog.indexOf('private async assertReservedOfficialApproval'),
      catalog.indexOf('private async assertClassifiedsSingleActivity'),
    );
    expect(gate).toContain('if (!isPlatformOwnerRow(actor))');
    expect(gate).not.toContain("actor.role !== 'admin'");
    expect(catalog).toContain(
      'if (!isPlatformOwnerRow(_actorRow)) _reservedReapproval = true;',
    );
    expect(catalog).not.toContain(
      "if (_actorRow?.role !== 'admin') _reservedReapproval",
    );
  });
});
