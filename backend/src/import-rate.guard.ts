// Adv5 P2-7: import rate caps must fire BEFORE multer buffers the
// multipart body (guards run before interceptors). Separate parse
// keys so the service-level cap (direct callers) is not double-counted.
import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { sharedLimiter, SharedLimiter } from './scale/shared-limiter';

abstract class ImportRateGuardBase implements CanActivate {
  protected abstract keyPrefix: string;
  private limiter?: SharedLimiter;
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ user?: { id?: string } }>();
    const userId = req?.user?.id;
    if (!userId) return true; // JwtAuthGuard ahead of us refuses
    this.limiter ??= sharedLimiter();
    const ok = await this.limiter.reserve(
      `${this.keyPrefix}:${userId}`,
      20,
      60 * 60 * 1000,
    );
    if (!ok)
      throw new BadRequestException(
        'استوردت ملفات كتير في وقت قصير — استنى شوية وحاول تاني',
      );
    return true;
  }
}

@Injectable()
export class ProductImportRateGuard extends ImportRateGuardBase {
  protected keyPrefix = 'import-parse';
}

@Injectable()
export class PermissionsImportRateGuard extends ImportRateGuardBase {
  protected keyPrefix = 'permissions-import-parse';
}
