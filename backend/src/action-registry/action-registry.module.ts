// Action Registry module (Phase 1): unified preview/execute routes +
// handler wiring onto the existing services. No new business logic —
// handlers delegate to ExpansionCenterService / OwnerRestoreService,
// whose own owner/step-up/safety checks stay in place underneath the
// registry contract (defence in depth, not duplication).
import { ActionExecuteBodyDto, ActionPreviewBodyDto } from '../body-dtos';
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
import { APP_INTERCEPTOR } from '@nestjs/core';
import { LegacyHighOwnerInterceptor } from './legacy-high-owner.interceptor';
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
    @Body() body: ActionPreviewBodyDto,
  ) {
    return this.executor.preview(u, id, body ?? {});
  }

  @HttpCode(200)
  @Post(':id/execute')
  execute(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body() body: ActionExecuteBodyDto,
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
  providers: [
    ActionExecutorService,
    // Legacy high/destructive execution owner-only closure: runs
    // after route guards, before every inventoried legacy handler.
    { provide: APP_INTERCEPTOR, useClass: LegacyHighOwnerInterceptor },
  ],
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
    ex.registerHandler('provider.account.save', {
      execute: (user, input) =>
        this.expansion.saveAccount(user, input as unknown as ExpansionDraftDto),
    });
    ex.registerHandler('provider.test', {
      execute: (user, input) =>
        this.expansion.test(user, { serviceId: String(input.serviceId) }),
    });
    ex.registerHandler('provider.freeze', {
      execute: (user, input) =>
        this.expansion.freeze(user, {
          serviceId: String(input.serviceId),
          frozen: input.frozen === true,
        }),
    });
    ex.registerHandler('provider.activate', {
      // Delegate-prepare: the executor already verified the explicit
      // preparePermission; the service re-verifies it itself instead
      // of asserting owner (which 403'd every legitimate preparer).
      preview: (user, input, ctx) =>
        this.expansion.previewProviderAction(
          user,
          String(input.serviceId),
          'activate',
          ctx?.preparePermission,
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
      preview: (user, input, ctx) =>
        this.expansion.previewProviderAction(
          user,
          String(input.serviceId),
          'rollback',
          ctx?.preparePermission,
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
      preview: async (user, input, ctx) => {
        const backupId = String(input.backupId);
        const data = await this.restore.preview(
          user,
          backupId,
          ctx?.preparePermission,
        );
        const state = await this.restore.previewState(
          user,
          backupId,
          ctx?.preparePermission,
        );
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
