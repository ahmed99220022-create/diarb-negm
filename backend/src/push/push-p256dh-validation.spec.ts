// Dynamic-mutations run5 regression (41e588c9): an off-curve p256dh
// was accepted at subscribe time (201 + DB row) and every later send
// failed silently in the background («Public key is not valid for
// specified curve»). isValidPushKeys must accept only a canonical
// base64url/base64 spelling of a 65-byte uncompressed P-256 point ON
// the curve plus a 16-byte auth secret (RFC 8291), and subscribe()
// must refuse anything else with 400 before touching the repo.
// Synthetic keys only; no network, no DB, no real VAPID material.
import { createECDH, randomBytes } from 'crypto';
import { isValidPushKeys, PushService } from './push.module';

function ecPoint(privateByte: number): Buffer {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(
    Buffer.concat([Buffer.alloc(31), Buffer.from([privateByte])]),
  );
  return ecdh.getPublicKey(); // 65-byte uncompressed point
}

const VALID_PUB = ecPoint(1); // P-256 generator point G
const VALID_P256DH = VALID_PUB.toString('base64url');
const VALID_AUTH = Buffer.from('0123456789abcdef').toString('base64url');

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

describe('isValidPushKeys (run5 p256dh on-curve regression)', () => {
  it('accepts a real generated P-256 key + 16-byte auth', () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    expect(
      isValidPushKeys(b64url(ecdh.getPublicKey()), b64url(randomBytes(16))),
    ).toBe(true);
    expect(isValidPushKeys(VALID_P256DH, VALID_AUTH)).toBe(true);
    expect(isValidPushKeys(b64url(ecPoint(2)), VALID_AUTH)).toBe(true);
  });

  it('accepts padded and standard-base64 spellings of the same key', () => {
    expect(isValidPushKeys(`${VALID_P256DH}=`, VALID_AUTH)).toBe(true);
    expect(isValidPushKeys(VALID_PUB.toString('base64'), VALID_AUTH)).toBe(
      true,
    );
    expect(isValidPushKeys(VALID_P256DH, `${VALID_AUTH}==`)).toBe(true);
  });

  it('rejects an off-curve point (one flipped y bit)', () => {
    const off = Buffer.from(VALID_PUB);
    off[64] ^= 0x01;
    expect(isValidPushKeys(b64url(off), VALID_AUTH)).toBe(false);
  });

  it('rejects a random 65-byte 0x04-prefixed blob', () => {
    const blob = Buffer.concat([Buffer.from([0x04]), randomBytes(64)]);
    expect(isValidPushKeys(b64url(blob), VALID_AUTH)).toBe(false);
  });

  it('rejects x=y=0 and coordinates at/above the field prime', () => {
    const zero = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]);
    expect(isValidPushKeys(b64url(zero), VALID_AUTH)).toBe(false);
    const max = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xff)]);
    expect(isValidPushKeys(b64url(max), VALID_AUTH)).toBe(false);
  });

  it('rejects the point at infinity and compressed points', () => {
    // SEC1 infinity is the single byte 0x00; a 65-byte 0x04 form of it
    // does not exist, and 33-byte compressed points are not RFC 8291.
    expect(isValidPushKeys(b64url(Buffer.from([0x00])), VALID_AUTH)).toBe(
      false,
    );
    const compressed = Buffer.concat([
      Buffer.from([0x02]),
      VALID_PUB.subarray(1, 33),
    ]);
    expect(isValidPushKeys(b64url(compressed), VALID_AUTH)).toBe(false);
  });

  it('rejects wrong lengths and wrong prefix', () => {
    expect(isValidPushKeys(b64url(VALID_PUB.subarray(0, 64)), VALID_AUTH)).toBe(
      false,
    );
    expect(
      isValidPushKeys(
        b64url(Buffer.concat([VALID_PUB, Buffer.from([0])])),
        VALID_AUTH,
      ),
    ).toBe(false);
    const badPrefix = Buffer.from(VALID_PUB);
    badPrefix[0] = 0x05;
    expect(isValidPushKeys(b64url(badPrefix), VALID_AUTH)).toBe(false);
    // The truncated fixture the old specs subscribed with (41 bytes).
    expect(
      isValidPushKeys(
        'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbz-8s5X73g',
        VALID_AUTH,
      ),
    ).toBe(false);
    expect(isValidPushKeys('', VALID_AUTH)).toBe(false);
  });

  it('rejects non-canonical base64 spellings Buffer would ignore', () => {
    // Buffer.from(..., 'base64url') silently drops these characters,
    // so without the canonical check they decoded to the valid key,
    // were stored verbatim and could fail again at send time.
    expect(isValidPushKeys(`${VALID_P256DH}!!!`, VALID_AUTH)).toBe(false);
    expect(isValidPushKeys(`${VALID_P256DH} `, VALID_AUTH)).toBe(false);
    expect(
      isValidPushKeys(
        `${VALID_P256DH.slice(0, 10)}\n${VALID_P256DH.slice(10)}`,
        VALID_AUTH,
      ),
    ).toBe(false);
    expect(isValidPushKeys(VALID_P256DH, `${VALID_AUTH}!!!`)).toBe(false);
    // Non-canonical trailing bits: same decoded bytes, wrong spelling.
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = VALID_P256DH[VALID_P256DH.length - 1];
    const flipped =
      VALID_P256DH.slice(0, -1) + alphabet[alphabet.indexOf(last) ^ 0x01];
    expect(Buffer.from(flipped, 'base64url').equals(VALID_PUB)).toBe(true);
    expect(isValidPushKeys(flipped, VALID_AUTH)).toBe(false);
  });

  it('rejects auth secrets that are not exactly 16 bytes', () => {
    expect(isValidPushKeys(VALID_P256DH, b64url(randomBytes(15)))).toBe(false);
    expect(isValidPushKeys(VALID_P256DH, b64url(randomBytes(17)))).toBe(false);
    expect(isValidPushKeys(VALID_P256DH, '')).toBe(false);
    expect(isValidPushKeys(VALID_P256DH, 'not!base64url!')).toBe(false);
  });
});

describe('PushService.subscribe p256dh gate (run5 regression)', () => {
  const OLD_ENV = { ...process.env };
  const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/p256dh-spec-1';

  beforeEach(() => {
    // Presence is all requireConfigured() checks; nothing is sent.
    process.env.VAPID_PUBLIC_KEY = VALID_P256DH;
    process.env.VAPID_PRIVATE_KEY = 'synthetic-test-only';
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  function service() {
    const repo = {
      findOne: jest.fn(() => Promise.resolve(null)),
      find: jest.fn(() => Promise.resolve([])),
      create: jest.fn((dto: Record<string, unknown>) => ({
        id: 'new-id',
        ...dto,
      })),
      save: jest.fn((row: Record<string, unknown>) => Promise.resolve(row)),
      delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    return { svc: new PushService(repo as never), repo };
  }

  it('refuses an off-curve p256dh with 400 and stores nothing', async () => {
    const off = Buffer.from(VALID_PUB);
    off[64] ^= 0x01;
    const { svc, repo } = service();
    await expect(
      svc.subscribe('u1', {
        endpoint: ENDPOINT,
        keys: { p256dh: b64url(off), auth: VALID_AUTH },
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('refuses a garbage-suffixed valid key with 400', async () => {
    const { svc, repo } = service();
    await expect(
      svc.subscribe('u1', {
        endpoint: ENDPOINT,
        keys: { p256dh: `${VALID_P256DH}!!!`, auth: VALID_AUTH },
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('accepts a valid on-curve key (201 path: subscribed, row saved)', async () => {
    const { svc, repo } = service();
    const res = await svc.subscribe('u1', {
      endpoint: ENDPOINT,
      keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
    });
    expect(res).toEqual({
      subscribed: true,
      endpoint: ENDPOINT,
      updated: false,
    });
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        endpoint: ENDPOINT,
        p256dh: VALID_P256DH,
        auth: VALID_AUTH,
      }),
    );
  });
});
