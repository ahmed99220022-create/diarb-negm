// Coverage-seed fixes (2026-12-21): P0 demo deletion guards +
// seed/reset/offline/SSE/scheduler hardening — unit/source checks.
import * as fs from 'fs';
import * as path from 'path';
import { isDemoPhone } from './reset-spare';
import { seedHealEnabled } from './env-bool';
import { redactLogString } from './observability';
import { RealtimeService } from './push/push.module';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const readRoot = (rel: string) =>
  fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

describe('coverage-seed S5/R1 demo phone range', () => {
  it('recognises only the reserved range', () => {
    expect(isDemoPhone('01500000001')).toBe(true);
    expect(isDemoPhone('01500000099')).toBe(true);
    expect(isDemoPhone('+201500000001')).toBe(true);
    expect(isDemoPhone('01500000100')).toBe(false);
    expect(isDemoPhone('01000000000')).toBe(false);
    expect(isDemoPhone(null)).toBe(false);
  });
  it('registration rejects the demo range on both paths', () => {
    const auth = read('auth/auth.module.ts');
    expect(auth.match(/isDemoPhone\(phone\)/g)?.length).toBeGreaterThanOrEqual(
      2,
    );
  });
});

describe('coverage-seed S1/S2 seed gating', () => {
  it('SEED defaults off, explicit true only', () => {
    expect(seedHealEnabled({})).toBe(false);
    expect(seedHealEnabled({ SEED: 'false' })).toBe(false);
    expect(seedHealEnabled({ SEED: 'true' })).toBe(true);
    expect(seedHealEnabled({ SEED: 'typo' })).toBe(false);
  });
  it('main defaults SEED off and prod gate refuses SEED=true', () => {
    expect(read('main.ts')).toContain("opsBool(process.env, 'SEED', false)");
    expect(read('prod-env.ts')).toContain(
      'SEED=true is forbidden in production',
    );
    expect(readRoot('backend/.env.example')).toContain('SEED=false');
  });
  it('boot heals are gated inside their services (lazy paths too)', () => {
    for (const f of [
      'catalog/catalog.module.ts',
      'jobs/jobs.module.ts',
      'coupons/coupons.module.ts',
      'people/people.module.ts',
    ])
      expect(read(f)).toContain('seedHealEnabled()');
  });
});

describe('coverage-seed S3 secrets', () => {
  it('generatedPasswords never survive log redaction', () => {
    const out = redactLogString(
      JSON.stringify({
        generatedPasswords: { owner: 'abc123secret', default: 'def456secret' },
      }),
    );
    expect(out).not.toContain('abc123secret');
    expect(out).not.toContain('def456secret');
  });
  it('seed enforces password strength and redacts by default', () => {
    const seed = read('seed.ts');
    expect(seed).toContain('at least 12 characters');
    expect(seed).toContain('generatedPasswordsRedacted');
    expect(seed).toContain('SEED_COMPLETED_KEY');
    expect(seed).toContain('owner_password_env_fingerprint');
  });
});

describe('coverage-seed P0/R2/R3/R4/R6 reset guards (source)', () => {
  const reset = read('reset/reset.module.ts');
  it('demoSeed is platform-owner only, not delegable', () => {
    expect(reset).toContain(
      'await assertDestructiveOwnerOnly(this.ds, admin);\n    // Tier-1 step-up',
    );
    expect(reset).not.toContain("assertOwner(admin, 'admin.seed_demo')");
  });
  it('demo clear requires isDemo + ownerId, customers only if isDemo', () => {
    expect(reset).toContain('ownerId, isDemo: true');
    expect(reset).toContain('if (!cust?.isDemo) continue;');
    expect(reset).toContain('"isDemo" = true');
    expect(reset).toContain('createdById: ownerId,');
    expect(reset).toContain('isDemo: true,');
  });
  it('backup gate + write freeze + replay fail-closed + complete plan', () => {
    expect(reset).toContain('RESET_BACKUP_REQUIRED');
    expect(reset).toContain('beginRestoreWriteGate()');
    expect(reset).toContain('RESET_REPLAY_UNVERIFIABLE');
    for (const fam of [
      'commissionStatements',
      'coupons',
      'bookingWaitlist',
      'authSessions',
      'cardGatewayRefunds',
      'recurringOrders',
      'pointsLedger',
    ])
      expect(reset).toContain(fam);
    expect(reset).toContain('isPlatformOwnerIdentity(u)');
  });
});

describe('coverage-seed O1/O4 offline (source)', () => {
  const fe = readRoot('frontend/index.html');
  it('intent replacement removed, confirmation expires, sync stops on network failure', () => {
    expect(fe).toContain('NEVER replace a same-intent entry');
    expect(fe).not.toContain('اتبدلت بالنسخة المعدّلة');
    expect(fe).toContain('confirmation expires after 1h');
    expect(fe).toContain('networkDown = true');
    expect(fe).toContain('sse buffer overflow');
    expect(fe).toContain('70s of silence');
  });
  it('service worker only caches the shell document', () => {
    expect(readRoot('frontend/sw.js')).toContain('isShellDoc');
  });
});

describe('coverage-seed E2/E3 realtime', () => {
  it('tag ids are stripped and replay ring serves Last-Event-ID', async () => {
    const svc = new RealtimeService(undefined);
    const seen: unknown[] = [];
    const sub = svc.stream('u1', {}).subscribe((m) => seen.push(m));
    svc.emit('u1', {
      kind: 'notification',
      tag: 'order-123e4567-e89b-12d3-a456-426614174000',
      at: 1,
    });
    // Depths P2-5: initial ping is queued first; seq seeds from
    // epoch seconds (not 1) so evicted counters stay ahead.
    const first = seen.find(
      (m) => (m as { data?: { tag?: string } }).data?.tag,
    ) as { data: { tag: string }; id?: string };
    expect(first.data.tag).toBe('order');
    const seq = Number(first.id);
    expect(seq).toBeGreaterThan(1_000_000_000);
    sub.unsubscribe();
    svc.emit('u1', { kind: 'notification', tag: 'booking-9', at: 2 });
    const replayed: unknown[] = [];
    const sub2 = svc
      .stream('u1', { lastEventId: seq })
      .subscribe((m) => replayed.push(m));
    await new Promise((r) => setTimeout(r, 20));
    const replayEvents = replayed.filter(
      (m) => (m as { data?: { tag?: string } }).data?.tag,
    );
    expect(replayEvents.length).toBe(1);
    expect((replayEvents[0] as { id?: string }).id).toBe(String(seq + 1));
    sub2.unsubscribe();
    svc.onModuleDestroy();
  });
});

describe('coverage-seed C1-C4 scheduler (source)', () => {
  it('sweeps are bounded and scheduler honours the write gate', () => {
    const commerce = read('commerce/commerce.module.ts');
    expect(commerce).toContain("emergencyRecovery\"->>'status' = 'waitlisted'");
    expect(commerce).toContain('LIMIT 500');
    const sched = read('people/subscription-scheduler.service.ts');
    expect(sched).toContain('restoreWriteGateActive()');
    expect(sched).toContain('lock-slot wait timed out');
    expect(sched).toContain('async drain(');
    expect(read('auth/auth.module.ts')).toContain(
      'DELETE FROM otp_codes WHERE id IN',
    );
  });
});
