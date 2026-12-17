// Prio final integration (2026-12-15): duration-picker UI wiring for
// the roles grant-duration API — custom role (make-employee +
// employee form), team invitation, account suspension. Empty input =
// permanent grant (expiresAt omitted), filled = ISO expiry sent.
import * as fs from 'fs';
import * as path from 'path';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('prio final duration-picker UI wiring', () => {
  it('helper converts datetime-local to ISO, empty = null', () => {
    expect(html).toContain('function dnGrantExpiryIso(inputId){');
    expect(html).toContain('if(!v) return null;');
    expect(html).toContain('d.toISOString()');
  });
  it('custom-role forms carry expiry inputs and send expiresAt', () => {
    expect(html).toContain('id="w4-mk-role-expires" type="datetime-local"');
    expect(html).toContain('id="emp-f-role-expires" type="datetime-local"');
    expect(html).toContain("dnGrantExpiryIso('w4-mk-role-expires')");
    expect(html).toContain("dnGrantExpiryIso('emp-f-role-expires')");
  });
  it('team invitation carries expiry input and sends expiresAt', () => {
    expect(html).toContain('id="tm-expires" type="datetime-local"');
    expect(html).toContain("dnGrantExpiryIso('tm-expires')");
    expect(html).toContain('body.expiresAt = teamExp');
  });
  it('suspension carries per-user expiry input, sent only when suspending', () => {
    expect(html).toContain(
      'id="gr-suspend-exp-\'+cu.id+\'" type="datetime-local"',
    );
    expect(html).toContain("if(next === 'suspended')");
    expect(html).toContain('statusBody.expiresAt = suspendExp');
  });
  it('ONE toggle registry: feature_toggles NOT ported, owner-options tab present', () => {
    // Unify decision 2026-12-15: option_toggles is the timed
    // permission-toggle engine; owner-options owns platform feature
    // keys. The prio feature_toggles registry/tab must be absent.
    expect(html).not.toContain('/admin/feature-toggles');
    expect(html).toContain("apiGet('/admin/owner-options')");
  });
});
