// Stage6 independent security audit (2026-12-22) — merge-union defect.
// The stage6 union kept TWO exported definitions of isValidPushKeys
// in push.module.ts: the mutations5 on-curve check and the older
// shape-only check. Duplicate exported function = tsc error, and
// under a transpiler the LAST (weaker, shape-only) body wins, so an
// off-curve p256dh was accepted again. Pinned here: one definition,
// on-curve accepted, off-curve rejected.
import * as fs from 'fs';
import * as path from 'path';
import { generateKeyPairSync } from 'crypto';
import { isValidPushKeys } from './push/push.module';

const AUTH_16 = Buffer.alloc(16, 7).toString('base64url');

function onCurveP256dh(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as {
    x: string;
    y: string;
  };
  return Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
}

function offCurveP256dh(): string {
  // 65-byte uncompressed shape (0x04 || x=1 || y=1) but NOT on P-256:
  // the shape-only definition accepted this; the on-curve one must not.
  const x = Buffer.alloc(32);
  x[31] = 1;
  const y = Buffer.alloc(32);
  y[31] = 1;
  return Buffer.concat([Buffer.from([0x04]), x, y]).toString('base64url');
}

describe('stage6 security audit: isValidPushKeys single on-curve definition', () => {
  it('exactly one exported definition in push.module.ts', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'push', 'push.module.ts'),
      'utf8',
    );
    const defs = src.match(/^export function isValidPushKeys/gm) ?? [];
    expect(defs).toHaveLength(1);
  });

  it('accepts a real on-curve P-256 point + 16-byte auth', () => {
    expect(isValidPushKeys(onCurveP256dh(), AUTH_16)).toBe(true);
  });

  it('rejects an off-curve point with valid shape', () => {
    expect(isValidPushKeys(offCurveP256dh(), AUTH_16)).toBe(false);
  });

  it('rejects wrong auth length and malformed keys', () => {
    expect(
      isValidPushKeys(onCurveP256dh(), Buffer.alloc(15).toString('base64url')),
    ).toBe(false);
    expect(isValidPushKeys('short', AUTH_16)).toBe(false);
    expect(isValidPushKeys(onCurveP256dh(), 'short')).toBe(false);
  });
});
