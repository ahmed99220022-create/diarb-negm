import {
  earnPoints,
  pointsBalance,
  pointsEnabled,
  redeemEntry,
} from './points-ledger';
import * as fs from 'fs';
import * as path from 'path';
describe('points ledger foundation (hidden, OFF)', () => {
  it('OFF by default: no earn, no redeem, not enabled', () => {
    expect(pointsEnabled(undefined)).toBe(false);
    expect(pointsEnabled({ visible: false, earnPer100: 10 })).toBe(false);
    expect(earnPoints(1000, { visible: false, earnPer100: 10 })).toBe(0);
    expect(
      redeemEntry(1000, 500, { visible: false, redeemMin: 100, redeemRate: 5 }),
    ).toBeNull();
  });
  it('when owner enables: earn from actually paid, balance is sum, redeem bounded', () => {
    const c = { visible: true, earnPer100: 10, redeemRate: 5, redeemMin: 100 };
    expect(earnPoints(250, c)).toBe(25);
    expect(
      pointsBalance([{ points: 25 }, { points: -10 }, { points: 5 }]),
    ).toBe(20);
    expect(redeemEntry(500, 300, c)).toEqual({ points: -300, egp: 15 });
    expect(redeemEntry(500, 50, c)).toBeNull();
    expect(redeemEntry(200, 300, c)).toBeNull();
  });
  it('entity + migration: RLS in creating migration, append-only unique idempotency', () => {
    const mig = fs.readFileSync(
      path.join(__dirname, '../migrations/points-ledger.sql'),
      'utf8',
    );
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    expect(mig).toContain('points_ledger_entries');
    expect(mig).toMatch(/idempotencyKey" varchar NOT NULL UNIQUE/);
    const ent = fs.readFileSync(path.join(__dirname, 'entities.ts'), 'utf8');
    expect(ent).toContain('PointsLedgerEntry');
  });
});
