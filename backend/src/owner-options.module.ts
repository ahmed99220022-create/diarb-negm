// Owner feature options API (Ahmed 2026-12-15): one registry where
// the owner enables/disables every wired option, permanently or for
// a duration (automatic revert on expiry — see owner-options.ts).
// Storage is the existing app_config table (key `owner_options`):
// no new table, so no migration and no RLS change. Every write is
// owner-or-admin.config-granted (same rule as POST /admin/config),
// step-up gated, and audit-logged in the same transaction.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Param,
  Body,
  UseGuards,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import {
  TypeOrmModule,
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AppConfig, AuditLog, Category } from './entities';
import { JwtAuthGuard, CurrentUser } from './common';
import type { AuthedUser } from './common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGranted,
  assertPlatformOwnerOnly,
} from './rbac';
import { assertStepUpFor } from './auth/session-revoke';
import {
  OWNER_OPTION_DEFS,
  OWNER_OPTION_BY_KEY,
  OWNER_OPTIONS_KEY,
  applyOwnerOptionUpdate,
  effectiveOption,
  parseOwnerOptionsStore,
  MAX_OVERRIDE_MINUTES,
} from './owner-options';
import type { OwnerOptionsStore } from './owner-options';

export class OwnerOptionUpdateDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsIn(['permanent', 'timed', 'clear_override']) mode!:
    'permanent' | 'timed' | 'clear_override';
  @IsOptional() @IsString() @MaxLength(40) startsAt?: string;
  @IsOptional() @IsString() @MaxLength(40) endsAt?: string;
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_OVERRIDE_MINUTES)
  durationMinutes?: number;
}

@Injectable()
export class OwnerOptionsService {
  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(Category) private categories: Repository<Category>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** Legacy news_visible seeds the news_section base until the owner
   *  first writes it through the registry. */
  private async loadStore(): Promise<OwnerOptionsStore> {
    const row = await this.config.findOne({
      where: { key: OWNER_OPTIONS_KEY },
    });
    const store = parseOwnerOptionsStore(row?.value);
    if (!store.news_section) {
      const legacy = await this.config.findOne({
        where: { key: 'news_visible' },
      });
      const visible =
        (legacy?.value as { visible?: unknown } | undefined)?.visible === true;
      if (visible) store.news_section = { baseEnabled: true, override: null };
    }
    return store;
  }

  private present(store: OwnerOptionsStore, now = new Date()) {
    return OWNER_OPTION_DEFS.map((def) => {
      const eff = effectiveOption(def.key, store, now);
      const st = store[def.key] ?? null;
      return {
        key: def.key,
        labelAr: def.labelAr,
        descriptionAr: def.descriptionAr,
        groupAr: def.groupAr,
        defaultEnabled: def.defaultEnabled,
        dependsOn: def.dependsOn,
        baseEnabled: st ? st.baseEnabled : def.defaultEnabled,
        override: st?.override ?? null,
        enabled: eff.enabled,
        ownEnabled: eff.ownEnabled,
        source: eff.source,
        blockedBy: eff.blockedBy,
        overrideActive: eff.overrideActive,
        overrideUpcoming: eff.overrideUpcoming,
        updatedBy: st?.updatedBy ?? null,
        updatedAt: st?.updatedAt ?? null,
      };
    });
  }

  async list(admin: AuthedUser) {
    await assertOwnerOrGranted(this.ds, admin, ['admin.config']);
    return {
      options: this.present(await this.loadStore()),
      serverNow: new Date().toISOString(),
    };
  }

  async update(key: string, dto: OwnerOptionUpdateDto, admin: AuthedUser) {
    if (!OWNER_OPTION_BY_KEY.has(key))
      throw new BadRequestException('خيار غير معروف');
    await assertOwnerOrGranted(this.ds, admin, ['admin.config']);
    // Dynamic-API audit P1-2 (2026-12-21): news_section is a
    // section enable/disable, owner-only like the category toggle
    // and the news_visible config key — a delegate must not undo
    // the owner's hidden-news decision through this registry.
    if (key === 'news_section')
      await assertPlatformOwnerOnly(
        this.ds,
        admin,
        'إظهار أو إخفاء قسم الأخبار قرار مالك المنصة بس',
      );
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    const now = new Date();
    const result = await this.ds.transaction(async (mgr) => {
      const cfgRepo = mgr.getRepository(AppConfig);
      // Verify 2026-12-15: app_config.key has no unique constraint,
      // so SELECT ... FOR UPDATE on a not-yet-existing row locks
      // nothing — two concurrent FIRST writes could insert duplicate
      // owner_options rows and enforcement findOne might read the
      // stale one. An advisory xact lock serialises first creation.
      await mgr.query<unknown[]>('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'owner_options_registry',
      ]);
      // Row lock so two owner tabs cannot lose each other's update.
      const locked = await mgr.query<Array<{ id: string; value: unknown }>>(
        'SELECT id, value FROM app_config WHERE key = $1 FOR UPDATE',
        [OWNER_OPTIONS_KEY],
      );
      let store = parseOwnerOptionsStore(locked[0]?.value);
      if (!store.news_section && key === 'news_section') {
        const legacy = await cfgRepo.findOne({
          where: { key: 'news_visible' },
        });
        if (
          (legacy?.value as { visible?: unknown } | undefined)?.visible === true
        ) {
          store = {
            ...store,
            news_section: { baseEnabled: true, override: null },
          };
        }
      }
      let applied: ReturnType<typeof applyOwnerOptionUpdate>;
      try {
        applied = applyOwnerOptionUpdate(
          store,
          key,
          {
            enabled: dto.enabled as boolean,
            mode: dto.mode,
            startsAt: dto.startsAt ?? null,
            endsAt: dto.endsAt ?? null,
            durationMinutes: dto.durationMinutes ?? null,
          },
          admin.id,
          now,
        );
      } catch (e) {
        throw new BadRequestException(
          e instanceof Error ? e.message : 'تعديل غير صحيح',
        );
      }
      const value = { options: applied.store };
      // Heal any pre-existing duplicate rows to the same value so a
      // findOne on enforcement can never read a stale copy.
      if (locked[0]) {
        for (const row of locked)
          await cfgRepo.update({ id: row.id }, { value });
      } else {
        await cfgRepo.save(
          cfgRepo.create({
            key: OWNER_OPTIONS_KEY,
            value,
            description:
              'Owner feature options registry (on/off + timed overrides)',
          }),
        );
      }
      // Permanent news toggle keeps the legacy key + category in step
      // (one truth whichever screen the owner used). Timed news is
      // enforced from the registry on public-settings + GET /news.
      if (key === 'news_section' && dto.mode === 'permanent') {
        const visible = applied.after.baseEnabled;
        const legacy = await cfgRepo.findOne({
          where: { key: 'news_visible' },
        });
        if (legacy)
          await cfgRepo.update({ id: legacy.id }, { value: { visible } });
        else
          await cfgRepo.save(
            cfgRepo.create({
              key: 'news_visible',
              value: { visible },
              description:
                'News section visibility (mirrors owner option news_section).',
            }),
          );
        const news = await mgr
          .getRepository(Category)
          .findOne({ where: { slug: 'news' } });
        if (news && news.isActive !== visible) {
          news.isActive = visible;
          await mgr.getRepository(Category).save(news);
        }
      }
      await mgr.getRepository(AuditLog).save(
        mgr.getRepository(AuditLog).create({
          actorId: admin.id,
          action: 'owner_option.updated',
          resourceType: 'owner_option',
          resourceId: key,
          resourceName: OWNER_OPTION_BY_KEY.get(key)!.labelAr,
          details: {
            mode: dto.mode,
            before: applied.before,
            after: applied.after,
            effectiveAfter: effectiveOption(key, applied.store, now).enabled,
          },
        }),
      );
      return applied.store;
    });
    return { options: this.present(result, now), serverNow: now.toISOString() };
  }
}

@Controller('admin/owner-options')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OwnerOptionsController {
  constructor(private svc: OwnerOptionsService) {}

  @RequirePermissions('admin.config')
  @Get()
  list(@CurrentUser() u: AuthedUser) {
    return this.svc.list(u);
  }

  @RequirePermissions('admin.config')
  @Post(':key')
  update(
    @Param('key') key: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: OwnerOptionUpdateDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.update(key, dto, u);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([AppConfig, AuditLog, Category])],
  controllers: [OwnerOptionsController],
  providers: [OwnerOptionsService],
})
export class OwnerOptionsModule {}
