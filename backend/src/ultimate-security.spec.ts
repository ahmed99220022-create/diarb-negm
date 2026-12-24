// Ultimate audit (SECURITY) — regression tests for confirmed fixes:
// 1) JwtAuthGuard stale JWT role  2) hosting SSRF  3) frontend escJs
// 4) private-photo signing only for authenticated responses
// 5) CSV formula injection  6) security headers
// 7) ad bump cap/atomic  8) LIKE wildcard escape
// 9) upload rate cap  10) banner colour hex-only  11) product image
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard, escapeLikePattern } from './common';
import {
  normalizeBackendBaseUrl,
  isPrivateOrReservedIpLiteral,
} from './hosting/hosting-metrics';
import {
  rewriteSensitivePhotoUrls,
  UploadsService,
} from './uploads/uploads.module';
import { csvCell } from './finance/budget-export';
import { securityHeadersMiddleware } from './security-headers';
import { OpsService } from './ops/ops.module';
import { BannersService } from './banners/banners.module';
import { isSafeProductImageUrl } from './product-contract';

describe('1) JwtAuthGuard role/phone come from DB, not stale JWT', () => {
  it('demoted admin token no longer carries admin role', async () => {
    const jwt = new JwtService({ secret: 'ultimate-test-secret' });
    const token = jwt.sign({
      sub: 'u1',
      role: 'admin',
      phone: '01000000001',
      tv: 0,
      typ: 'access',
      sid: 's1',
    });
    const dbUser = {
      id: 'u1',
      status: 'active',
      tokenVersion: 0,
      mustChangePassword: false,
      role: 'customer',
      emailVerified: true,
      phoneVerified: true,
      phone: '01000000002',
    };
    const guard = new JwtAuthGuard(
      jwt,
      { getAllAndOverride: () => undefined } as never,
      {
        get: () => ({
          getRepository: (e: { name?: string }) => ({
            findOne: () =>
              Promise.resolve(
                e?.name === 'AuthSession'
                  ? {
                      id: 's1',
                      userId: 'u1',
                      revokedAt: null,
                      expiresAt: new Date(Date.now() + 86400000),
                      createdAt: new Date(),
                      lastUsedAt: new Date(),
                      authTimeAt: new Date(),
                    }
                  : dbUser,
              ),
          }),
        }),
      } as never,
    );
    const req: {
      headers: { authorization: string };
      method: string;
      path: string;
      user?: { role: string; phone: string };
    } = {
      headers: { authorization: `Bearer ${token}` },
      method: 'GET',
      path: '/orders',
    };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => undefined,
      getClass: () => undefined,
    };
    await expect(guard.canActivate(ctx as never)).resolves.toBe(true);
    expect(req.user?.role).toBe('customer');
    expect(req.user?.phone).toBe('01000000002');
  });
});

describe('2) hosting health-check SSRF guard', () => {
  it('rejects private/reserved/metadata IP literals and internal names', () => {
    for (const bad of [
      'http://169.254.169.254',
      'http://10.0.0.5:8080',
      'https://192.168.1.1',
      'http://172.16.0.9',
      'http://100.64.0.1',
      'http://0.0.0.0',
      'http://[::1]',
      'http://[fd00::1]',
      'http://[fe80::1]',
      'http://[::ffff:127.0.0.1]',
      'http://2130706433',
      'https://db.internal',
      'https://x.localhost',
    ])
      expect(normalizeBackendBaseUrl(bad)).toBeNull();
    expect(isPrivateOrReservedIpLiteral('8.8.8.8')).toBe(false);
    expect(normalizeBackendBaseUrl('https://myapp.up.railway.app/')).toBe(
      'https://myapp.up.railway.app',
    );
    expect(normalizeBackendBaseUrl('http://api.example.com')).toBe(
      'http://api.example.com',
    );
  });
  it('health fetch is DNS-pinned and does not follow redirects (M2)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'hosting', 'hosting.module.ts'),
      'utf8',
    );
    // Audit-api-edge M2 superseded redirect:'manual' fetch with
    // the pinned SSRF guard (resolve once, connect to the
    // validated IP, redirects returned not followed).
    expect(src).toContain('const healthUrl = healthCheckUrl(baseUrl);');
    expect(src).toContain('fetchPinnedPublicUrl(healthUrl, {');
    expect(src).toContain('loopbackEscapeAllowed(');
  });
});

describe('3) frontend escJs for inline-handler JS strings', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf8',
  );
  it('escJs escapes single quote/backslash and is used in onclick args', () => {
    const escLine = html
      .split('\n')
      .find((l) => l.startsWith('function esc('))!;
    const escJsLine = html
      .split('\n')
      .find((l) => l.startsWith('function escJs('))!;

    const escJs = vm.runInNewContext(`${escLine}\n${escJsLine}\nescJs`) as (
      s: string,
    ) => string;
    const payload = "x');alert(1);//";
    const out = escJs(payload);
    expect(out).toContain(String.fromCharCode(92) + String.fromCharCode(39));
    // The generated JS string literal round-trips to the payload.

    expect(vm.runInNewContext(`'${out}'`) as string).toBe(payload);
    expect(html).toContain("w3CoverageAddChip(\\''+escJs(nm)+'\\')");
    // No esc() left inside a single-quoted onclick JS arg.
    // Gap-security 2026-12-17: this loop previously asserted `out`
    // again instead of the segment (vacuous), letting 19 esc() sites
    // slip through — now it really scans (see gap-security spec §2).
    const bad = html
      .split('\n')
      .map((line, i) => ({ line, i: i + 1 }))
      .filter(({ line }) => /\\''\s*\+\s*esc\(/.test(line))
      .map(({ i }) => i);
    expect(bad).toEqual([]);
  });
});

describe('4) private photos are never signed into guest responses', () => {
  const stored =
    'https://ref.supabase.co/storage/v1/object/photos-private/rx/u1/a.jpg';
  it('authenticated response signs; guest response strips', () => {
    process.env.JWT_SECRET = 'ultimate-test-secret';
    const authed = rewriteSensitivePhotoUrls(
      { rxImageDataUrl: stored },
      'https://api.example.com',
    ) as { rxImageDataUrl: string };
    expect(authed.rxImageDataUrl).toContain(
      '/uploads/private/rx/u1/a.jpg?b=photos-private&exp=',
    );
    const guest = rewriteSensitivePhotoUrls(
      { rxImageDataUrl: stored },
      'https://api.example.com',
      new WeakSet(),
      false,
    ) as { rxImageDataUrl: string };
    expect(guest.rxImageDataUrl).toBe('');
    // H1: a planted URL in a non-sensitive field never signs,
    // even for an authenticated requester.
    const planted = rewriteSensitivePhotoUrls(
      { imageUrl: stored, description: `شوف ${stored}` },
      'https://api.example.com',
      new WeakSet(),
      true,
      { userId: 'attacker' },
    ) as { imageUrl: string; description: string };
    expect(planted.imageUrl).toBe('');
    expect(planted.description).not.toContain('sig=');
  });
  it('product image cannot point at a sensitive storage object', () => {
    expect(isSafeProductImageUrl(stored)).toBe(false);
    expect(
      isSafeProductImageUrl(
        'https://ref.supabase.co/storage/v1/object/public/photos/rx/u1/a.jpg',
      ),
    ).toBe(false);
    expect(
      isSafeProductImageUrl(
        'https://ref.supabase.co/storage/v1/object/public/photos/product/u1/a.jpg',
      ),
    ).toBe(true);
  });
});

describe('5) CSV formula injection', () => {
  it('neutralises formula-leading strings, keeps real numbers', () => {
    for (const bad of [
      '=2+5',
      '+2+5',
      '-2+5',
      '@SUM(A1)',
      '\t=cmd',
      ' =cmd',
      '|calc',
      '%cmd',
    ]) {
      expect(
        csvCell(bad).startsWith("'") || csvCell(bad).startsWith('"\''),
      ).toBe(true);
    }
    expect(csvCell(-5)).toBe('-5');
    // fmtMoney negative amounts are numeric strings, not formulas.
    expect(csvCell('-147.00')).toBe('-147.00');
    expect(csvCell('+12.50')).toBe('+12.50');
    expect(csvCell('محل النور')).toBe('محل النور');
  });
});

describe('6) security headers + trust proxy', () => {
  it('sets nosniff / frame-deny / no-referrer', () => {
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      getHeader: () => undefined,
    };
    let nexted = false;
    securityHeadersMiddleware()({}, res, () => {
      nexted = true;
    });
    expect(nexted).toBe(true);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
  });
  it('main trusts one proxy hop so per-IP limits see the real client', () => {
    const src = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf8');
    expect(src).toContain("set('trust proxy', 1)");
    expect(src).toContain('securityHeadersMiddleware()');
  });
});

describe('7) ad impression/click cap + atomic increment', () => {
  it('visitor dedupe: repeat bumps uncounted; new visitor counts; increment is atomic', async () => {
    const svc = Object.create(OpsService.prototype) as OpsService;
    const row = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      impressions: 0,
      clicks: 0,
      status: 'approved',
      kind: 'listing',
      price: 0,
      startsAt: new Date(Date.now() - 86400000),
      endsAt: new Date(Date.now() + 86400000),
    };
    Object.assign(svc, {
      categories: {
        find: jest.fn(() =>
          Promise.resolve([
            { id: 'cat-1', slug: 'classifieds', isActive: true },
          ]),
        ),
      },
      vendors: { findOne: jest.fn(() => Promise.resolve(null)) },
      users: { findOne: jest.fn(() => Promise.resolve(null)) },
      ads: {
        increment: jest.fn((_w: unknown, field: 'impressions' | 'clicks') => {
          row[field] += 1;
          return Promise.resolve({ affected: 1 });
        }),
        findOne: jest.fn(() => Promise.resolve(row)),
      },
    });
    // Coverage-API P2-5 (2026-12-21): visitor dedupe replaces the
    // 30/min cap — one counted click per visitor (IP+UA) per ad per
    // day; repeats return the counter uncounted, a new visitor
    // counts. (Was: 31st bump in a minute 429, ~43,200/day/IP.)
    for (let i = 0; i < 30; i++) await svc.bumpAd(row.id, 'clicks', '1.2.3.4');
    expect(row.clicks).toBe(1);
    await expect(
      svc.bumpAd(row.id, 'clicks', '1.2.3.4'),
    ).resolves.toMatchObject({ clicks: 1, deduped: true });
    await expect(
      svc.bumpAd(row.id, 'clicks', '5.6.7.8'),
    ).resolves.toMatchObject({ clicks: 2 });
  });
});

describe('8) LIKE wildcards are escaped', () => {
  it('escapes %, _ and backslash', () => {
    expect(escapeLikePattern('50%_off\\')).toBe('50\\%\\_off\\\\');
    expect(escapeLikePattern('أحمد')).toBe('أحمد');
  });
});

describe('9) upload per-user rate cap', () => {
  it('121st upload in an hour is refused before storage', async () => {
    const svc = new UploadsService(() => {
      return Promise.reject(new Error('no network in test'));
    });
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11,
      0x08, 0x00, 0x64, 0x00, 0x64, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01,
      0x03, 0x11, 0x01, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
      0x00, 0x00, 0xff, 0xd9,
    ]);
    const file = {
      buffer: jpeg,
      mimetype: 'image/jpeg',
      size: jpeg.length,
      originalname: 'x.jpg',
    };
    // Seed the window at the cap instead of uploading 120 times
    // (Phase6: cap rides sharedLimiter, seeded via its reserve()).
    for (let i = 0; i < 120; i++) await svc.assertUploadRate('u1');
    await expect(svc.uploadPhoto('u1', file, 'product')).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('10) banner colour is hex-only (style injection)', () => {
  it('non-hex colour falls back to the default on create/update', async () => {
    const saved: Array<Record<string, unknown>> = [];
    const svc = new BannersService(
      {
        create: (x: Record<string, unknown>) => x,
        save: (x: Record<string, unknown>) => {
          saved.push(x);
          return Promise.resolve({ id: 'b1', ...x });
        },
        findOne: () =>
          Promise.resolve({
            id: 'b1',
            title: 't',
            text: 'x',
            color: '#11603f',
          }),
      } as never,
      {} as never,
      {} as never,
    );
    const created = await svc.create({
      title: 't',
      text: 'x',
      color: 'red;position:fixed;inset:0',
    });
    expect(created.color).toBe('#11603f');
    const updated = await svc.update('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', {
      color: 'url(javascript:alert(1))',
    });
    expect(updated.color).toBe('#11603f');
    expect(saved.length).toBeGreaterThan(0);
  });
});
