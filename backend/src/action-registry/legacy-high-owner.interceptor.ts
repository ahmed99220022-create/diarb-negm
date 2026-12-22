// Legacy high/destructive execution closure (2026-12-21).
//
// The 35 legacy high routes (plus the 4 destructive ones) were
// executable by a granted permission / wildcard / second admin
// through their pre-registry handlers — most dangerously
// admin.backup create/download/delete. The registry invariant
// (high+ execution is owner-only; a grant is preparation/read only)
// now also holds for the mounted legacy handlers, enforced in ONE
// place from the classification inventory itself, so a route cannot
// drift out of the list without the inventory test noticing.
//
// An interceptor (not a guard): it runs after JwtAuthGuard /
// PermissionsGuard have authenticated the caller, so req.user is
// the verified identity, and before the handler — a refused
// delegate never reaches any effect. The owner check re-reads the
// DB row (admin + owner email); grants, '*', and other admins are
// refused and the refusal is audited (legacy.high_risk_refused).
// Read/medium legacy routes are untouched: preparation and reading
// stay grantable exactly as before. This enables nothing through
// the Action Registry; every route stays legacy enabled:false.
import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Observable } from 'rxjs';
import type { Request } from 'express';
import type { AuthedUser } from '../common';
import { AuditLog, User } from '../entities';
import { HIGH_RISK_OWNER_ONLY, isPlatformOwnerRow } from '../rbac';
import { normalizePathForRateLimit } from '../rate-limit-window';
import { redactLogString } from '../observability';
import {
  ADMIN_ROUTE_CLASSIFICATION,
  AdminRouteClassification,
} from './admin-route-classification';

/** Legacy routes whose EXECUTION is owner-only: every inventoried
 *  legacy high + destructive route. Derived, never hand-listed. */
export const LEGACY_OWNER_ONLY_ROUTES: AdminRouteClassification[] =
  ADMIN_ROUTE_CLASSIFICATION.filter(
    (c) =>
      c.kind === 'legacy' && (c.risk === 'high' || c.risk === 'destructive'),
  );

/** Match a concrete request path against an inventoried pattern
 *  (`:param` = one segment, `*path` = the rest).
 *  Adversarial audit2 P0 (2026-12-21): Express routing is
 *  case-INSENSITIVE by default and nothing in main.ts changes
 *  that, so POST /ADMIN/USERS/:id/RESET-PASSWORD reached the
 *  handler while this case-sensitive match saw no legacy route
 *  and let a delegate execute. Literal segments therefore
 *  compare case-insensitively (params stay opaque), and the
 *  method is upper-cased — matching must be at least as wide
 *  as the router that dispatched the request.
 *  Empty-wildcard gap (2026-12-22): the sole wildcard pattern is
 *  DELETE /admin/storage/*path. Express 5.2.1 404s the empty and
 *  single-trailing-slash forms before the handler, but dispatches
 *  DELETE /admin/storage// to it (params ['', '']) — while
 *  `got.length > i` claimed none of them, so the matcher was
 *  narrower than the router there (the service's own owner check
 *  still refused delegates before any effect). A wildcard whose
 *  literal prefix matched therefore claims the empty rest too
 *  (`>=`): fail-closed for empty/trailing-slash, never narrower
 *  than the router, and no wider than the prefix. */
export function legacyRouteMatches(pattern: string, path: string): boolean {
  const want = pattern.split('/').filter(Boolean);
  const got = path.split('/').filter(Boolean);
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith('*')) return got.length >= i;
    if (i >= got.length) return false;
    if (want[i].startsWith(':')) continue;
    if (want[i].toLowerCase() !== got[i].toLowerCase()) return false;
  }
  return want.length === got.length;
}

export function legacyOwnerOnlyRouteFor(
  method: string,
  path: string,
): AdminRouteClassification | undefined {
  // Adv5-sec P2-2: match at least as wide as the router.
  // (a) Express runs the GET handler for HEAD, so HEAD must match
  //     GET-classified routes (body is dropped, handler still runs
  //     its step-up/audit/side effects).
  // (b) Normalise with the same canonicaliser the impersonation
  //     guard uses (decode, backslash, ;param, dot-segments,
  //     duplicate slashes) so an alternate spelling that any
  //     layer folds onto the handler cannot slip this layer.
  //     Widening only ever refuses a delegate / audits — the
  //     owner still passes — so fail-closed is correct here.
  const clean = normalizePathForRateLimit(path ?? '');
  const raw = (method ?? '').toUpperCase();
  const m = raw === 'HEAD' ? 'GET' : raw;
  return LEGACY_OWNER_ONLY_ROUTES.find(
    (c) => c.method === m && legacyRouteMatches(c.path, clean),
  );
}

/** Adv7-sec P2-1: refusal-audit cap, mirroring the registry
 *  executor's 30 rows/minute/user. Legacy high routes without
 *  @RequirePermissions are reachable by ANY registered account up
 *  to this interceptor, so an uncapped audit write per refusal
 *  let one account flood the append-only audit table at the
 *  global rate limit (~600 rows/min). */
export const LEGACY_REFUSAL_AUDIT_CAP_PER_MINUTE = 30;

@Injectable()
export class LegacyHighOwnerInterceptor implements NestInterceptor {
  /** Refusals whose audit write failed twice — counted + logged,
   *  never silent (same contract as the registry executor). */
  refusalAuditFailures = 0;
  /** Refusals whose audit row was suppressed by the cap below —
   *  counted, and flushed into the next written row's details so
   *  the aggregate evidence is not lost. */
  refusalAuditSuppressed = 0;
  private refusalHits = new Map<string, number[]>();
  private refusalRouteSeen = new Map<string, number>();
  private refusalSuppressedPending = new Map<string, number>();

  constructor(@InjectDataSource() private ds: DataSource) {}

  async intercept(
    ctx: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const req = ctx
      .switchToHttp()
      .getRequest<Request & { user?: AuthedUser }>();
    const route = legacyOwnerOnlyRouteFor(req.method, req.path ?? req.url);
    if (!route) return next.handle();
    const user = req.user;
    const db = user?.id
      ? await this.ds
          .getRepository(User)
          .findOne({ where: { id: user.id } })
          .catch(() => null)
      : null;
    if (isPlatformOwnerRow(db)) return next.handle();
    await this.auditRefusal(user, db, route, req);
    throw new ForbiddenException(
      route.risk === 'destructive'
        ? 'الإجراء المدمر ده لمالك المنصة بس — الصلاحية الممنوحة تحضير ومعاينة بس، مش تنفيذ'
        : HIGH_RISK_OWNER_ONLY,
    );
  }

  private async auditRefusal(
    user: AuthedUser | undefined,
    db: User | null,
    route: AdminRouteClassification,
    req: Request,
  ): Promise<void> {
    // Adv7-sec P2-1: cap refusal-audit rows at 30/minute/actor
    // (same bound as ActionExecutorService.logRefusal). The
    // refusal itself always stands; only the row is suppressed,
    // counted, and its count flushed into the next written row.
    // Evidence preservation: the FIRST refusal of each distinct
    // route per actor per minute is always written (bounded by
    // the 39 inventoried routes), so flooding one route cannot
    // hide a first probe of a different destructive route.
    const nowMs = Date.now();
    const actorKey = user?.id ?? `ip:${req.ip ?? 'unknown'}`;
    const routeKey = `${actorKey}|${route.method} ${route.path}`;
    const recent = (this.refusalHits.get(actorKey) ?? []).filter(
      (t) => nowMs - t < 60_000,
    );
    const routeFirst =
      nowMs - (this.refusalRouteSeen.get(routeKey) ?? 0) >= 60_000;
    if (recent.length >= LEGACY_REFUSAL_AUDIT_CAP_PER_MINUTE && !routeFirst) {
      this.refusalAuditSuppressed++;
      this.refusalSuppressedPending.set(
        actorKey,
        (this.refusalSuppressedPending.get(actorKey) ?? 0) + 1,
      );
      if (this.refusalAuditSuppressed === 1)
        console.error(
          redactLogString(
            JSON.stringify({
              event: 'legacy_refusal_audit_suppressed',
              route: `${route.method} ${route.path}`,
            }),
          ),
        );
      this.refusalHits.set(actorKey, recent);
      return;
    }
    recent.push(nowMs);
    this.refusalHits.set(actorKey, recent);
    this.refusalRouteSeen.set(routeKey, nowMs);
    if (this.refusalHits.size > 500) {
      for (const [k, v] of this.refusalHits)
        if (!v.some((t) => nowMs - t < 60_000)) this.refusalHits.delete(k);
      for (const [k, t] of this.refusalRouteSeen)
        if (nowMs - t >= 60_000) this.refusalRouteSeen.delete(k);
    }
    const suppressedSinceLastRow =
      this.refusalSuppressedPending.get(actorKey) ?? 0;
    this.refusalSuppressedPending.delete(actorKey);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const repo = this.ds.getRepository(AuditLog);
        await repo.save(
          repo.create({
            actorId: user?.id,
            actorName: db?.fullName ?? null,
            action: 'legacy.high_risk_refused',
            resourceType: 'legacy_route',
            resourceId: `${route.method} ${route.path}`,
            details: {
              risk: route.risk,
              permission: route.permission,
              ownerOnlyInvariant: true,
              ip: req.ip ?? null,
              ...(suppressedSinceLastRow
                ? { suppressedRefusalsSinceLastRow: suppressedSinceLastRow }
                : {}),
            },
          }),
        );
        return;
      } catch {
        /* retry once, then count + log below */
      }
    }
    if (suppressedSinceLastRow)
      this.refusalSuppressedPending.set(
        actorKey,
        (this.refusalSuppressedPending.get(actorKey) ?? 0) +
          suppressedSinceLastRow,
      );
    this.refusalAuditFailures++;
    console.error(
      redactLogString(
        JSON.stringify({
          event: 'legacy_refusal_audit_failed',
          route: `${route.method} ${route.path}`,
        }),
      ),
    );
  }
}
