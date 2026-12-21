// Adv5 auth/team + uploads/assistant fixes (2026-12-21) — targeted
// negative tests for the pure/small units; service flows are covered
// by the neighbouring suites updated in the same commit.
import { customRoleWhere } from './auth/auth.module';
import {
  readRefreshCookie,
  serializeRefreshCookie,
  clearRefreshCookie,
} from './auth/session-policy';
import {
  redactForAudit,
  validateActionDef,
  ACTION_DEFS,
} from './action-registry/action-registry';
import { sanitizeImageBytes } from './image-sanitize';
import { ProductImportRateGuard } from './import-rate.guard';

describe('adv5 P2-1 customRoleWhere', () => {
  it('UUID by id, legacy name by name (never uuid cast)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(customRoleWhere(id)).toEqual({ id });
    expect(customRoleWhere('role-accountant')).toEqual({
      name: 'role-accountant',
    });
  });
});

describe('adv5 P2-10d __Host- refresh cookie', () => {
  it('secure cookie is __Host- Path=/; reader prefers it over planted legacy', () => {
    const c = serializeRefreshCookie('tok', { NODE_ENV: 'production' });
    expect(c.startsWith('__Host-dn_refresh=tok')).toBe(true);
    expect(c).toContain('Path=/;');
    expect(c).toContain('Secure');
    expect(
      readRefreshCookie('dn_refresh=planted; __Host-dn_refresh=real'),
    ).toBe('real');
    expect(readRefreshCookie('dn_refresh=legacy')).toBe('legacy');
    expect(clearRefreshCookie({ NODE_ENV: 'production' })).toHaveLength(2);
  });
});

describe('adv5 uploads P2-2/P2-3 redact + assistant invariant', () => {
  it('redact caps depth/string and survives cycles', () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    const out = redactForAudit(cyc) as Record<string, unknown>;
    expect(out.self).toBe('[circular]');
    const long = redactForAudit({ x: 'a'.repeat(9000) }) as { x: string };
    expect(long.x.length).toBeLessThan(9000);
  });
  it('owner-only + assistant execute is invalid; provider.status propose-only', () => {
    const def = ACTION_DEFS.find((d) => d.id === 'provider.status')!;
    expect(def.assistant).toBe('propose-only');
    expect(() => validateActionDef({ ...def, assistant: 'execute' })).toThrow(
      /owner-only/,
    );
  });
});

function jpegWithApp0Thumb(): Buffer {
  // SOI, APP0 JFIF with 1x1 thumbnail (3 bytes), SOF0 1x1, SOS, entropy, EOI
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0, 0x00, 0x13]),
    Buffer.from('JFIF\0', 'ascii'),
    Buffer.from([1, 1, 0, 0, 1, 0, 1, 1, 1]),
    Buffer.from([9, 9, 9]),
  ]);
  const sof = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 8, 0, 1, 0, 1, 1, 1, 0x11, 0,
  ]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0,
    sof,
    sos,
    Buffer.from([0x00, 0xff, 0xd9]),
  ]);
}
function webpChunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(kind, 0, 'ascii');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([
    head,
    data,
    data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0),
  ]);
}
function webp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(4 + body.length, 4);
  head.write('WEBP', 8, 'ascii');
  return Buffer.concat([head, body]);
}
const vp8x = () => {
  const d = Buffer.alloc(10);
  d[0] = 0x20 | 0x08 | 0x04; // ICC+EXIF+XMP flags
  return webpChunk('VP8X', d);
};
const vp8l = () => {
  const d = Buffer.alloc(5);
  d[0] = 0x2f;
  return webpChunk('VP8L', d);
};

describe('adv5 uploads P2-4 image sanitize', () => {
  it('JPEG APP0 thumbnail stripped', () => {
    const clean = sanitizeImageBytes(jpegWithApp0Thumb());
    expect(clean).not.toBeNull();
    expect(clean!.includes(Buffer.from([9, 9, 9]))).toBe(false);
    expect(clean!.toString('ascii')).toContain('JFIF');
  });
  it('WebP ICCP dropped + flags cleared; animated rejected', () => {
    const clean = sanitizeImageBytes(
      webp([vp8x(), webpChunk('ICCP', Buffer.from('profiledata')), vp8l()]),
    );
    expect(clean).not.toBeNull();
    expect(clean!.toString('ascii')).not.toContain('ICCP');
    expect(clean![20] & 0x3e).toBe(0);
    expect(
      sanitizeImageBytes(webp([vp8x(), webpChunk('ANMF', Buffer.alloc(16))])),
    ).toBeNull();
  });
});

describe('adv5 uploads P2-7 import rate guard (pre-multer)', () => {
  it('allows 20/hour then 429s', async () => {
    const guard = new ProductImportRateGuard();
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({ user: { id: 'adv5-import-user' } }),
      }),
    } as never;
    for (let i = 0; i < 20; i++)
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    await expect(guard.canActivate(ctx)).rejects.toThrow(/استوردت/);
  });
});
