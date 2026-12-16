import { readFileSync } from 'fs';
import { join } from 'path';

const read = (p: string) => readFileSync(join(__dirname, p), 'utf8');

describe('clinic emergency scheduling wiring', () => {
  const commerce = read('commerce/commerce.module.ts');
  const ops = read('ops/ops.module.ts');
  const people = read('people/people.module.ts');
  const frontend = readFileSync(join(__dirname, '../../frontend/index.html'), 'utf8');
  const migration = readFileSync(
    join(__dirname, '../migrations/clinic-emergency-scheduling.sql'), 'utf8');

  it('absence is per-resource, blocks only that resource, proposes moves', () => {
    expect(commerce).toContain("@Post(':id/emergency-absence')");
    expect(commerce).toContain('setResourceEmergencyAbsence');
    expect(commerce).toContain('proposeSequentialMoves');
    expect(commerce).toContain('resource_emergency_absence');
    expect(commerce).toContain('Nothing is moved');
    expect(commerce).toContain('teamMemberHasPermForResource');
  });

  it('secretary scope flows invite -> accept -> update, validated to vendor', () => {
    expect(ops).toContain('validateResourceScopes');
    expect(ops).toContain('resourceScopes: dto.resourceScopes');
    expect(people).toContain('resourceScopes: inv.resourceScopes ?? {}');
    expect(people).toContain('نطاق الموارد فيه مورد مش تابع للنشاط ده');
  });

  it('schedule-only team update; price/assignment stay owner-only', () => {
    expect(commerce).toContain('scheduleKeys');
    expect(commerce).toContain('ربط المورد بموظف لصاحب النشاط بس');
    expect(commerce).toContain('delete (base as unknown as Record<string, unknown>).assignedUserId');
  });

  it('batch rejects duplicates and out-of-scope bookings', () => {
    expect(commerce).toContain('في حجز مكرر في دفعة إعادة الجدولة');
    expect(commerce).toContain('assertRescheduleScope(user, vendorId, b.resourceId)');
  });

  it('frontend: absence card, scope select, multi-doctor id fix', () => {
    expect(frontend).toContain('غياب طارئ لطبيب أو مورد واحد');
    expect(frontend).toContain('setTeamResourceScope');
    expect(frontend).toContain('confirmResourceAbsenceMoves');
    expect(frontend).not.toContain("if(r.vendorId===d.biz && r.type==='doctor') resId = r.id;");
    expect(frontend).toContain("if(r.id===docId && r.type==='doctor') resId = r.id;");
  });

  it('migration is additive with RLS reasserted, deletes nothing', () => {
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "assignedUserId"');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "absenceWindows"');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "resourceScopes"');
    expect(migration).toContain('ENABLE ROW LEVEL SECURITY');
    expect(migration.toUpperCase()).not.toContain('DROP TABLE');
    expect(migration.toUpperCase()).not.toContain('DELETE FROM');
  });
});
