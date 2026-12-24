// Uploads-extra adversarial fixes (2026-12-21): 2 P1 + 7 P2 from
// diarb-negm-adv-extra-uploads-2026-12-21.md. Each test encodes
// the attack/failure that must now fail or be bounded.
import { sanitizeImageBytes, isSafeImageDataUrl } from './image-sanitize';
import { isSafePublicImageUrl } from './product-contract';
import {
  parseXlsx,
  zipStore,
  ProductImportFileError,
} from './catalog/product-excel';
import {
  UploadsService,
  parseOwnReceiptPhotoRef,
  MAX_USER_PHOTO_BYTES,
} from './uploads/uploads.module';
import { sniffCvType, validateCvDataUrl } from './jobs/jobs.module';
import { createCloudflareAiImageProvider } from './ai-image-cloudflare';
import { isLargeJsonRoute, jsonBodyErrorHandler } from './json-body';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC',
  'base64',
);
function jpegWithExifAndTail(): Buffer {
  const seg = (marker: number, body: Buffer) => {
    const head = Buffer.alloc(4);
    head[0] = 0xff;
    head[1] = marker;
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
  };
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    seg(0xe1, Buffer.from('Exif\0\0GPS-SECRET', 'latin1')),
    seg(
      0xc0,
      Buffer.from([8, 0, 1, 0, 1, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
    ),
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x00, 0xff, 0xd9]),
    Buffer.from('<script>alert(1)</script>'),
  ]);
}
function pngChunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, 'ascii');
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

describe('P2-3 sanitize: EXIF + polyglot tail stripped', () => {
  it('JPEG drops APP1 EXIF and everything after EOI', () => {
    const clean = sanitizeImageBytes(jpegWithExifAndTail());
    expect(clean).not.toBeNull();
    expect(clean!.includes(Buffer.from('GPS-SECRET'))).toBe(false);
    expect(clean!.includes(Buffer.from('<script>'))).toBe(false);
    expect(clean!.subarray(clean!.length - 2)).toEqual(
      Buffer.from([0xff, 0xd9]),
    );
  });
  it('PNG drops tEXt/eXIf and tail after IEND', () => {
    const ihdr = PNG_1X1.subarray(8, 33);
    const rest = PNG_1X1.subarray(33);
    const dirty = Buffer.concat([
      PNG_1X1.subarray(0, 8),
      ihdr,
      pngChunk('tEXt', Buffer.from('GPS\0secret')),
      rest,
      Buffer.from('<html>tail'),
    ]);
    const clean = sanitizeImageBytes(dirty);
    expect(clean).not.toBeNull();
    expect(clean!.includes(Buffer.from('secret'))).toBe(false);
    expect(clean!.includes(Buffer.from('<html>'))).toBe(false);
  });
  it('truncated containers fail closed', () => {
    expect(
      sanitizeImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])),
    ).toBeNull();
    expect(sanitizeImageBytes(PNG_1X1.subarray(0, 20))).toBeNull();
  });
});

describe('P2-2 dimension bomb via data URL', () => {
  it('tiny PNG declaring 20000x20000 is refused inline + public', () => {
    const bomb = Buffer.from(PNG_1X1);
    bomb.writeUInt32BE(20000, 16);
    bomb.writeUInt32BE(20000, 20);
    const url = `data:image/png;base64,${bomb.toString('base64')}`;
    expect(isSafeImageDataUrl(url)).toBe(false);
    expect(isSafePublicImageUrl(url)).toBe(false);
  });
  it('EXIF-bearing inline JPEG is refused; clean 1x1 PNG passes', () => {
    const dirty = `data:image/jpeg;base64,${jpegWithExifAndTail().toString('base64')}`;
    expect(isSafeImageDataUrl(dirty)).toBe(false);
    expect(
      isSafeImageDataUrl(`data:image/png;base64,${PNG_1X1.toString('base64')}`),
    ).toBe(true);
  });
});

function xlsxWithSheet(sheetXml: string): Buffer {
  return zipStore([
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        '<workbook xmlns:r="urn:x"><sheets><sheet name="المنتجات" r:id="rId1"/></sheets></workbook>',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
    },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml) },
  ]);
}

describe('P1-1 XLSX parser is linear on unclosed tags', () => {
  it('millions of unclosed <row> reject fast, not quadratic', () => {
    const sheet = `<worksheet><sheetData>${'<row>'.repeat(200_000)}</sheetData></worksheet>`;
    const t0 = Date.now();
    expect(() => parseXlsx(xlsxWithSheet(sheet))).toThrow(
      ProductImportFileError,
    );
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('unclosed <si>/<c>/<t> also reject fast', () => {
    const sheet = `<worksheet><sheetData><row r="1">${'<c>'.repeat(50_000)}</row></sheetData></worksheet>`;
    const t0 = Date.now();
    expect(() => parseXlsx(xlsxWithSheet(sheet))).toThrow(
      ProductImportFileError,
    );
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('a normal sheet still parses', () => {
    const grid = parseXlsx(
      xlsxWithSheet(
        '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>اسم</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>',
      ),
    );
    expect(grid[0]).toEqual(['اسم', '42']);
  });
});

describe('P2-1 receipt ref must be app-issued + own', () => {
  const uid = '11111111-1111-4111-8111-111111111111';
  const file = '22222222-2222-4222-8222-222222222222';
  beforeAll(() => {
    process.env.SUPABASE_URL = 'https://ref.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'aaa.bbb.ccc';
  });
  it('accepts own private receipt ref only', () => {
    const good = `https://ref.supabase.co/storage/v1/object/photos-private/receipt/${uid}/${file}.jpg`;
    expect(parseOwnReceiptPhotoRef(good, uid)).toBe(good);
    expect(
      parseOwnReceiptPhotoRef('https://evil.example/receipt.jpg', uid),
    ).toBeNull();
    expect(
      parseOwnReceiptPhotoRef('http://evil.example/x.jpg', uid),
    ).toBeNull();
    expect(
      parseOwnReceiptPhotoRef(
        `https://evil.example/storage/v1/object/photos-private/receipt/${uid}/${file}.jpg`,
        uid,
      ),
    ).toBeNull();
    expect(
      parseOwnReceiptPhotoRef(
        `https://ref.supabase.co/storage/v1/object/photos-private/receipt/other/${file}.jpg`,
        uid,
      ),
    ).toBeNull();
    expect(
      parseOwnReceiptPhotoRef(
        `https://ref.supabase.co/storage/v1/object/public/photos/receipt/${uid}/${file}.jpg`,
        uid,
      ),
    ).toBeNull();
  });
});

describe('P1-2 cumulative quota + self-delete/sweep', () => {
  const uid = '11111111-1111-4111-8111-111111111111';
  function svcWithListing(
    objects: Array<{ name: string; size: number; lastModified?: string }>,
    referenced: boolean,
  ) {
    const deleted: string[] = [];
    const fetchFn = (url: string, init?: RequestInit) => {
      if (url.includes('/object/list/')) {
        const body = JSON.parse(
          typeof init?.body === 'string' ? init.body : '{}',
        ) as {
          prefix?: string;
        };
        const rows = (body.prefix ?? '').startsWith('product/')
          ? objects.map((o) => ({
              name: o.name,
              id: `id-${o.name}`,
              metadata: {
                size: o.size,
                lastModified: o.lastModified ?? '2020-01-01T00:00:00Z',
              },
            }))
          : [];
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(rows),
          text: () => Promise.resolve(JSON.stringify(rows)),
        });
      }
      if (init?.method === 'DELETE') {
        deleted.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
          text: () => Promise.resolve('{}'),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve('{}'),
      });
    };
    const ds = {
      getRepository: () => ({}),
      query: () => Promise.resolve([{ referenced }]),
    };
    return {
      svc: new UploadsService(fetchFn as never, ds as never),
      deleted,
    };
  }
  it('quota counts existing bytes incl. orphans', async () => {
    const { svc } = svcWithListing(
      [{ name: 'a.jpg', size: MAX_USER_PHOTO_BYTES }],
      false,
    );
    await expect(svc.assertStorageQuota(uid, 1)).rejects.toMatchObject({
      status: 429,
    });
  });
  it('self-delete refuses a referenced photo, deletes an orphan', async () => {
    const path = `product/${uid}/22222222-2222-4222-8222-222222222222.jpg`;
    const ref = svcWithListing([], true);
    await expect(ref.svc.deleteOwnPhoto(uid, path)).rejects.toMatchObject({
      status: 409,
    });
    expect(ref.deleted).toHaveLength(0);
    const orphan = svcWithListing([], false);
    await orphan.svc.deleteOwnPhoto(uid, path);
    expect(orphan.deleted).toHaveLength(1);
    await expect(
      orphan.svc.deleteOwnPhoto(
        uid,
        'product/other/22222222-2222-4222-8222-222222222222.jpg',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('sweep deletes only old unreferenced objects', async () => {
    const { svc, deleted } = svcWithListing(
      [
        { name: 'old.jpg', size: 10, lastModified: '2020-01-01T00:00:00Z' },
        {
          name: 'new.jpg',
          size: 10,
          lastModified: new Date().toISOString(),
        },
      ],
      false,
    );
    const r = await svc.sweepOwnOrphans(uid);
    expect(r.deleted).toBe(1);
    expect(r.kept).toBe(1);
    expect(deleted).toHaveLength(1);
  });
});

describe('P2-5 CV structure', () => {
  const url = (mime: string, buf: Buffer) =>
    `data:${mime};base64,${buf.toString('base64')}`;
  it('DOCM with vbaProject.bin is refused; clean DOCX passes', () => {
    const docm = zipStore([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'word/document.xml', data: Buffer.from('<w/>') },
      { name: 'word/vbaProject.bin', data: Buffer.from('macro') },
    ]);
    expect(sniffCvType(docm)).toBeNull();
    const docx = zipStore([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'word/document.xml', data: Buffer.from('<w/>') },
    ]);
    expect(validateCvDataUrl(url('application/octet-stream', docx))).toContain(
      'wordprocessingml.document',
    );
  });
  it('legacy DOC and active-content PDF are refused', () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(sniffCvType(ole)).toBeNull();
    expect(
      sniffCvType(Buffer.from('%PDF-1.7 /OpenAction /JavaScript')),
    ).toBeNull();
  });
  it('CV image dimension bomb is refused', () => {
    const bomb = Buffer.from(PNG_1X1);
    bomb.writeUInt32BE(20000, 16);
    bomb.writeUInt32BE(20000, 20);
    expect(() => validateCvDataUrl(url('image/png', bomb))).toThrow();
  });
});

describe('P2-4 AI provider response caps + validation', () => {
  const settings = { accountId: 'a', apiToken: 't', model: 'm' };
  it('oversized binary response is refused', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 1);
    const provider = createCloudflareAiImageProvider(settings, () =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: {
          get: (n: string) =>
            n === 'content-type' ? 'image/png' : String(big.length),
        },
        json: () => Promise.resolve({}),
        arrayBuffer: () =>
          Promise.resolve(
            big.buffer.slice(big.byteOffset, big.byteOffset + big.length),
          ),
      }),
    );
    await expect(
      provider.generate('x', new AbortController().signal),
    ).rejects.toThrow();
  });
  it('non-image JSON payload is refused; real PNG passes sanitized', async () => {
    const bad = createCloudflareAiImageProvider(settings, () =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: () =>
          Promise.resolve({
            result: { image: Buffer.from('<html>x').toString('base64') },
          }),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
    );
    await expect(
      bad.generate('x', new AbortController().signal),
    ).rejects.toThrow();
    const good = createCloudflareAiImageProvider(settings, () =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: () =>
          Promise.resolve({ result: { image: PNG_1X1.toString('base64') } }),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
    );
    const r = await good.generate('x', new AbortController().signal);
    expect(r.imageUrl.startsWith('data:image/png;base64,')).toBe(true);
  });
});

describe('P2-6 route-scoped JSON limit + Arabic 413', () => {
  it('only CV apply gets the large limit', () => {
    expect(isLargeJsonRoute('POST', '/jobs/abc/apply')).toBe(true);
    expect(isLargeJsonRoute('POST', '/jobs/abc/apply?x=1')).toBe(true);
    expect(isLargeJsonRoute('GET', '/jobs/abc/apply')).toBe(false);
    expect(isLargeJsonRoute('POST', '/orders')).toBe(false);
  });
  it('413 answers Arabic JSON', () => {
    let status = 0;
    let body: { message?: string } = {};
    jsonBodyErrorHandler(
      { type: 'entity.too.large', status: 413 },
      {},
      {
        status: (c: number) => {
          status = c;
          return {
            json: (b: unknown) => {
              body = b as typeof body;
            },
          };
        },
      },
      () => undefined,
    );
    expect(status).toBe(413);
    expect(body.message).toMatch(/[؀-ۿ]/);
  });
});
