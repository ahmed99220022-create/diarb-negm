// API governance regression net (2026-12-12, ultimate-modular-api).
//
// Pins the route surface produced by tools/route-inventory.mjs so that
// (a) moving a controller during modularization cannot silently drop,
// duplicate or re-auth a route, and (b) a NEW public/optional-auth route
// fails CI until a human adds it to the allowlist below on purpose.
// Counts are exact pins: an intentional route change updates them in the
// same commit, with the inventory diff as the review artifact.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpException } from '@nestjs/common';
import { LoggingExceptionFilter } from './http-exception-filter';

const tool = join(__dirname, '..', 'tools', 'route-inventory.mjs');
const run = (args: string[]) =>
  execFileSync('node', [tool, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });

interface Inventory {
  summary: {
    total: number;
    byMethod: Record<string, number>;
    controllers: number;
    duplicates: unknown[];
    byAuth: Record<string, number>;
    withPermissions: number;
    withBodyDto: number;
    withInlineBody: number;
  };
  routes: Route[];
}
interface Route {
  method: string;
  path: string;
  auth: string;
  handler: string;
  permissions: string[];
  bodyDto?: string;
  bodyInline?: boolean;
}

describe('api-governance: route inventory', () => {
  const inv = JSON.parse(run(['--format', 'json'])) as Inventory;

  it('pins the total surface (568 routes: 565 +3 bound-preview preparation GETs for legacy destructive user/storage/vendor delete, 2026-12-21)', () => {
    expect(inv.summary.total).toBe(568);
    expect(inv.summary.byMethod).toEqual({
      POST: 231,
      GET: 222, // +3 bound-preview GETs (user/vendor delete-preview, storage-preview)
      PATCH: 57,
      DELETE: 55,
      PUT: 3,
    });
    expect(inv.summary.controllers).toBe(68);
    expect(inv.summary.duplicates).toEqual([]);
    expect(inv.routes.every((r) => r.handler !== '(unknown)')).toBe(true);
  });

  it('auth classification: no permissions-only or custom-guard surprises', () => {
    // +16 required routes above; GET /categories public->optional
    // (guest 18-sections: OptionalJwtGuard still admits anonymous,
    // personalizes when a token is present — not a lockout).
    // +4 required gap-ops POSTs (bookings no-show/sweep/waitlist-
    // escalate + ops escalate-pending), all permission-gated.
    expect(inv.summary.byAuth).toEqual({
      required: 511, // +3 bound-preview GETs, permission-gated (admin.users/admin.storage/vendors.manage)
      public: 42,
      optional: 15,
    });
    expect(inv.summary.withPermissions).toBe(373); // +3 bound-preview GETs, −1 DELETE /vendors/:id grantable permission removed (owner-only destructive, 2026-12-21)
  });

  it('public + optional-auth routes match the reviewed allowlist exactly', () => {
    const list = (auth: string) =>
      inv.routes
        .filter((r) => r.auth === auth)
        .map((r) => `${r.method} ${r.path}`)
        .sort();
    // NOTE: POST /auth/logout-pending, /auth/logout-device and
    // /auth/refresh are public by design (the nonce / HttpOnly
    // refresh cookie is the proof; logout-pending authorises ONLY
    // revocation and sits in the auth-sensitive rate-limit set).
    // /auth/_test/last-code,
    // /uploads/private/… and the WhatsApp
    // webhook are public at the guard layer and gate inside the service
    // (env flag / signed path / verify token) — allowlisted as-is; any
    // change to that gating must update this list deliberately.
    // GET /metrics (Phase6 Team D) is public at the guard layer and
    // gates inside the handler: 404 unless OBSERVABILITY_METRICS_ENABLED
    // is on AND a >=32-char metrics token header matches.
    expect(list('public')).toEqual(
      [
        'GET /',
        'POST /ads/:id/click',
        'POST /ads/:id/impression',
        'GET /ads/areas',
        'GET /ads/packages',
        'GET /ads/types',
        'GET /auth/_test/last-code',
        'POST /auth/forgot-password',
        'POST /auth/login',
        'POST /auth/login-email',
        'POST /auth/logout-device',
        'POST /auth/logout-pending',
        'POST /auth/refresh',
        'POST /auth/register',
        'POST /auth/register-email',
        'POST /auth/reset-password',
        'POST /auth/resend-code',
        'POST /auth/resend-phone-code',
        'POST /auth/verify-email',
        'POST /auth/verify-phone',
        'GET /banners',
        'GET /coupons',
        'GET /delivery-fees',
        'GET /delivery-fees/matrix',
        'GET /drugs',
        'GET /health',
        'GET /health/ready',
        'GET /jobs',
        'GET /metrics',
        'GET /jobs/:id',
        'GET /news',
        'GET /products/compare',
        'GET /public-settings',
        'GET /push/vapid-public-key',
        'GET /reviews',
        'GET /uploads/private/:kind/:userId/:file',
        'GET /vendors/:vendorId/viewing-booked',
        'GET /vendors/:vendorId/viewing-hours',
        'GET /whatsapp/embedded-signup-return',
        'GET /whatsapp/webhook',
        'POST /whatsapp/webhook',
        'POST /card-gateway/webhook',
      ].sort(),
    );
    expect(list('optional')).toEqual(
      [
        'GET /ads/active',
        'GET /ads/unified',
        'GET /categories',
        'GET /jobs/seekers',
        'GET /products',
        'GET /products/:id',
        'GET /resources',
        'GET /resources/:id',
        'GET /resources/:id/availability',
        'GET /resources/:id/followups',
        'GET /resources/:id/hall-price',
        'GET /resources/:id/hall-pricing',
        'GET /vendors',
        'GET /vendors/:id',
        'GET /vendors/:id/products',
      ].sort(),
    );
  });

  it('body-validation coverage is pinned (DTO vs inline vs none)', () => {
    // 137 since audit-api-edge: WhatsApp webhook POST declares
    // @Req (raw body + signature header) beside its @Body.
    expect(inv.summary.withBodyDto).toBe(158); // −3 expansion/restore DTO routes +1 action execute envelope (net of phase-1 migration)
    expect(inv.summary.withInlineBody).toBe(63); // +owner restore execute inline body; +2 bound-preview GETs counted inline by the inventory
  });

  it('OpenAPI skeleton covers every route exactly once', () => {
    const oa = JSON.parse(run(['--format', 'openapi'])) as {
      openapi: string;
      paths: Record<string, Record<string, { security?: unknown }>>;
      components: { schemas: { Error: { required: string[] } } };
    };
    expect(oa.openapi).toBe('3.1.0');
    const ops = Object.values(oa.paths).reduce(
      (n, p) => n + Object.keys(p).length,
      0,
    );
    expect(ops).toBe(568);
    expect(oa.paths['/orders'].post.security).toEqual([{ bearerAuth: [] }]);
    expect(oa.paths['/health'].get.security).toBeUndefined();
    expect(oa.components.schemas.Error.required).toContain('message');
  });

  it('parser: comments, guard spreads and ValidationPipe DTOs (fixture)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'route-inv-'));
    try {
      writeFileSync(
        join(dir, 'x.module.ts'),
        `
        const ADMIN = [JwtAuthGuard, PermissionsGuard];
        @Controller('things')
        @UseGuards(...ADMIN)
        export class ThingsController {
          // prose mentioning @Get(':id') must not become a route
          @RequirePermissions('things.view')
          @Get(':id') get(@Param('id') id: string) { return id; }
          @Post() create(@Body(new ValidationPipe({ whitelist: true })) dto: CreateThingDto) { return dto; }
          @Post('inline') inline(@Body() b: { reason?: string }) { return b; }
        }
      `,
      );
      const fixture = JSON.parse(
        run(['--format', 'json', '--src', dir]),
      ) as Inventory;
      expect(fixture.summary.total).toBe(3);
      const byPath = Object.fromEntries(
        fixture.routes.map((r: Route) => [`${r.method} ${r.path}`, r]),
      ) as Record<string, Route>;
      expect(byPath['GET /things/:id'].auth).toBe('required');
      expect(byPath['GET /things/:id'].permissions).toEqual(['things.view']);
      expect(byPath['POST /things'].bodyDto).toBe('CreateThingDto');
      expect(byPath['POST /things/inline'].bodyInline).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('api-governance: error envelope', () => {
  const runFilter = (
    body: Record<string, unknown>,
    status: number,
    requestId?: string,
  ) => {
    let out: Record<string, unknown> = {};
    const host: never = {
      switchToHttp: () => ({
        getResponse: () => ({
          setHeader: () => undefined,
          status: () => ({
            json: (b: Record<string, unknown>) => {
              out = b;
            },
          }),
        }),
        getRequest: () => ({ method: 'POST', url: '/orders', requestId }),
      }),
    } as never;
    new LoggingExceptionFilter().catch(new HttpException(body, status), host);
    return out;
  };

  it('adds requestId additively, existing fields untouched', () => {
    const out = runFilter(
      {
        statusCode: 409,
        message: 'إيصال مكرر',
        error: 'DUPLICATE_RECEIPT_NUMBER',
      },
      409,
      'req-123',
    );
    // messageEn is the intentional EN-screen twin (i18n 2026-12-15);
    // Arabic message + error code + requestId stay untouched.
    expect(out).toEqual({
      statusCode: 409,
      message: 'إيصال مكرر',
      messageEn: 'Duplicate receipt',
      error: 'DUPLICATE_RECEIPT_NUMBER',
      requestId: 'req-123',
    });
  });

  it('no requestId on the request → no requestId added (messageEn twin only)', () => {
    expect(
      runFilter({ statusCode: 400, message: 'الطلب غير صحيح' }, 400),
    ).toEqual({
      statusCode: 400,
      message: 'الطلب غير صحيح',
      messageEn: 'Invalid request',
    });
  });
});
