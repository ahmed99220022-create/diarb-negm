// Shared auth helpers: JWT guard, role guard, current-user decorator.
// NOTE (Ahmed 2026-11-25 20:13): roles are NOT exclusive — a vendor may also
// act as a customer. So order/booking creation is open to ANY authenticated
// active user; role checks only gate admin/vendor-owner/courier-owner scopes.
import {
  Injectable, CanActivate, ExecutionContext, SetMetadata,
  UnauthorizedException, ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { createParamDecorator } from '@nestjs/common';
import type { Role } from './entities';

export const ROLES_KEY = 'roles';
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export interface JwtPayload {
  sub: string; phone: string | null; role: Role;
  /** Session binding claims (D2, 2026-11-28) — the employee record and the
   *  primary owned vendor, so a token issued at login already carries
   *  them; /auth/me re-resolves them live from the DB (source of truth). */
  employeeId?: string | null; vendorId?: string | null;
}
export interface AuthedUser extends JwtPayload { id: string }

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthedUser => {
    const req = ctx.switchToHttp().getRequest();
    return req.user as AuthedUser;
  },
);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private jwt: JwtService, private reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const auth = req.headers?.authorization as string | undefined;
    if (!auth?.startsWith('Bearer ')) throw new UnauthorizedException('Missing token');
    try {
      const payload = this.jwt.verify<JwtPayload>(auth.slice(7));
      req.user = { ...payload, id: payload.sub };
      return true;
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
  }
}

/** Optional auth: sets req.user when a valid Bearer token is present,
 *  leaves it undefined for guests — never throws. Used by public reads
 *  that show MORE to the owner/admin (e.g. GET /vendors/:id returns full
 *  payment details only to the owner/admin, method names to everyone). */
@Injectable()
export class OptionalJwtGuard implements CanActivate {
  constructor(private jwt: JwtService) {}
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const auth = req.headers?.authorization as string | undefined;
    if (auth?.startsWith('Bearer ')) {
      try {
        const payload = this.jwt.verify<JwtPayload>(auth.slice(7));
        req.user = { ...payload, id: payload.sub };
      } catch { /* invalid token -> treat as guest */ }
    }
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      ctx.getHandler(), ctx.getClass(),
    ]);
    if (!roles?.length) return true;
    const user = ctx.switchToHttp().getRequest().user as AuthedUser;
    if (!user || !roles.includes(user.role)) {
      throw new ForbiddenException('Role not allowed for this action');
    }
    return true;
  }
}

/** Standard error body helper — every error returns { statusCode, message, error }. */
export function err(message: string, statusCode = 400) {
  const e: Error & { statusCode?: number } = new Error(message);
  e.statusCode = statusCode;
  return e;
}

/** App calendar dates — Africa/Cairo (pinned in main.ts). All «today» /
 *  day-string derivations MUST go through dayStr() (local getters),
 *  NEVER toISOString() (UTC): a record created at 01:30 Cairo is
 *  22:30 UTC the day before, so UTC dates read as «yesterday» for
 *  three hours every night and every from/to + startsAt + ad-window
 *  check against «today» breaks. (Fix round 14 merge, 2026-11-30:
 *  F2/R18/D-ADS/B6-vendor-search all failed 00:00–03:00 local.) */
export function dayStr(d: Date | string | null | undefined): string | null {
  if (d == null) return null;
  if (typeof d === 'string') {
    if (d.length > 10 && d.includes('T')) return dayStr(new Date(d));
    return d.slice(0, 10);
  }
  if (d instanceof Date) {
    if (isNaN(d.getTime())) return null;
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  return String(d).slice(0, 10);
}
/** Start / end instants of a YYYY-MM-DD calendar day in the app TZ. */
export function dayStart(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
export function dayEnd(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999);
}

/** R35 (D-06/D-16) — calendar-month billing: ONE definition of the
 *  subscription period end, shared by every endsAt assignment (terms
 *  creation, createSubscription, reactivateVendor, markCashPaid) and by
 *  the daily scheduler. Dues are calendar-month based (due on the 1st),
 *  so a period ALWAYS ends on the last day of its calendar month —
 *  never on an anniversary date (the old `setMonth(+1)` rolled an
 *  31-Jan start to 3-Mar and made endsAt disagree with the dues math).
 *  The implementations live in ./calendar (dependency-free, so the
 *  pure subscription math can import them under jest); re-exported
 *  here so existing callers keep importing from '../common'. */
export { monthKey, monthBoundsOf, endOfCalendarMonth, endOfCalendarMonthShifted, shiftMonthKey } from './calendar';
