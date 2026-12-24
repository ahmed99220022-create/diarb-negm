// Audit-api-edge (deep audit 2026-12-13) — exploit + regression
// tests for H1/H2/M1–M5 and the cheap LOW items. Each describe
// names the finding it pins.
import * as http from 'http';
import { createHmac } from 'crypto';
import { deflateRawSync, crc32 } from 'zlib';
import { of } from 'rxjs';
import {
  PrivatePhotoInterceptor,
  UploadsService,
  rewriteSensitivePhotoUrls,
  signedPhotoBaseUrl,
  sniffImageDimensions,
  imageDimensionsSafe,
  PRIVATE_PHOTO_BUCKET,
  PHOTO_BUCKET,
} from './uploads/uploads.module';
import {
  isSafePublicImageUrl,
  isOwnSensitivePhotoUrl,
} from './product-contract';
import {
  parseXlsx,
  parseCsv,
  buildProductTemplateXlsx,
  ProductImportFileError,
} from './catalog/product-excel';
import { CatalogService } from './catalog/catalog.module';
import {
  isPrivateOrReservedIp,
  resolvePublicHost,
  fetchPinnedPublicUrl,
  SsrfBlockedError,
} from './ssrf-guard';
import { fetchReceiptPhotoBytes } from './receipt-antifraud';
import {
  isPrivateOrReservedIpLiteral,
  normalizeBackendBaseUrl,
} from './hosting/hosting-metrics';
import {
  FixedWindowLimiter,
  globalRateLimitMiddleware,
  normalizePathForRateLimit,
  rateLimitMapAdmits,
} from './rate-limit-window';
import { securityHeadersMiddleware } from './security-headers';
import { allowedCorsOrigins } from './cors';
import { assertProductionConfig } from './prod-env';
import { WhatsappService } from './whatsapp/whatsapp.module';
import type { AddressInfo } from 'net';
import type { ExecutionContext } from '@nestjs/common';

const STORED_RX =
  'https://ref.supabase.co/storage/v1/object/photos-private/rx/victim-1/abc.jpg';
const STORED_RECEIPT =
  'https://ref.supabase.co/storage/v1/object/photos-private/receipt/customer-1/def.jpg';

describe('H1 private-photo signer oracle', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.JWT_SECRET = 'x'.repeat(40);
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  type SignedOut = {
    receiptPhotoUrl: string;
    data: { receiptPhotoUrl: string };
    rxImageDataUrl: string;
  };
  function runInterceptor(
    req: Record<string, unknown>,
    data: unknown,
  ): Promise<SignedOut> {
    const interceptor = new PrivatePhotoInterceptor();
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return new Promise<SignedOut>((resolve) => {
      interceptor
        .intercept(ctx, { handle: () => of(data) })
        .subscribe((v) => resolve(v as SignedOut));
    });
  }

  it('EXPLOIT: fake Authorization header on a public route signs nothing', async () => {
    const out = await runInterceptor(
      {
        method: 'GET',
        path: '/vendors',
        headers: { authorization: 'Bearer fake', host: 'api.example.com' },
      },
      [{ nameAr: 'محل', imageUrl: STORED_RX, description: STORED_RX }],
    );
    expect(JSON.stringify(out)).not.toContain('sig=');
    expect(JSON.stringify(out)).not.toContain('photos-private');
  });

  it('EXPLOIT: verified attacker + planted victim URL in vendor fields signs nothing', async () => {
    const out = await runInterceptor(
      {
        method: 'GET',
        path: '/vendors',
        user: { id: 'attacker' },
        headers: { authorization: 'Bearer real', host: 'api.example.com' },
      },
      [
        {
          imageUrl: STORED_RX,
          description: `x ${STORED_RECEIPT}`,
          nameAr: STORED_RX,
        },
      ],
    );
    expect(JSON.stringify(out)).not.toContain('sig=');
  });

  it('REGRESSION: authorized receipt/rx fields still sign for a verified user', async () => {
    const out = await runInterceptor(
      {
        method: 'GET',
        path: '/orders/1',
        user: { id: 'vendor-owner' },
        __dnStrictAuth: true,
        headers: { authorization: 'Bearer real', host: 'api.example.com' },
      },
      {
        receiptPhotoUrl: STORED_RECEIPT,
        data: { receiptPhotoUrl: STORED_RECEIPT },
        rxImageDataUrl: STORED_RX,
      },
    );
    expect(out.receiptPhotoUrl).toContain(
      '/uploads/private/receipt/customer-1/def.jpg?b=photos-private&exp=',
    );
    expect(out.data.receiptPhotoUrl).toContain('sig=');
    expect(out.rxImageDataUrl).toContain(
      '/uploads/private/rx/victim-1/abc.jpg',
    );
  });

  it("REGRESSION: the owner's own photo signs wherever it is echoed", () => {
    const out = rewriteSensitivePhotoUrls(
      { note: STORED_RX },
      'https://api.example.com',
      new WeakSet(),
      true,
      { userId: 'victim-1' },
    ) as { note: string };
    expect(out.note).toContain('sig=');
  });

  it('host-header injection cannot poison the signed base URL', () => {
    expect(
      signedPhotoBaseUrl(
        {
          headers: {
            host: 'evil.example.com@api.example.com',
            'x-forwarded-proto': 'https',
          },
        },
        {},
      ),
    ).toBe('');
    expect(
      signedPhotoBaseUrl(
        {
          headers: {
            host: 'api.example.com',
            'x-forwarded-proto': 'javascript',
          },
        },
        {},
      ),
    ).toBe('');
    // Configured / platform domains win over any Host header.
    expect(
      signedPhotoBaseUrl(
        { headers: { host: 'evil.example.com' } },
        {
          PUBLIC_API_URL: 'https://api.diarb.example/',
        },
      ),
    ).toBe('https://api.diarb.example');
    expect(
      signedPhotoBaseUrl(
        { headers: { host: 'evil.example.com' } },
        {
          RAILWAY_PUBLIC_DOMAIN: 'diarb-negm-production.up.railway.app',
        },
      ),
    ).toBe('https://diarb-negm-production.up.railway.app');
  });

  it('vendor/ad imageUrl validation rejects sensitive + non-https, keeps legit', () => {
    expect(isSafePublicImageUrl(STORED_RX)).toBe(false);
    expect(
      isSafePublicImageUrl(
        'https://ref.supabase.co/storage/v1/object/public/photos/receipt/u1/a.jpg',
      ),
    ).toBe(false);
    expect(isSafePublicImageUrl('http://example.com/x.jpg')).toBe(false);
    expect(isSafePublicImageUrl('javascript:alert(1)')).toBe(false);
    expect(
      isSafePublicImageUrl('https://images.unsplash.com/photo-1?w=640'),
    ).toBe(true);
    expect(
      isSafePublicImageUrl(
        'https://ref.supabase.co/storage/v1/object/public/photos/vendor/u1/a.jpg',
      ),
    ).toBe(true);
    expect(
      isSafePublicImageUrl(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC',
      ),
    ).toBe(true);
    // Planting via a user-writable sensitive field (receipt/proof/
    // document) is refused at write time unless it's your own upload.
    expect(isOwnSensitivePhotoUrl(STORED_RX, 'attacker')).toBe(false);
    expect(isOwnSensitivePhotoUrl(STORED_RX, 'victim-1')).toBe(true);
    expect(
      isOwnSensitivePhotoUrl('data:image/jpeg;base64,/9j/', 'attacker'),
    ).toBe(true);
    expect(
      isOwnSensitivePhotoUrl('https://example.com/receipt.jpg', 'attacker'),
    ).toBe(true);
    expect(isSafePublicImageUrl('')).toBe(true);
    expect(isSafePublicImageUrl(null)).toBe(true);
  });
});

/* ---------------- H2 Excel ---------------- */

function zipEntries(
  entries: Array<{ name: string; data: Buffer; declaredRawSize?: number }>,
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const comp = deflateRawSync(e.data);
    const declared = e.declaredRawSize ?? e.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(e.data), 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(e.data), 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const WORKBOOK = Buffer.from(
  '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets><sheet name="المنتجات" sheetId="1" r:id="rId1"/></sheets></workbook>',
);
const RELS = Buffer.from(
  '<?xml version="1.0"?><Relationships><Relationship Id="rId1" ' +
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
    'Target="worksheets/sheet1.xml"/></Relationships>',
);
const sheetWith = (inner: string) =>
  Buffer.from(
    `<?xml version="1.0"?><worksheet><sheetData>${inner}</sheetData></worksheet>`,
  );

describe('H2 Excel zip-bomb / grid-index DoS', () => {
  it('EXPLOIT: lying declared rawSize cannot inflate past the actual-bytes cap', () => {
    const bomb = zipEntries([
      { name: 'xl/workbook.xml', data: WORKBOOK },
      { name: 'xl/_rels/workbook.xml.rels', data: RELS },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.alloc(9 * 1024 * 1024, 0x41),
        declaredRawSize: 100,
      },
    ]);
    expect(() => parseXlsx(bomb)).toThrow(ProductImportFileError);
  });

  it('EXPLOIT: many unneeded entries are never inflated or retained', () => {
    const junk = Array.from({ length: 50 }, (_, i) => ({
      name: `xl/media/junk${i}.bin`,
      data: Buffer.alloc(1024 * 1024, 0x42),
      declaredRawSize: 10,
    }));
    const buf = zipEntries([
      { name: 'xl/workbook.xml', data: WORKBOOK },
      { name: 'xl/_rels/workbook.xml.rels', data: RELS },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: sheetWith(
          '<row r="1"><c r="A1" t="inlineStr"><is><t>اسم المنتج</t></is></c></row>',
        ),
      },
      ...junk,
    ]);
    const grid = parseXlsx(buf);
    expect(grid[0][0]).toBe('اسم المنتج');
  });

  it('EXPLOIT: attacker row index / column ref cannot allocate a huge grid', () => {
    const rowBomb = zipEntries([
      { name: 'xl/workbook.xml', data: WORKBOOK },
      { name: 'xl/_rels/workbook.xml.rels', data: RELS },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: sheetWith(
          '<row r="999999999"><c r="A999999999"><v>1</v></c></row>',
        ),
      },
    ]);
    expect(() => parseXlsx(rowBomb)).toThrow(ProductImportFileError);
    const colBomb = zipEntries([
      { name: 'xl/workbook.xml', data: WORKBOOK },
      { name: 'xl/_rels/workbook.xml.rels', data: RELS },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: sheetWith('<row r="1"><c r="ZZZZ1"><v>1</v></c></row>'),
      },
    ]);
    expect(() => parseXlsx(colBomb)).toThrow(ProductImportFileError);
  });

  it('EXPLOIT: CSV newline flood is capped before validation', () => {
    expect(() => parseCsv('a,b\n'.repeat(5000))).toThrow(
      ProductImportFileError,
    );
  });

  it('REGRESSION: the real template still parses', () => {
    const grid = parseXlsx(buildProductTemplateXlsx());
    expect(grid[0]).toContain('اسم المنتج *');
  });

  it('import rate limit: 20/hour/user then refuses', async () => {
    const svc = Object.create(CatalogService.prototype) as {
      assertImportRate: (ownerId: string) => Promise<void>;
    };
    for (let i = 0; i < 20; i++) await svc.assertImportRate('vendor-1');
    await expect(svc.assertImportRate('vendor-1')).rejects.toThrow();
    await expect(svc.assertImportRate('vendor-2')).resolves.toBeUndefined();
  });
});

/* ---------------- M1/M2 SSRF ---------------- */

describe('M1/M2 SSRF guard', () => {
  it('reserved ranges are complete (incl. mapped IPv6)', () => {
    for (const ip of [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.5',
      '100.64.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      'fc00::1',
      'fd00::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '2606:4700:4700::1111',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
    }
    expect(isPrivateOrReservedIpLiteral('::ffff:7f00:1')).toBe(true);
    expect(normalizeBackendBaseUrl('http://169.254.169.254')).toBeNull();
    expect(normalizeBackendBaseUrl('https://myapp.up.railway.app')).toBe(
      'https://myapp.up.railway.app',
    );
  });

  it('DNS rebinding: a host resolving private is refused', async () => {
    await expect(
      resolvePublicHost('rebind.example.com', {
        lookupFn: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      resolvePublicHost('mixed.example.com', {
        lookupFn: () =>
          Promise.resolve([
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ]),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it('receipt fetch refuses private targets without calling fetch', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_LOOPBACK_RECEIPT_PHOTOS;
    try {
      const fetchFn = jest.fn(() => {
        return Promise.reject(new Error('must not be called'));
      });
      for (const url of [
        'http://100.64.1.1/x.jpg',
        'http://0.0.0.0/x.jpg',
        'http://[::ffff:7f00:1]/x.jpg',
        'http://[::]/x.jpg',
        'https://user:pass@example.com/x.jpg',
      ]) {
        await expect(
          fetchReceiptPhotoBytes(url, fetchFn as never),
        ).resolves.toBeNull();
      }
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('receipt fetch streams with a hard cap (no whole-body buffer)', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = {
      getReader: () => ({
        read: () =>
          Promise.resolve(
            sent++ < 8
              ? { done: false, value: chunk }
              : { done: true, value: undefined },
          ),
        cancel: () => Promise.resolve(undefined),
        releaseLock: () => undefined,
      }),
    };
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        headers: { get: () => null },
        body,
        arrayBuffer: () => {
          return Promise.reject(new Error('must stream, not buffer'));
        },
      } as unknown as Response);
    // IP literal: public, no DNS needed.
    await expect(
      fetchReceiptPhotoBytes('https://93.184.216.34/x.jpg', fetchFn),
    ).resolves.toBeNull();
  });

  it('pinned fetch: connects to validated IP, no redirect follow, body cap', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { Location: 'http://127.0.0.1/admin' });
        res.end();
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200);
        res.end(Buffer.alloc(200_000));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', host: req.headers.host }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const ok = await fetchPinnedPublicUrl(`http://127.0.0.1:${port}/health`, {
        timeoutMs: 3000,
        maxBytes: 65536,
        allowLoopback: true,
      });
      expect(
        (JSON.parse(ok.body.toString()) as { status: string }).status,
      ).toBe('ok');
      const redir = await fetchPinnedPublicUrl(
        `http://127.0.0.1:${port}/redir`,
        {
          timeoutMs: 3000,
          maxBytes: 65536,
          allowLoopback: true,
        },
      );
      expect(redir.status).toBe(302);
      await expect(
        fetchPinnedPublicUrl(`http://127.0.0.1:${port}/big`, {
          timeoutMs: 3000,
          maxBytes: 65536,
          allowLoopback: true,
        }),
      ).rejects.toThrow();
      // Without the loopback allowance the same target is blocked.
      await expect(
        fetchPinnedPublicUrl(`http://127.0.0.1:${port}/health`, {
          timeoutMs: 3000,
          maxBytes: 65536,
        }),
      ).rejects.toBeInstanceOf(SsrfBlockedError);
    } finally {
      server.close();
    }
  });
});

/* ---------------- M3 bucket / upload ---------------- */

describe('M3 bucket privacy + upload hardening', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://ref.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  const bucketBody = (isPublic: boolean) => ({
    id: 'b',
    public: isPublic,
    file_size_limit: 5 * 1024 * 1024,
    allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
  });
  const resp = (status: number, body: unknown) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    }) as unknown as Response;

  it('EXPLOIT: pre-existing PUBLIC private-bucket is repaired before use', async () => {
    let isPublic = true;
    const calls: Array<{ url: string; method?: string }> = [];
    const fetchFn = (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      if (init?.method === 'PUT') {
        isPublic = false;
        return Promise.resolve(resp(200, {}));
      }
      return Promise.resolve(resp(200, bucketBody(isPublic)));
    };
    const svc = new UploadsService(fetchFn);
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).resolves.toBeUndefined();
    expect(calls.map((c) => c.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET']);
  });

  it('EXPLOIT: unrepairable public private-bucket fails closed (502)', async () => {
    const fetchFn = (_url: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === 'PUT'
          ? resp(500, { message: 'no' })
          : resp(200, bucketBody(true)),
      );
    const svc = new UploadsService(fetchFn);
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('REGRESSION: correct bucket config passes with one GET', async () => {
    const fetchFn = jest.fn(() => Promise.resolve(resp(200, bucketBody(true))));
    const svc = new UploadsService(fetchFn as never);
    await expect(svc.ensureBucket(PHOTO_BUCKET, true)).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('dimension bomb is rejected; normal dimensions pass', async () => {
    const png = (w: number, h: number) => {
      const b = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
      b.write('IHDR', 12, 'ascii');
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return b;
    };
    expect(sniffImageDimensions(png(20000, 20000))).toEqual({
      width: 20000,
      height: 20000,
    });
    expect(imageDimensionsSafe(png(20000, 20000))).toBe(false);
    expect(imageDimensionsSafe(png(880, 660))).toBe(true);
    // Phase8-B U-1: unreadable dimensions are rejected (fail closed)
    // for every accepted type — truncated PNG (no IHDR), header-only
    // JPEG (no SOF), truncated WebP (no VP8 chunk).
    const truncPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    const headerJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
    ]);
    const truncWebp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0x10, 0, 0, 0]),
      Buffer.from('WEBP'),
    ]);
    expect(sniffImageDimensions(truncPng)).toBeNull();
    expect(imageDimensionsSafe(truncPng)).toBe(false);
    expect(imageDimensionsSafe(headerJpeg)).toBe(false);
    expect(imageDimensionsSafe(truncWebp)).toBe(false);
    const fetchFn = () => Promise.resolve(resp(200, bucketBody(true)));
    const svc = new UploadsService(fetchFn);
    await expect(
      svc.uploadPhoto(
        'u1',
        {
          buffer: png(20000, 20000),
          mimetype: 'image/png',
          size: 33,
          originalname: 'bomb.png',
        },
        'product',
      ),
    ).rejects.toMatchObject({ status: 400 });
    // U-1 at the upload boundary: header-only JPEG refused 400
    // before storage, even though magic bytes + MIME match.
    await expect(
      svc.uploadPhoto(
        'u1',
        {
          buffer: headerJpeg,
          mimetype: 'image/jpeg',
          size: headerJpeg.length,
          originalname: 'trunc.jpg',
        },
        'product',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('private download is size-capped while streaming', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 1);
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => String(big.length) },
        body: null,
        arrayBuffer: () =>
          Promise.resolve(
            big.buffer.slice(big.byteOffset, big.byteOffset + big.length),
          ),
      } as unknown as Response);
    const svc = new UploadsService(fetchFn);
    await expect(
      svc.downloadPrivate(PRIVATE_PHOTO_BUCKET, 'receipt/u1/a.jpg'),
    ).rejects.toMatchObject({ status: 404 });
  });
});

/* ---------------- M4 rate limiting ---------------- */

describe('M4 rate limiting', () => {
  it('fixed window caps and fails closed for new keys at map cap', () => {
    const limiter = new FixedWindowLimiter(2);
    expect(limiter.hit('a', 2, 60_000, 1000)).toBe(true);
    expect(limiter.hit('a', 2, 60_000, 1000)).toBe(true);
    expect(limiter.hit('a', 2, 60_000, 1000)).toBe(false);
    expect(limiter.hit('b', 2, 60_000, 1000)).toBe(true);
    // Map full of live keys: a rotated new key is refused, the
    // active buckets are NOT evicted.
    expect(limiter.hit('c', 2, 60_000, 1000)).toBe(false);
    expect(limiter.hit('a', 2, 60_000, 1000)).toBe(false);
    // After the window, keys recycle.
    expect(limiter.hit('c', 2, 60_000, 1000 + 60_001)).toBe(true);
  });

  it('global middleware: per-IP cap, /health exempt, Arabic 429', () => {
    const mw = globalRateLimitMiddleware({
      ipLimit: 3,
      userLimit: 100,
      windowMs: 60_000,
    });
    const run = (path: string) => {
      let status = 0;
      let nexted = false;
      type MwRes = {
        set: () => undefined;
        status: (s: number) => MwRes;
        json: () => MwRes;
      };
      const res: MwRes = {
        set: () => undefined,
        status: (s: number) => {
          status = s;
          return res;
        },
        json: () => res,
      };
      mw({ path, method: 'GET', ip: '1.2.3.4', headers: {} }, res, () => {
        nexted = true;
      });
      return { status, nexted };
    };
    expect(run('/vendors').nexted).toBe(true);
    expect(run('/vendors').nexted).toBe(true);
    expect(run('/products/compare').nexted).toBe(true);
    expect(run('/vendors').status).toBe(429);
    expect(run('/health').nexted).toBe(true);
  });

  it('auth path variants normalise to the guarded path', () => {
    expect(normalizePathForRateLimit('/login/')).toBe('/login');
    expect(normalizePathForRateLimit('//LOGIN')).toBe('/login');
    expect(normalizePathForRateLimit('/%6cogin')).toBe('/login');
    expect(normalizePathForRateLimit('/otp/request/')).toBe('/otp/request');
  });

  it('rateLimitMapAdmits never evicts an active entry', () => {
    const m = new Map<string, number>([['victim', 999]]);
    expect(rateLimitMapAdmits(m, 'victim', () => false, 1)).toBe(true);
    expect(rateLimitMapAdmits(m, 'rotated', () => false, 1)).toBe(false);
    expect(m.get('victim')).toBe(999);
  });
});

/* ---------------- M5 headers / CORS / prod-env ---------------- */

describe('M5 headers + CORS + prod-env', () => {
  it('API headers: CSP/HSTS(https only)/permissions/COOP present', () => {
    const run = (req: {
      headers?: Record<string, string>;
      secure?: boolean;
    }) => {
      const headers: Record<string, string> = {};
      securityHeadersMiddleware()(
        req,
        {
          setHeader: (k: string, v: string) => {
            headers[k] = v;
          },
        },
        () => undefined,
      );
      return headers;
    };
    // Hassan batch 2: HSTS follows Express-resolved req.secure
    // (trust-proxy aware), never the raw x-forwarded-proto header.
    const https = run({ secure: true });
    const spoofed = run({ headers: { 'x-forwarded-proto': 'https' } });
    expect(spoofed['Strict-Transport-Security']).toBeUndefined();
    expect(https['Content-Security-Policy']).toContain("default-src 'none'");
    expect(https['Content-Security-Policy']).toContain(
      "frame-ancestors 'none'",
    );
    expect(https['Strict-Transport-Security']).toContain('max-age=31536000');
    expect(https['Permissions-Policy']).toContain('camera=()');
    expect(https['Cross-Origin-Opener-Policy']).toBe(
      'same-origin-allow-popups',
    );
    expect(https['X-Content-Type-Options']).toBe('nosniff');
    const httpLocal = run({});
    expect(httpLocal['Strict-Transport-Security']).toBeUndefined();
  });

  it('CORS extras must be bare https origins', () => {
    const origins = allowedCorsOrigins({
      NODE_ENV: 'production',
      CORS_ORIGINS:
        '*,https://app.example.com,https://x.example.com/path,http://evil.example.com',
    });
    expect(origins).toContain('https://app.example.com');
    expect(origins).not.toContain('*');
    expect(origins).not.toContain('https://x.example.com/path');
    expect(origins).not.toContain('http://evil.example.com');
  });

  it('prod-env refuses a non-https SUPABASE_URL', () => {
    expect(() =>
      assertProductionConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
        DATABASE_URL: 'postgres://u:p@db.example.com:5432/db',
        MAIL_HOST: 'smtp.example.com',
        SUPABASE_URL: 'http://169.254.169.254',
        SUPABASE_SERVICE_ROLE_KEY: 'key',
      }),
    ).toThrow(/SUPABASE_URL/);
  });
});

/* ---------------- LOW: WhatsApp webhook ---------------- */

describe('LOW WhatsApp webhook signature', () => {
  const OLD = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD };
  });

  function svc(enabled: boolean): WhatsappService {
    const s = Object.create(WhatsappService.prototype) as {
      readSettings: () => Promise<{ enabled: boolean; verifyToken: string }>;
    };
    s.readSettings = () => Promise.resolve({ enabled, verifyToken: 'tok-123' });
    return s as unknown as WhatsappService;
  }

  it('valid HMAC passes, forged/missing fails when secret configured', async () => {
    process.env.WHATSAPP_APP_SECRET = 'app-secret';
    const raw = Buffer.from('{"entry":[]}');
    const sig =
      'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex');
    await expect(svc(true).verifyWebhookSignature(raw, sig)).resolves.toBe(
      true,
    );
    await expect(
      svc(true).verifyWebhookSignature(raw, 'sha256=' + '0'.repeat(64)),
    ).resolves.toBe(false);
    await expect(
      svc(true).verifyWebhookSignature(raw, undefined),
    ).resolves.toBe(false);
  });

  it('without secret fails closed always (enabled or disabled, P2-12)', async () => {
    delete process.env.WHATSAPP_APP_SECRET;
    await expect(
      svc(true).verifyWebhookSignature(Buffer.from('{}'), undefined),
    ).resolves.toBe(false);
    // Coverage-mail P2-12: disabled+unconfigured no longer 200s —
    // it hid misconfiguration; Meta setup uses the GET challenge.
    await expect(
      svc(false).verifyWebhookSignature(Buffer.from('{}'), undefined),
    ).resolves.toBe(false);
  });
});
