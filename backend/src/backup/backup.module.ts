// النسخة الاحتياطية الكاملة — مسارات /admin/backups.
// الحارس: جلسة صالحة (401 للزائر) + مالك أو صلاحية admin.backup
// الممنوحة صراحةً (403 عربي لغيرهما + تدقيق backup.access_denied
// بمعدل مقيد). لا مسار عام ولا رابط موقّع ولا وصول بالمعرّف وحده؛
// فرق التجار لا تصل أبدًا (admin.* خارج منح الفريق، والحارس هنا لا
// يستخدم بديل الفريق أصلًا).
import {
  CanActivate,
  Controller,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { Request, Response } from 'express';
import { CurrentUser, JwtAuthGuard } from '../common';
import type { AuthedUser } from '../common';
import { effectivePermissions, platformOwnerEmail } from '../rbac';
import { RoleEntity, User } from '../entities';
import { backupAccessAllowed } from './backup-math';
import { assertStepUpFor } from '../auth/session-revoke';
import { BackupActor, BackupService } from './backup.service';
import { OwnerRestoreService } from './backup-restore';
import { normalizePathForRateLimit } from '../rate-limit-window';
import { requestRestoreCancelState } from './restore-write-gate';
import { UploadsModule } from '../uploads/uploads.module';
import { PushModule } from '../push/push.module';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Sec-adv4 P2-3: metadata-read classification for BackupGuard.
 *  Normalize first (case/encoded/dot/;param/backslash/duplicate +
 *  trailing slash — every spelling Express routes here), then
 *  EQUALITY against the three metadata reads. The old
 *  case-sensitive regex classified GET /ADMIN/BACKUPS/STATUS as
 *  'full' for a granted delegate (fail-closed, but the same root
 *  as adv3 P1). Download and every other route classify 'full'
 *  in all spellings. */
export function isBackupMetadataRead(
  method: string | undefined,
  rawPath: string | undefined,
): boolean {
  const path = normalizePathForRateLimit(String(rawPath ?? ''));
  return (
    String(method ?? '').toUpperCase() === 'GET' &&
    (path === '/admin/backups' ||
      path === '/admin/backups/status' ||
      path === '/admin/backups/restore-history')
  );
}

@Injectable()
export class BackupGuard implements CanActivate {
  constructor(
    @InjectDataSource() private ds: DataSource,
    private backups: BackupService,
  ) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<
      Request & {
        user?: AuthedUser;
        backupActor?: BackupActor;
      }
    >();
    const user = req.user;
    if (!user) throw new ForbiddenException('لازم تسجل دخولك الأول');
    const dbUser = await this.ds
      .getRepository(User)
      .findOne({ where: { id: user.id } });
    // D-BK1: الحكم من أكواد الدور المخصص الفعّالة
    // (eff.customRolePermissions) لا من effectivePermissions
    // المدمجة ولا من صف الدور الخام — إضافات صفوف الأدوار
    // الأساسية (customer/vendor/courier) لا تُحتسب أبدًا،
    // والمقيّد بنطاق تاجر لا يصل. الأكواد الفعّالة مرشّحة أصلًا
    // بفيتو الخيارات المؤقتة (option toggles): تعطيل admin.backup
    // عالميًا/للحساب يقفل الباب حتى لو صف الدور الخام لسه شايل
    // الكود — الصف الخام كان بيتجاوز الفيتو. effectivePermissions
    // هنا لنشاط الدور كمان (موظف موقوف = customRoleId فعّال null)
    // وللنطاق. المالك ('*') لا يُفيتو أبدًا — حماية من القفل.
    const eff = await effectivePermissions(this.ds, user);
    let customRole: RoleEntity | null = null;
    if (eff.customRoleId) {
      customRole = UUID_RE.test(eff.customRoleId)
        ? await this.ds
            .getRepository(RoleEntity)
            .findOne({ where: { id: eff.customRoleId } })
        : await this.ds
            .getRepository(RoleEntity)
            .findOne({ where: { name: eff.customRoleId } });
    }
    // Create/download/delete of a COMPLETE backup is owner-only;
    // only the metadata reads (status/list/restore-history) may
    // pass on an explicit grant. Anything unrecognised under this
    // controller is treated as 'full' (fail closed).
    const isMetadataRead = isBackupMetadataRead(
      req.method,
      req.path ?? req.url,
    );
    const verdict = backupAccessAllowed({
      userRole: dbUser?.role ?? null,
      userStatus: dbUser?.status ?? null,
      userEmail: dbUser?.email ?? null,
      ownerEmail: platformOwnerEmail(),
      action: isMetadataRead ? 'metadata' : 'full',
      customRoleName: customRole?.name ?? null,
      // Toggle-veto-filtered codes, never the raw role row.
      customRolePermissions: eff.customRolePermissions ?? null,
      scopeVendorId: eff.scopeVendorId,
    });
    if (verdict) {
      req.backupActor = {
        id: user.id,
        label: dbUser?.fullName ?? 'user',
        role:
          verdict === 'owner'
            ? 'owner'
            : `granted:${customRole?.name ?? dbUser?.role ?? 'delegate'}`,
      };
      return true;
    }
    await this.backups.auditAccessDenied(
      { id: user.id, label: dbUser?.fullName ?? 'user', role: dbUser?.role },
      `${req.method} ${req.path}`,
      req.ip,
    );
    throw new ForbiddenException(
      'إنشاء أو تنزيل أو حذف نسخة كاملة لمالك المنصة بس — الممنوح يقدر يقرأ الحالة والقائمة بس',
    );
  }
}

function actorOf(
  user: AuthedUser,
  req: Request & { backupActor?: BackupActor },
): BackupActor {
  return req.backupActor ?? { id: user.id, label: 'owner-or-granted' };
}

@Controller('admin/backups')
@UseGuards(JwtAuthGuard, BackupGuard)
export class BackupController {
  constructor(
    private backups: BackupService,
    private restore: OwnerRestoreService,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** Tier-1 step-up (auth/stepup-coverage): creating, downloading or
   *  deleting a full backup is data exfiltration / destruction — a
   *  stolen-but-live session (or an impersonation token, sid-less)
   *  must re-prove the password first. List/status stay tier-0 so
   *  the panel can render; the frontend prompts + retries once. */
  private async stepUp(user: AuthedUser) {
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
  }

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
    await this.stepUp(user);
    const row = await this.backups.createManual(
      actorOf(user, req),
      req.ip,
      req.headers['user-agent'],
    );
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      fileName: row.fileName,
      sizeBytes: Number(row.sizeBytes),
      sha256: row.sha256,
      tablesCount: row.tablesCount,
      rowsTotal: Number(row.rowsTotal),
    };
  }

  @Get(':id/download')
  async download(
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // Before any file header: a STEP_UP_REQUIRED refusal must be a
    // plain JSON 403 the frontend can prompt on and retry.
    await this.stepUp(user);
    const row = await this.backups.getRow(id).catch(() => null);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Cache-Control', 'no-store');
    if (row && ['ready', 'local-only'].includes(row.status)) {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${row.fileName}"`,
      );
      res.setHeader('Content-Length', String(row.sizeBytes));
      res.setHeader('X-Backup-Sha256', row.sha256 ?? '');
    }
    try {
      await this.backups.download(
        actorOf(user, req),
        id,
        async (buf) => {
          if (!res.write(buf))
            await new Promise<void>((r) => res.once('drain', r));
        },
        req.ip,
        req.headers['user-agent'],
      );
      res.end();
    } catch (e) {
      if (!res.headersSent) {
        // لا تخرج ترويسات ملف (Content-Length/Disposition) مع خطأ JSON.
        res.removeHeader('Content-Disposition');
        res.removeHeader('Content-Length');
        res.removeHeader('X-Backup-Sha256');
        const status = (e as { status?: number }).status ?? 500;
        // رسالة عربية بس للواجهة: رسائل الخدمة العربية تمر،
        // وأي خطأ داخلي خام (إنجليزي) يتحول لرسالة عامة.
        const raw = (e as Error).message ?? '';
        const message = /[\u0600-\u06FF]/.test(raw)
          ? raw
          : 'ماقدرناش ننزّل النسخة — حاول مرة أخرى';
        res.status(status).json({ statusCode: status, message });
      } else {
        res.destroy(e as Error);
      }
    }
  }

  /** معاينة استعادة (أحمد 2026-12-19) — مالك المنصة بهويته وحده
   *  داخل الخدمة؛ الحارس العام يعدّي الممنوح admin.backup لكن
   *  الخدمة ترفضه هنا 403. بلا أي كتابة. */
  @Get('restore-history')
  async restoreHistory(@CurrentUser() user: AuthedUser) {
    return this.restore.history(user);
  }

  /* Phase 1 action registry: restore preview/execute legacy routes
     are REMOVED — backup.restore runs only through POST
     /admin/actions/backup.restore/preview|execute (owner-only +
     step-up + typed phrase + preview fingerprint + safety backup +
     independent audit, enforced by the registry executor). */
  /** Owner cancel of an in-flight restore (adv3 P1-3): exempt
   *  from the restore write gate, honoured at the next checkpoint
   *  (safety build / watermark / insert-verify batches, by
   *  abort/rollback). Adv4 P1-3: after COMMIT starts the answer
   *  is honestly too-late, never a fake accepted cancel.
   *  Owner-only via BackupGuard ('full' action). */
  @Post('restore-cancel')
  async restoreCancel(@CurrentUser() user: AuthedUser) {
    await this.stepUp(user);
    const cancelState = requestRestoreCancelState();
    return {
      cancelRequested: cancelState === 'cancel-requested',
      cancelState,
      tooLate: cancelState === 'too-late-point-of-no-return',
    };
  }

  @Delete(':id')
  async remove(
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Req() req: Request,
  ) {
    await this.stepUp(user);
    return this.backups.remove(
      actorOf(user, req),
      id,
      req.ip,
      req.headers['user-agent'],
    );
  }
}

@Module({
  imports: [UploadsModule, PushModule],
  controllers: [BackupController],
  providers: [BackupService, BackupGuard, OwnerRestoreService],
  exports: [BackupService, OwnerRestoreService],
})
export class BackupModule {}
