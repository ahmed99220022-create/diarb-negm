// D24-08 / D24-09 regeneration check over 805c687d (2026-12-24).
// D24-08 (wallet proof JS trim vs SQL BTRIM split): the proof-
// evidence helper and its BTRIM SQL do not exist in this base —
// every proof gate keys on proofSubmittedAt alone, so a tab-only
// legacy field cannot split spend vs confirm here. Pins below
// fail if a trim/BTRIM proof-evidence path is introduced without
// aligning both sides.
// D24-09 (vacuous claimAwaitingSlot door-pin): the collection-
// accrual lock + its spec do not exist in this base either; pin
// the actual slot-lock adjacency that does exist so the claim
// path lock cannot silently move.
import { readFileSync } from 'fs';
import { join } from 'path';

const commerce = readFileSync(
  join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf8',
);

describe('D24-08 wallet proof: no trim/BTRIM evidence split in base', () => {
  it('proof gates key on proofSubmittedAt only', () => {
    expect(commerce).not.toContain('receiptNumber?.trim() ||');
    expect(commerce).not.toContain('payoutMethod?.trim()');
    expect(commerce).not.toMatch(/BTRIM\([^)]*proof/i);
    expect(commerce).toContain('return r.proofSubmittedAt');
    expect(commerce).toContain('if (!r.proofSubmittedAt)');
  });
});

describe('D24-09 claimAwaitingSlot lock adjacency (non-vacuous pin)', () => {
  it('advisory slot locks precede the claim callback inside the tx', () => {
    const at = commerce.indexOf('private async claimAwaitingSlot<');
    expect(at).toBeGreaterThan(-1);
    const body = commerce.slice(at, at + 1400);
    const lockAt = body.indexOf('pg_advisory_xact_lock');
    const claimAt = body.indexOf('return claim(tx);');
    expect(lockAt).toBeGreaterThan(-1);
    expect(claimAt).toBeGreaterThan(lockAt);
    expect(body).toContain('assertAwaitingBookingSlotStillFree');
    // callers pass the tx callback explicitly (not a bare name pin)
    expect(commerce).toContain('this.claimAwaitingSlot(b, crVendor, (tx) =>');
  });
});
