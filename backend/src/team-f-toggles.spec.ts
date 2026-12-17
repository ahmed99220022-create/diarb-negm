// Team F toggles/duration audit (2026-12-15, local synthetic):
// corrupt toggle rows fail safe, sensitive codes default OFF,
// admin + vendor whole-team UI wiring exists in the real frontend.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  effectiveToggleValue,
  resolveOptionToggle,
  type OptionToggleRow,
} from './option-toggles';
import { isTeamSensitivePermission, TEAM_SENSITIVE_PERMISSIONS } from './rbac';

const NOW = new Date('2026-12-15T12:00:00Z');

/** A toggle row as read back from corrupt storage: the boolean fields
 *  may hold anything, which effectiveToggleValue must fail safe on. */
type CorruptToggleRow = Omit<OptionToggleRow, 'enabled' | 'revertTo'> & {
  enabled: unknown;
  revertTo?: unknown;
};

function asToggleRow(row: CorruptToggleRow): OptionToggleRow {
  return row as OptionToggleRow;
}
const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const ops = readFileSync(join(__dirname, 'ops', 'ops.module.ts'), 'utf-8');
const admin = readFileSync(
  join(__dirname, 'admin', 'admin.module.ts'),
  'utf-8',
);

describe('team F — corrupt toggle rows grant/veto nothing', () => {
  it('unparseable expiry is silent, never a permanent enable', () => {
    expect(
      effectiveToggleValue(
        {
          optionKey: 'orders.view',
          scope: 'global',
          scopeId: '',
          enabled: true,
          expiresAt: 'not-a-date',
        },
        NOW,
      ),
    ).toBeNull();
  });
  it('non-boolean enabled / revertTo are silent', () => {
    expect(
      effectiveToggleValue(
        asToggleRow({
          optionKey: 'orders.view',
          scope: 'global',
          scopeId: '',
          enabled: 'yes',
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      effectiveToggleValue(
        asToggleRow({
          optionKey: 'orders.view',
          scope: 'global',
          scopeId: '',
          enabled: false,
          revertTo: 'yes',
          expiresAt: new Date(NOW.getTime() - 1),
        }),
        NOW,
      ),
    ).toBeNull();
  });
  it('hierarchy global > vendor > employee still vetoes', () => {
    const r = resolveOptionToggle(
      [
        {
          optionKey: 'orders.view',
          scope: 'employee',
          scopeId: 'v:u',
          enabled: true,
        },
        {
          optionKey: 'orders.view',
          scope: 'vendor',
          scopeId: 'v',
          enabled: false,
        },
        {
          optionKey: 'orders.view',
          scope: 'global',
          scopeId: '',
          enabled: true,
        },
      ],
      false,
      NOW,
    );
    expect(r).toEqual({ enabled: false, source: 'vendor', vetoed: true });
  });
});

describe('team F — sensitive codes default OFF', () => {
  it('money codes are sensitive, view codes are not', () => {
    expect(isTeamSensitivePermission('orders.confirm_payment')).toBe(true);
    expect(isTeamSensitivePermission('payments.view')).toBe(true);
    expect(isTeamSensitivePermission('orders.view')).toBe(false);
    expect(TEAM_SENSITIVE_PERMISSIONS.size).toBeGreaterThan(0);
  });
  it('vendor enabling a sensitive code needs confirmSensitive', () => {
    expect(ops).toContain('confirmSensitive');
    expect(ops).toContain('isTeamSensitivePermission(optionKey)');
    expect(ops).toContain('موقوفة افتراضيًا');
  });
  it('admin clear validates the key like set does', () => {
    const clear = admin.slice(admin.indexOf('async clearOptionToggle'));
    expect(clear.slice(0, 600)).toContain('assertToggleKeyAllowed');
  });
});

describe('team F — admin UI wiring for /admin/option-toggles', () => {
  it('owner section lists, sets and clears toggles', () => {
    expect(html).toContain("apiGet('/admin/option-toggles')");
    expect(html).toContain("apiPut('/admin/option-toggles', body)");
    expect(html).toContain("apiDelete('/admin/option-toggles' + q)");
    expect(html).toContain('h += otSectionHTML();');
    expect(html).toContain('مفاتيح خيارات بمدة');
  });
  it('no new script block was added (45-block pin intact)', () => {
    // 45 = merge re-sum 2026-12-15 (+content-i18n block), as pinned in r4-accessibility.
    expect((html.match(/<\/script>/g) || []).length).toBe(45);
  });
});

describe('team F — vendor whole-team UI wiring for employee-options', () => {
  it('team tab renders whole-team section wired to the API', () => {
    expect(html).toContain('eoSectionHTML(b)');
    expect(html).toContain("'/employee-options'");
    expect(html).toContain('خيارات فريقي كله');
    expect(html).toContain('confirmSensitive = true');
  });
});
