// Jobs board (fix round 8, 2026-11-28): the frontend carried JOBS_SEED
// locally only — jobs were never server data, so they could not be posted
// or applied to. Jobs belong to a vendor (the employer); one application
// per user per job (unique index -> 409 on duplicate); seeker profiles are
// the public «باحثون عن عمل» list. No payment, no fees.
import {
  Module, Injectable, Controller, Get, Post, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, ConflictException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, QueryFailedError, ILike } from 'typeorm';
import { IsString, IsOptional, IsNumber } from 'class-validator';
import { Job, JobApplication, SeekerProfile, Vendor, User } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { JOBS_R8 } from '../round8-seed-data';

export class CreateJobDto {
  @IsString() vendorId!: string;
  @IsString() title!: string;
  @IsOptional() @IsString() companyName?: string;
  @IsOptional() @IsString() location?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsString() salaryText?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() specialization?: string;
}
export class ApplyJobDto {
  @IsString() name!: string;
  @IsString() phone!: string;
  @IsOptional() @IsString() notes?: string;
}
export class CreateSeekerDto {
  @IsString() name!: string;
  @IsString() title!: string;
  @IsOptional() @IsString() specialization?: string;
  @IsOptional() @IsString() experience?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() notes?: string;
}

function presentJob(j: Job) {
  return {
    id: j.id, title: j.title, companyName: j.companyName, vendorId: j.vendorId,
    location: j.location ?? null, type: j.type ?? null,
    salaryText: j.salaryText ?? null, description: j.description ?? null,
    specialization: j.specialization ?? null, createdAt: j.createdAt,
  };
}

@Injectable()
export class JobsService {
  constructor(
    @InjectRepository(Job) private jobs: Repository<Job>,
    @InjectRepository(JobApplication) private apps: Repository<JobApplication>,
    @InjectRepository(SeekerProfile) private seekers: Repository<SeekerProfile>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
  ) {}

  /** Round-8 boot heal: seed the 4 frontend JOBS_SEED jobs when the jobs
   *  table is EMPTY (same pattern as the round-6 orphan cleanup — it
   *  never touches existing rows). Runs on boot and lazily on the first
   *  GET /jobs, so the live DB gets them even if a boot heal was skipped.
   *  Vendor lookup is by nameAr (live ids are UUIDs, not biz ids). */
  async healJobsSeed() {
    const count = await this.jobs.count();
    if (count > 0) return { seeded: false, reason: 'jobs already exist', count };
    const vendors = await this.vendors.find();
    const byName = new Map(vendors.map((v) => [v.nameAr, v]));
    let inserted = 0;
    for (const j of JOBS_R8) {
      const v = byName.get(j.vendorName);
      if (!v) continue;
      await this.jobs.save(this.jobs.create({
        vendorId: v.id, title: j.title, companyName: j.companyName,
        location: j.location, salaryText: j.salaryText,
        description: j.description, specialization: j.specialization,
      }));
      inserted++;
    }
    return { seeded: true, inserted };
  }

  async listJobs(specialization?: string, q?: string) {
    await this.healJobsSeed();
    const where: Record<string, unknown> = {};
    if (specialization) where.specialization = specialization;
    let list: Job[];
    if (q) {
      const like = `%${q}%`;
      list = await this.jobs.find({
        where: [
          { ...where, title: ILike(like) },
          { ...where, companyName: ILike(like) },
          { ...where, description: ILike(like) },
        ],
        order: { createdAt: 'DESC' },
      });
    } else {
      list = await this.jobs.find({ where, order: { createdAt: 'DESC' } });
    }
    return list.map(presentJob);
  }

  async getJob(id: string) {
    const j = await this.jobs.findOne({ where: { id } });
    if (!j) throw new NotFoundException('Job not found');
    return presentJob(j);
  }

  /** A vendor posts a job for ONE of his own businesses (admin: any).
   *  companyName defaults to the vendor's nameAr. */
  async createJob(user: AuthedUser, dto: CreateJobDto) {
    const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (user.role !== 'admin' && v.ownerId !== user.id) {
      throw new ForbiddenException('Not your vendor');
    }
    const saved = await this.jobs.save(this.jobs.create({
      vendorId: v.id, title: dto.title,
      companyName: dto.companyName ?? v.nameAr,
      location: dto.location, type: dto.type,
      salaryText: dto.salaryText, description: dto.description,
      specialization: dto.specialization,
    }));
    return presentJob(saved);
  }

  /** Apply to a job. One application per user per job: the unique index
   *  on (jobId, userId) makes a second application a 409 — checked
   *  first for a clean message, and the DB constraint is the backstop
   *  against a race. */
  async applyJob(jobId: string, user: AuthedUser, dto: ApplyJobDto) {
    const j = await this.jobs.findOne({ where: { id: jobId } });
    if (!j) throw new NotFoundException('Job not found');
    const existing = await this.apps.findOne({ where: { jobId, userId: user.id } });
    if (existing) throw new ConflictException('You already applied to this job');
    try {
      const saved = await this.apps.save(this.apps.create({
        jobId, userId: user.id, name: dto.name, phone: dto.phone, notes: dto.notes,
      }));
      return {
        id: saved.id, jobId, jobTitle: j.title, companyName: j.companyName,
        name: saved.name, phone: saved.phone, notes: saved.notes ?? null,
        createdAt: saved.createdAt,
      };
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        throw new ConflictException('You already applied to this job');
      }
      throw e;
    }
  }

  async myApplications(user: AuthedUser) {
    const list = await this.apps.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } });
    if (!list.length) return [];
    const jobs = await this.jobs.find({ where: list.map((a) => ({ id: a.jobId })) });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    return list.map((a) => ({
      id: a.id, jobId: a.jobId,
      jobTitle: byId.get(a.jobId)?.title ?? null,
      companyName: byId.get(a.jobId)?.companyName ?? null,
      name: a.name, phone: a.phone, notes: a.notes ?? null, createdAt: a.createdAt,
    }));
  }

  listSeekers(specialization?: string) {
    return this.seekers.find({
      where: specialization ? { specialization } : {},
      order: { createdAt: 'DESC' },
    });
  }

  async createSeeker(user: AuthedUser, dto: CreateSeekerDto) {
    return this.seekers.save(this.seekers.create({ userId: user.id, ...dto }));
  }
}

@Controller('jobs')
export class JobsController {
  constructor(private svc: JobsService) {}

  /** Public job board. ?specialization= exact match, ?q= free text over
   *  title / company / description. */
  @Get() list(@Query('specialization') specialization?: string, @Query('q') q?: string) {
    return this.svc.listJobs(specialization, q);
  }
  /** Public seeker list (?specialization= filter). Registered BEFORE
   *  :id so 'seekers' is never read as a job id. */
  @Get('seekers') seekers(@Query('specialization') specialization?: string) {
    return this.svc.listSeekers(specialization);
  }
  /** The caller's own applications (job title + company attached). */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('jobs.apply')
  @Get('applications/mine') mine(@CurrentUser() u: AuthedUser) {
    return this.svc.myApplications(u);
  }
  @Get(':id') get(@Param('id') id: string) { return this.svc.getJob(id); }
  /** Vendor (own business) or admin posts a job. */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('jobs.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateJobDto) {
    return this.svc.createJob(u, dto);
  }
  /** Apply to a job (201; 409 on a duplicate application by the same user). */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('jobs.apply')
  @Post(':id/apply') apply(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ApplyJobDto) {
    return this.svc.applyJob(id, u, dto);
  }
  /** Any signed-in user publishes his seeker profile. */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('seekers.create')
  @Post('seekers') createSeeker(@CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateSeekerDto) {
    return this.svc.createSeeker(u, dto);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Job, JobApplication, SeekerProfile, Vendor, User])],
  providers: [JobsService],
  controllers: [JobsController],
  exports: [JobsService],
})
export class JobsModule {}
