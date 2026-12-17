// Phase3 Team B adversarial (candidate 8b01643): signer-oracle
// canonicalization. A sensitive storage URL planted in a writable
// receipt/proof field must never be re-signed for another user —
// including the `document/` kind (verification docs) and encoded /
// double-slash path forms the storage layer may normalize.
import {
  isOwnSensitivePhotoUrl,
  sensitivePhotoOwnerId,
} from './product-contract';
import { rewriteSensitivePhotoUrls } from './uploads/uploads.module';
import { isPrivateOrReservedIp, resolvePublicHost } from './ssrf-guard';

const ATTACKER = '11111111-1111-4111-8111-111111111111';
const VICTIM = '22222222-2222-4222-8222-222222222222';
const FILE = '33333333-3333-4333-8333-333333333333.jpg';
const base = 'https://proj.supabase.co/storage/v1/object/photos-private';

describe('phase3-team-b: sensitive-photo signer oracle', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'phase3-team-b-test-secret';
  });

  it('document/ kind is owner-checked like rx/receipt', () => {
    expect(sensitivePhotoOwnerId(`${base}/document/${VICTIM}/${FILE}`)).toBe(
      VICTIM,
    );
    expect(
      isOwnSensitivePhotoUrl(`${base}/document/${VICTIM}/${FILE}`, ATTACKER),
    ).toBe(false);
    expect(
      isOwnSensitivePhotoUrl(`${base}/document/${ATTACKER}/${FILE}`, ATTACKER),
    ).toBe(true);
  });

  it('encoded / empty owner segments fail closed', () => {
    const enc = `${base}/receipt/%32${VICTIM.slice(1)}/${FILE}`; // %32 = '2'
    expect(isOwnSensitivePhotoUrl(enc, ATTACKER)).toBe(false);
    expect(
      isOwnSensitivePhotoUrl(`${base}/receipt//${VICTIM}/${FILE}`, ATTACKER),
    ).toBe(false);
    expect(isOwnSensitivePhotoUrl(`${base}/receipt/./${FILE}`, ATTACKER)).toBe(
      false,
    );
  });

  it('signer refuses non-canonical sensitive paths even in a sensitive field', () => {
    for (const p of [
      `receipt//${VICTIM}/${FILE}`,
      `receipt/%32${VICTIM.slice(1)}/${FILE}`,
      `document/${VICTIM}/../${FILE}`,
      `receipt/${VICTIM}/sub/${FILE}`,
    ]) {
      const out = rewriteSensitivePhotoUrls(
        { receiptPhotoUrl: `${base}/${p}` },
        'https://api.example.com',
        new WeakSet(),
        true,
        { userId: ATTACKER },
      ) as { receiptPhotoUrl: string };
      expect(out.receiptPhotoUrl).toBe('');
    }
  });

  it('signer still signs a canonical own receipt in a sensitive field', () => {
    const out = rewriteSensitivePhotoUrls(
      { receiptPhotoUrl: `${base}/receipt/${ATTACKER}/${FILE}` },
      'https://api.example.com',
      new WeakSet(),
      true,
      { userId: ATTACKER },
    ) as { receiptPhotoUrl: string };
    expect(out.receiptPhotoUrl).toContain('/uploads/private/receipt/');
    expect(out.receiptPhotoUrl).toContain('sig=');
  });
});

describe('phase3-team-b: SSRF guard spot checks', () => {
  it('reserved ranges blocked incl. metadata/CGNAT/mapped-v6', () => {
    for (const ip of [
      '169.254.169.254',
      '100.64.1.1',
      '::ffff:127.0.0.1',
      '0.0.0.0',
      '198.18.0.1',
      'fd00::1',
      'fe80::1',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
  });
  it('numeric/hex host forms and localhost rejected without DNS', async () => {
    await expect(resolvePublicHost('2130706433')).rejects.toThrow();
    await expect(resolvePublicHost('0x7f000001')).rejects.toThrow();
    await expect(resolvePublicHost('localhost')).rejects.toThrow();
    await expect(resolvePublicHost('x.local')).rejects.toThrow();
  });
  it('mixed public+private DNS answers rejected (rebinding set)', async () => {
    await expect(
      resolvePublicHost('evil.example.com', {
        lookupFn: () =>
          Promise.resolve([
            { address: '8.8.8.8', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ]),
      }),
    ).rejects.toThrow();
  });
});
