// Phase4 D-5 — dead frontend temp-password generators / local-demo
// paths must not ship. teamTempPass/empTempPass minted 4-digit
// Math.random temps; every real caller is replaced by a server-mode
// override (team invitations, POST /admin/employees/with-user,
// POST /admin/employees/:id/temp-password — backend temps are
// crypto.randomBytes). The local originals, the seeded TM-100x team
// members and the local staffLogin temp-pass auth are deleted; the
// server paths and their assignments must remain.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('D-5 dead temp-password generators / local-demo paths', () => {
  it('ships no Math.random temp-password generator', () => {
    expect(HTML).not.toContain('function teamTempPass');
    expect(HTML).not.toContain('function empTempPass');
    expect(HTML).not.toMatch(/Math\.random\(\)\s*\*\s*9000/);
    expect(HTML).not.toContain("'TM-' +");
    expect(HTML).not.toContain("'Diarb-Temp-' + Math.floor");
  });

  it('ships no seeded local team temp passwords or local staff login', () => {
    expect(HTML).not.toContain('TM-1001');
    expect(HTML).not.toContain('TM-1002');
    expect(HTML).not.toContain('function staffLogin');
    expect(HTML).not.toContain('onclick="staffLogin()"');
    expect(HTML).not.toContain('m.tempPass =');
    expect(HTML).not.toContain('pass !== m.tempPass');
    expect(HTML).not.toContain('tempPass:pass');
    expect(HTML).not.toContain('tempPass:');
  });

  it('keeps the server-mode team/employee paths as the only definitions', () => {
    expect(HTML).toContain(
      "dnCreatePost('/vendors/' + bizId + '/team-invitations'",
    );
    expect(HTML).toContain("dnCreatePost('/admin/employees/with-user'");
    expect(HTML).toContain(
      "apiPost('/admin/employees/' + id + '/temp-password'",
    );
    expect(HTML).toContain('addTeamMember = async function(){');
    expect(HTML).toContain('resetTeamPass = function(memberId){');
    expect(HTML).toContain('vendorTeamTab = function(b){');
    expect(HTML).toContain('saveEmployeeForm = function(){');
    expect(HTML).toContain('resetEmpPassword = function(id){');
    // No local originals left to shadow / be captured as fallbacks.
    expect(HTML).not.toContain('function addTeamMember()');
    expect(HTML).not.toContain('function resetTeamPass(memberId)');
    expect(HTML).not.toContain('function vendorTeamTab(b)');
    expect(HTML).not.toContain('function saveEmployeeForm()');
    expect(HTML).not.toContain('function resetEmpPassword(empId)');
  });

  it('migrateVendorTeam scrubs persisted demo seeds + tempPass, keeps real members', () => {
    const src = slice(
      'function migrateVendorTeam(){',
      '/* ================= R63',
    );
    const sandbox: Record<string, unknown> = {
      S: {
        vendorTeams: {
          'b-food1': [
            { id: 'tm-seed1', name: 'seed1', tempPass: 'TM-1001' },
            { id: 'tm-seed2', name: 'seed2', tempPass: 'TM-1002' },
            { id: 'real-1', name: 'real', tempPass: 'TM-9999' },
          ],
          'b-other': [{ id: 'real-2', name: 'real2' }],
        },
      },
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(src, ctx);
    (ctx as unknown as { migrateVendorTeam: () => void }).migrateVendorTeam();
    const teams = (
      sandbox.S as { vendorTeams: Record<string, Record<string, unknown>[]> }
    ).vendorTeams;
    expect(teams['b-food1'].map((m) => m.id)).toEqual(['real-1']);
    expect(teams['b-food1'][0]).not.toHaveProperty('tempPass');
    expect(teams['b-other'].map((m) => m.id)).toEqual(['real-2']);
  });

  it('migrateEmployees nulls any persisted local tempPassword', () => {
    const src = slice(
      'function migrateEmployees(){',
      'function migratePhase7(){',
    );
    const sandbox: Record<string, unknown> = {
      S: {
        departments: [{ id: 'dept-review', name: 'x' }],
        employees: [
          {
            id: 'e9',
            name: 'x',
            title: 't',
            deptId: 'dept-review',
            managerId: null,
            hireDate: '',
            status: 'active',
            tempPassword: 'Diarb-Temp-1234',
            mustChangePassword: true,
          },
        ],
      },
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(src, ctx);
    (ctx as unknown as { migrateEmployees: () => void }).migrateEmployees();
    const emps = (sandbox.S as { employees: { tempPassword: unknown }[] })
      .employees;
    expect(emps[0].tempPassword).toBeNull();
  });
});
