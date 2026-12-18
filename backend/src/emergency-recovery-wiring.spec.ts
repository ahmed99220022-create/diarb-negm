import { readFileSync } from 'fs';
import { join } from 'path';

const read = (p: string) => readFileSync(join(__dirname, p), 'utf8');

describe('emergency recovery wiring (Ahmed 2026-12-16)', () => {
  const commerce = read('commerce/commerce.module.ts');
  const ops = read('ops/ops.module.ts');
  const frontend = readFileSync(
    join(__dirname, '../../frontend/index.html'),
    'utf8',
  );
  const migration = readFileSync(
    join(__dirname, '../migrations/emergency-recovery.sql'),
    'utf8',
  );

  it('customer consent choice + extra slot routes exist', () => {
    expect(commerce).toContain("@Post(':id/emergency-choice')");
    expect(commerce).toContain("@Post(':id/emergency-extra-slot')");
    expect(commerce).toContain('chooseEmergencyRecovery');
    expect(commerce).toContain('openEmergencyExtraSlot');
    expect(commerce).toContain('offeredSlotFor(state, choice, pick)');
  });

  it('no silent vendor move while recovery is open', () => {
    expect(commerce).toContain('مستني اختيار العميل — مايتنقلش من غير موافقته');
    expect(frontend).not.toContain('confirmResourceAbsenceMoves');
    expect(frontend).toContain('مفيش موعد بيتنقل من غير موافقة العميل');
  });

  it('substitute, waitlist priority, insert-between, full refund', () => {
    expect(commerce).toContain('substituteOptions({');
    expect(commerce).toContain('offerFreedSlotToWaitlist');
    expect(commerce).toContain('waitlistOrder(waiting)');
    expect(commerce).toContain('insertBetween');
    expect(commerce).toContain('emergency_insert_between');
    expect(commerce).toContain("rule: 'emergency_vendor_full'");
    expect(commerce).toContain("comp.rule === 'emergency_vendor_full'");
  });

  it('frontend: customer options, single-doctor hides substitute', () => {
    expect(frontend).toContain('function emergencyRecoveryHTML(e)');
    expect(frontend).toContain(
      'emergencyRecovery: it.emergencyRecovery || null',
    );
    expect(frontend).toContain('دكتور بديل في نفس المعاد');
    expect(frontend).toContain('أولوية أول موعد يتلغي');
    expect(frontend).toContain('إلغاء واسترداد كامل');
    expect(frontend).toContain('ra-extra-duration');
    expect(ops).toContain('emergencyRecovery: b.emergencyRecovery ?? null');
  });

  it('doctor regrouping: preview warning, notify new time required', () => {
    expect(commerce).toContain("@Post(':id/emergency-regroup')");
    expect(commerce).toContain('regroupEmergencyPatients');
    expect(commerce).toContain('regroupPlan({');
    expect(commerce).toContain('لازم تختار إشعار المرضى بمواعيدهم الجديدة');
    expect(commerce).toContain('موعدك الجديد يوم');
    expect(commerce).toContain('notifyPatients === true');
    expect(frontend).toContain('تجميع مرضى ساعة في ساعة تانية');
    expect(frontend).toContain('ra-regroup-notify');
    expect(frontend).toContain('confirmEmergencyRegroup');
  });

  it('migration additive with RLS re-asserted', () => {
    expect(migration).toContain('"emergencyRecovery" jsonb');
    expect(migration).toContain('"emergencyExtraSlots" jsonb');
    expect(migration).toContain('ENABLE ROW LEVEL SECURITY');
  });
});
