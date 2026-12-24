// API governance regression net (2026-12-12, ultimate-modular-api).
//
// Pins the route surface produced by tools/route-inventory.mjs so that
// (a) moving a controller during modularization cannot silently drop,
// duplicate or re-auth a route, and (b) a NEW public/optional-auth route
// fails CI until a human adds it to the allowlist below on purpose.
// ADV2 (2026-12-21): hand-maintained counts (total/byMethod/byAuth/
// withPermissions/body coverage) were brittle and weaker than they
// looked — a route could change auth/permissions while every count
// stayed put. Counts are now DERIVED from the route list and cross-
// checked against the tool summary (the tool cannot lie about its
// own output), and the surface itself is pinned by ONE sha256 over
// every route signature (method, path, controller, handler, auth,
// guards, permissions, body shape): any route change at all fails
// until a human reviews the inventory diff and updates the hash in
// the same commit. The public/optional allowlists below stay exact.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  controller: string;
  handler: string;
  guards: string[];
  auth: string;
  permissions: string[];
  bodyDto?: string;
  bodyInline?: boolean;
}

// Adv3 merge: +2 reviewed routes (POST /admin/backups/restore-cancel,
// POST orders/:id/courier-cash-settled) — 568 -> 570 routes.
// Adv4/extra merge (2026-12-21): 570 -> 577 routes — auth-extra
// phone-claim object/finalize, notify-extra GET/PUT push/preferences,
// uploads photo delete/sweep + classifieds edit (all guarded).
// Stage2 merge (2026-12-21): 577 -> 580 news-events-extra, +2
// services-extra quote withdraw/edit = 582, +3 beauty waitlist = 585.
// Cycle4 review (2026-12-24): 585 -> 592. Diff vs be1aa4d3 inventory
// reviewed route-by-route: +7 net guarded routes (vendors import/
// latest, translation-status, translation edit/retry, ai-image
// cancel, POST team/delivery-company search with GET kept as
// searchLegacyGet), body DTO types added across write routes,
// PATCH recurring cancel gained PermissionsGuard(orders.create),
// PATCH/DELETE ads moved to Jwt + service-layer self/ads.manage
// gate (adv5 P2-2). No duplicates, no new public route.
const SURFACE_SHA256 =
  '9bdd682f781c6af179a09396ccf29c13eeb447845543643bbbd50fd9393ce8bf';

function surfaceHash(routes: Route[]): string {
  const sig = routes
    .map((r) =>
      [
        r.method,
        r.path,
        r.controller,
        r.handler,
        r.auth,
        (r.guards ?? []).join(','),
        (r.permissions ?? []).join(','),
        r.bodyDto ?? '',
        r.bodyInline ? 'inline' : '',
      ].join(' '),
    )
    .sort()
    .join('\n');
  return createHash('sha256').update(sig).digest('hex');
}

function countBy<T extends string>(
  routes: Route[],
  key: (r: Route) => T,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of routes) out[key(r)] = (out[key(r)] ?? 0) + 1;
  return out;
}

describe('api-governance: route inventory', () => {
  const inv = JSON.parse(run(['--format', 'json'])) as Inventory;

  it('route surface matches the reviewed signature hash; summary counts are derived, not hand-pinned', () => {
    const actual = surfaceHash(inv.routes);
    if (actual !== SURFACE_SHA256) {
      throw new Error(
        `route surface changed: expected sha256 ${SURFACE_SHA256}, got ${actual}. ` +
          'Review `node backend/tools/route-inventory.mjs` diff, then update SURFACE_SHA256 in the same commit.',
      );
    }
    expect(inv.summary.total).toBe(inv.routes.length);
    expect(inv.summary.byMethod).toEqual(countBy(inv.routes, (r) => r.method));
    expect(inv.summary.controllers).toBe(
      new Set(inv.routes.map((r) => r.controller)).size,
    );
    expect(inv.summary.duplicates).toEqual([]);
    expect(inv.routes.every((r) => r.handler !== '(unknown)')).toBe(true);
    // No duplicate method+path pair can hide inside the hash either.
    const pairs = inv.routes.map((r) => `${r.method} ${r.path}`);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('auth classification: derived counts + every required route is guard-backed', () => {
    expect(inv.summary.byAuth).toEqual(countBy(inv.routes, (r) => r.auth));
    expect(inv.summary.withPermissions).toBe(
      inv.routes.filter((r) => (r.permissions ?? []).length > 0).length,
    );
    // Stronger than a count: a route classified required must carry
    // JwtAuthGuard, and a permission-gated route must carry
    // PermissionsGuard — a re-auth regression fails even at the
    // same totals (and the surface hash above catches it too).
    for (const r of inv.routes) {
      if (r.auth === 'required') {
        expect(r.guards).toContain('JwtAuthGuard');
      }
      if ((r.permissions ?? []).length > 0) {
        expect(r.guards).toContain('PermissionsGuard');
        expect(r.auth).toBe('required');
      }
    }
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
        'GET /gov-directory',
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

  it('body-validation coverage is derived from the route list', () => {
    expect(inv.summary.withBodyDto).toBe(
      inv.routes.filter((r) => r.bodyDto).length,
    );
    expect(inv.summary.withInlineBody).toBe(
      inv.routes.filter((r) => r.bodyInline).length,
    );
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
    expect(ops).toBe(inv.routes.length);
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
