// النسخة الاحتياطية الكاملة — مسارات /admin/backups.
// الحارس: جلسة صالحة (401 للزائر) + مالك أو صلاحية admin.backup
// الممنوحة صراحةً (403 عربي لغيرهما + تدقيق backup.access_denied
// بمعدل مقيد). لا مسار عام ولا رابط موقّع ولا وصول بالمعرّف وحده؛
// فرق التجار لا تصل أبدًا (admin.* خارج منح الفريق، والحارس هنا لا
// يستخدم بديل الفريق أصلًا).
import {
  CanActivate, Controller, Delete, ExecutionContext, ForbiddenException,
  Get, Injectable, Module, Param, Post, Req, Res, UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { Request, Response } from 'express';
import { CurrentUser, JwtAuthGuard } from '../common';
import type { AuthedUser } from '../common';
import { effectivePermissions } from '../rbac';
import { User } from '../entities';
import { BACKUP_PERMISSION } from './backup-math';
import { BackupActor, BackupService } from './backup.service';

@Injectable()
export class BackupGuard implements CanActivate {
  constructor(
    @InjectDataSource() private ds: DataSource,
    private backups: BackupService,
  ) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthedUser }>();
    const user = req.user;
    if (!user) throw new ForbiddenException('لازم تسجل دخولك الأول');
    const dbUser = await this.ds.getRepository(User).findOne({ where: { id: user.id } });
    if (dbUser?.role === 'admin' && dbUser.status === 'active') return true;
    const { permissions } = await effectivePermissions(this.ds, user);
    if (permissions.includes(BACKUP_PERMISSION)) return true;
    await this.backups.auditAccessDenied(
      { id: user.id, label: dbUser?.fullName ?? 'user' },
      `${req.method} ${req.path}`, req.ip);
    throw new ForbiddenException('النسخ الاحتياطي للمالك بس أو لمن منحه المالك الصلاحية صراحةً');
  }
}

function actorOf(user: AuthedUser): BackupActor {
  return { id: user.id, label: 'owner-or-granted' };
}

@Controller('admin/backups')
@UseGuards(JwtAuthGuard, BackupGuard)
export class BackupController {
  constructor(private backups: BackupService) {}

  /** حالة التفعيل فقط — الواجهة تخفي القسم تمامًا قبل التفعيل. */
  @Get('status')
  status() {
    return { enabled: this.backups.enabled() };
  }

  @Get()
  list() {
    return this.backups.list();
  }

  /** زر «نسخة احتياطية كاملة» — إنشاء فوري، والواجهة تنزّل بعده. */
  @Post()
  async create(@CurrentUser() user: AuthedUser, @Req() req: Request) {
    const row = await this.backups.createManual(
      actorOf(user), req.ip, req.headers['user-agent']);
    return {
      id: row.id, kind: row.kind, status: row.status, fileName: row.fileName,
      sizeBytes: Number(row.sizeBytes), sha256: row.sha256,
      tablesCount: row.tablesCount, rowsTotal: Number(row.rowsTotal),
    };
  }

  @Get(':id/download')
  async download(
    @CurrentUser() user: AuthedUser, @Param('id') id: string,
    @Req() req: Request, @Res() res: Response,
  ): Promise<void> {
    const row = await this.backups.getRow(id).catch(() => null);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Cache-Control', 'no-store');
    if (row?.status === 'ready') {
      res.setHeader('Content-Disposition', `attachment; filename="${row.fileName}"`);
      res.setHeader('Content-Length', String(row.sizeBytes));
      res.setHeader('X-Backup-Sha256', row.sha256 ?? '');
    }
    try {
      await this.backups.download(actorOf(user), id, async (buf) => {
        if (!res.write(buf)) await new Promise<void>((r) => res.once('drain', r));
      }, req.ip, req.headers['user-agent']);
      res.end();
    } catch (e) {
      if (!res.headersSent) {
        const status = (e as { status?: number }).status ?? 500;
        res.status(status).json({
          statusCode: status,
          message: (e as Error).message,
          error: 'Backup download failed',
        });
      } else {
        res.destroy(e as Error);
      }
    }
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthedUser, @Param('id') id: string, @Req() req: Request) {
    return this.backups.remove(actorOf(user), id, req.ip, req.headers['user-agent']);
  }
}

@Module({
  controllers: [BackupController],
  providers: [BackupService, BackupGuard],
  exports: [BackupService],
})
export class BackupModule {}
