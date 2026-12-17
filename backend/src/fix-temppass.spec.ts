// fix-temppass unit tests — D10 temp-password shape/safety + D1 gate helper.
//
// D10: the temp alphabet (base64url) must be login-safe — every character
// the generator can emit has to survive display, copy, and bcrypt
// comparison unchanged. This pins the exact shape and the hash round-trip,
// including the confusable-prone `-` and `_` characters.
// D1: the orders/bookings read-all gate must accept a matrix-role employee
// (active Employee record, no customRoleId) — the helper below is what the
// gate consults. A plain customer has no Employee record, so the customer
// base (which carries orders.view) still cannot read all rows.
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import type { DataSource } from 'typeorm';
import { hasActiveEmployeeRecord } from './rbac';

function makeTempPassword(): string {
  // Same expression as AdminService/ OpsService.makeTempPassword.
  return `Diarb-Temp-${crypto.randomBytes(6).toString('base64url')}`;
}

jest.setTimeout(60000);
describe('D10 temp password shape + bcrypt round-trip', () => {
  it('generated temps match the pinned shape', () => {
    for (let i = 0; i < 50; i++) {
      expect(makeTempPassword()).toMatch(/^Diarb-Temp-[A-Za-z0-9_-]{8}$/);
    }
  });

  it('generated temps are unique across a batch', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) seen.add(makeTempPassword());
    expect(seen.size).toBe(50);
  });

  it('every generated temp verifies against its own bcrypt hash', async () => {
    for (let i = 0; i < 10; i++) {
      const temp = makeTempPassword();
      const hash = await bcrypt.hash(temp, 10);
      expect(await bcrypt.compare(temp, hash)).toBe(true);
    }
  });

  it('temps containing - and _ verify (the base64url punctuation)', async () => {
    const tricky = [
      'Diarb-Temp-Ab-12_cd',
      'Diarb-Temp-________',
      'Diarb-Temp--------',
      'Diarb-Temp-aB1_-xY9',
    ];
    for (const temp of tricky) {
      const hash = await bcrypt.hash(temp, 10);
      expect(await bcrypt.compare(temp, hash)).toBe(true);
      // A temp with one punctuation character swapped must NOT verify —
      // the comparison is exact, so a misread `-`/`_` fails loudly.
      const swapped = temp.replace('-', '_');
      if (swapped !== temp)
        expect(await bcrypt.compare(swapped, hash)).toBe(false);
    }
  });
});

function stubDs(empRow: { accountStatus: string } | null) {
  const repo = { findOne: jest.fn().mockResolvedValue(empRow) };
  return {
    getRepository: jest.fn(() => repo),
  } as unknown as DataSource;
}

describe('D1 hasActiveEmployeeRecord gate helper', () => {
  it('active employee record -> true', async () => {
    await expect(
      hasActiveEmployeeRecord(stubDs({ accountStatus: 'active' }), 'u1'),
    ).resolves.toBe(true);
  });

  it('suspended employee record -> false (suspension must close the read-all gate)', async () => {
    await expect(
      hasActiveEmployeeRecord(stubDs({ accountStatus: 'suspended' }), 'u1'),
    ).resolves.toBe(false);
  });

  it('terminated employee record -> false', async () => {
    await expect(
      hasActiveEmployeeRecord(stubDs({ accountStatus: 'terminated' }), 'u1'),
    ).resolves.toBe(false);
  });

  it('no employee record (plain customer) -> false', async () => {
    await expect(hasActiveEmployeeRecord(stubDs(null), 'u1')).resolves.toBe(
      false,
    );
  });
});
