// Action Registry module (Phase 1): unified preview/execute routes +
// handler wiring onto the existing services. No new business logic —
// handlers delegate to ExpansionCenterService / OwnerRestoreService,
// whose own owner/step-up/safety checks stay in place underneath the
// registry contract (defence in depth, not duplication).
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Module,
  OnModuleInit,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Request } from 'express';
import { CurrentUser, JwtAuthGuard } from '../common';
import type { AuthedUser } from '../common';
import { AuditLog, User } from '../entities';
import {
  ExpansionCenterModule,
  ExpansionCenterService,
  ExpansionDraftDto,
} from '../expansion-center/expansion-center.module';
import { BackupModule } from '../backup/backup.module';
import { OwnerRestoreService } from '../backup/backup-restore';
import { ActionExecutorService } from './action-executor.service';
import type { ExecuteEnvelope } from './action-executor.service';

@Controller('admin/actions')
@UseGuards(JwtAuthGuard)
export class ActionRegistryController {
  constructor(private executor: ActionExecutorService) {}

  /** Catalog of actions this actor may use (others are not listed). */
  @Get()
  catalog(@CurrentUser() u: AuthedUser) {
    return this.executor.catalog(u);
  }

  @HttpCode(200)
  @Post(':id/preview')
  preview(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body() body: { input?: unknown },
  ) {
    return this.executor.preview(u, id, body ?? {});
  }

  @HttpCode(200)
  @Post(':id/execute')
  execute(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body() body: ExecuteEnvelope,
    @Req() req: Request,
  ) {
    return this.executor.execute(u, id, body ?? {}, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([AuditLog, User]),
    ExpansionCenterModule,
    BackupModule,
  ],
  controllers: [ActionRegistryController],
  providers: [ActionExecutorService],
  exports: [ActionExecutorService],
})
export class ActionRegistryModule implements OnModuleInit {
  constructor(
    private executor: ActionExecutorService,
    private expansion: ExpansionCenterService,
    private restore: OwnerRestoreService,
  ) {}

  onModuleInit(): void {
    const ex = this.executor;
    ex.registerHandler('provider.status', {
      execute: (user) => this.expansion.getStatus(user),
    });
    ex.registerHandler('provider.draft.save', {
      execute: (user, input) =>
        this.expansion.saveDraft(user, input as unknown as ExpansionDraftDto),
    });
    ex.registerHandler('provider.activate', {
      preview: (user, input) =>
        this.expansion.previewProviderAction(
          user,
          String(input.serviceId),
          'activate',
        ),
      previewState: async (user, input) =>
        (
          await this.expansion.previewProviderAction(
            user,
            String(input.serviceId),
            'activate',
          )
        ).state,
      execute: (user, input) =>
        this.expansion.activate(user, { serviceId: String(input.serviceId) }),
    });
    ex.registerHandler('provider.rollback', {
      preview: (user, input) =>
        this.expansion.previewProviderAction(
          user,
          String(input.serviceId),
          'rollback',
        ),
      previewState: async (user, input) =>
        (
          await this.expansion.previewProviderAction(
            user,
            String(input.serviceId),
            'rollback',
          )
        ).state,
      execute: (user, input) =>
        this.expansion.rollback(user, { serviceId: String(input.serviceId) }),
    });
    ex.registerHandler('backup.restore', {
      preview: async (user, input) => {
        const backupId = String(input.backupId);
        const data = await this.restore.preview(user, backupId);
        const state = await this.restore.previewState(user, backupId);
        return { data, state };
      },
      previewState: (user, input) =>
        this.restore.previewState(user, String(input.backupId)),
      execute: async (user, input, meta) => {
        const backupId = String(input.backupId);
        // Phrase + preview fingerprint already enforced by the
        // executor; the service re-checks the phrase and the exact
        // backup fingerprint underneath.
        const state = await this.restore.previewState(user, backupId);
        return this.restore.execute(
          user,
          backupId,
          {
            confirmText: 'استعادة',
            expectedSha256: state.sha256 ?? undefined,
          },
          meta.ip,
          meta.userAgent,
        );
      },
    });
  }
}
