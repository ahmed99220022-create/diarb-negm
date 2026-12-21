// Jobs board (fix round 8, 2026-11-28): the frontend carried JOBS_SEED
// locally only — jobs were never server data, so they could not be posted
// or applied to. Jobs belong to a vendor (the employer); one application
// per user per job (unique index -> 409 on duplicate); seeker profiles are
// the public «باحثون عن عمل» list. No payment, no fees.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { prepareNotification } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  QueryFailedError,
  DataSource,
  In,
  MoreThanOrEqual,
} from 'typeorm';
import { IsString, IsOptional, IsIn, MaxLength } from 'class-validator';
import {
  Job,
  JobApplication,
  SeekerProfile,
  Vendor,
  Category,
  User,
  Notification,
  AuditLog,
  VendorTeamMember,
  AppConfig,
} from '../entities';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import {
  JwtAuthGuard,
  OptionalJwtGuard,
  CurrentUser,
  isEgyptianMobile,
  normalizeEgyptianPhone,
  escapeLikePattern,
} from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  scopedStaffMayAccessVendor,
  effectivePermissions,
  staffMayReadAll,
  teamRowGrantsWithToggles,
} from '../rbac';
import { JOBS_R8 } from '../round8-seed-data';
import {
  ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR,
  assertActivityNotFrozen,
  isActivityFrozen,
  shouldSuppressFrozenNotification,
} from '../commission-freeze';
import { parsePagination } from '../pagination';
import {
  activationPowersOn,
  normalizePendingTerms,
} from '../vendor-activation';
import { dayStr } from '../common';
import { HttpException } from '@nestjs/common';
import { isCategoryActive } from '../category-gates';
import { sniffImageType, sanitizeImageBytes } from '../image-sanitize';
import { inflateSync } from 'zlib';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CV type verification by MAGIC BYTES + structure (P2-5).
 *  Accepted: PDF (no active-content markers), DOCX (real ZIP
 *  central directory carrying [Content_Types].xml +
 *  word/document.xml and NO macro parts), JPEG/PNG/WebP (dimension
 *  caps + metadata stripped, P2-2/P2-3). Legacy .doc (OLE2) is
 *  refused in both directions: it can carry macros and cannot be
 *  inspected here, and the frontend no longer offers it. The old
 *  DOCX check was a substring search — a DOCM with
 *  vbaProject.bin passed it. */
export function zipEntryNames(buf: Buffer): string[] | null {
  // Locate End Of Central Directory (bounded comment scan).
  let eocd = -1;
  for (
    let i = buf.length - 22;
    i >= Math.max(0, buf.length - 22 - 65536);
    i--
  ) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  if (count > 500) return null;
  let p = buf.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    if (nameLen > 512 || p + 46 + nameLen > buf.length) return null;
    names.push(buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}
const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export function sniffCvType(buf: Buffer): string | null {
  if (!buf || buf.length < 4) return null;
  if (buf.toString('ascii', 0, 5) === '%PDF-') {
    // Active content: scripts / auto-open actions / launchers.
    // (Compressed object streams can hide these — the employer
    // still opens an untrusted PDF; this removes the plain-text
    // payloads and the frontend opens it as a document, never
    // inline HTML.)
    const text = buf.toString('latin1');
    if (/\/(JavaScript|JS|OpenAction|AA|Launch|EmbeddedFiles)\b/.test(text))
      return null;
    // Coverage P2-5: compressed object/content streams can hide
    // the same markers — inflate every Flate stream (bounded) and
    // scan the plain text too; a stream that will not inflate is
    // left to the reader, never trusted here.
    let idx = 0;
    let scanned = 0;
    while (scanned < 64) {
      const st = text.indexOf('stream', idx);
      if (st === -1) break;
      let start = st + 6;
      if (text[start] === '\r') start++;
      if (text[start] === '\n') start++;
      const en = text.indexOf('endstream', start);
      if (en === -1) break;
      idx = en + 9;
      scanned++;
      try {
        const inflated = inflateSync(buf.subarray(start, en), {
          maxOutputLength: 8 * 1024 * 1024,
        }).toString('latin1');
        if (
          /\/(JavaScript|JS|OpenAction|AA|Launch|EmbeddedFiles)\b/.test(
            inflated,
          )
        )
          return null;
      } catch {
        /* not a Flate stream (image data etc.) */
      }
    }
    return 'application/pdf';
  }
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  ) {
    const names = zipEntryNames(buf);
    if (!names) return null;
    const lower = names.map((n) => n.toLowerCase());
    const hasDoc = lower.includes('word/document.xml');
    const hasTypes = lower.includes('[content_types].xml');
    const hasMacro = lower.some(
      (n) =>
        n.includes('vbaproject') ||
        n.includes('vbadata') ||
        n.includes('/macros/') ||
        n.endsWith('.bin'),
    );
    return hasDoc && hasTypes && !hasMacro ? DOCX_MIME : null;
  }
  return sniffImageType(buf);
}

const CV_MIME_ALIASES: Record<string, string[]> = {
  'application/pdf': ['application/pdf'],
  [DOCX_MIME]: [DOCX_MIME, 'application/zip', 'application/octet-stream'],
  'image/jpeg': ['image/jpeg', 'image/jpg'],
  'image/png': ['image/png'],
  'image/webp': ['image/webp'],
};

/** P2-6: the declared 2 MB CV file must actually fit the JSON
 *  body: base64 inflates it ~37%, so the apply route gets a
 *  route-scoped 3.2 MB JSON limit (json-body.ts) and this cap is
 *  the real file-size promise both sides state. */
export const CV_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Validate a CV data URL; returns the canonical data URL to store
 *  (declared MIME rewritten to the sniffed type, image metadata
 *  stripped) or throws Arabic 400. */
export function validateCvDataUrl(cvData: string): string {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(cvData.trim());
  if (!m) {
    throw new BadRequestException(
      'ملف السيرة الذاتية غير صالح — ارفع ملف PDF أو Word ‏(.docx) أو صورة',
    );
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  } catch {
    throw new BadRequestException(
      'ملف السيرة الذاتية غير صالح — ارفع ملف PDF أو Word ‏(.docx) أو صورة',
    );
  }
  if (!buf.length || buf.length > CV_MAX_FILE_BYTES) {
    throw new BadRequestException('ملف السيرة الذاتية كبير أوي — أقصاه 2 ميجا');
  }
  const sniffed = sniffCvType(buf);
  const declared = m[1].trim().toLowerCase();
  if (!sniffed || !(CV_MIME_ALIASES[sniffed] ?? []).includes(declared)) {
    throw new BadRequestException(
      'نوع ملف السيرة الذاتية غير مقبول — ارفع ملف PDF أو Word ‏(.docx) بلا ماكرو أو صورة صحيحة',
    );
  }
  if (sniffed.startsWith('image/')) {
    const clean = sanitizeImageBytes(buf);
    if (!clean) {
      throw new BadRequestException(
        'صورة السيرة الذاتية مش مقروءة أو أبعادها كبيرة أوي — جرّب صورة تانية',
      );
    }
    buf = clean;
  }
  return `data:${sniffed};base64,${buf.toString('base64')}`;
}

export class CreateJobDto {
  @IsString() @MaxLength(128) vendorId!: string;
  @IsString() @MaxLength(255) title!: string;
  @IsOptional() @IsString() @MaxLength(255) companyName?: string;
  @IsOptional() @IsString() @MaxLength(255) location?: string;
  @IsOptional() @IsString() @MaxLength(255) type?: string;
  @IsOptional() @IsString() @MaxLength(255) salaryText?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(255) specialization?: string;
}
export class ApplyJobDto {
  @IsString() @MaxLength(255) name!: string;
  @IsString() @MaxLength(32) phone!: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  /** R35 (S4-D03/D-55): the CV filename the applicant attached… */
  @IsOptional() @IsString() @MaxLength(255) cv?: string;
  /** …and the CV FILE itself as a data URL (text column — the file
   *  content, not just its name; capped at 2 MB by the frontend,
   *  3,000,000 chars here as the backstop). */
  @IsOptional() @IsString() @MaxLength(3000000) cvData?: string;
  @IsOptional() @IsString() @MaxLength(5000) summary?: string;
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** R35 (S4-D04): vendor edit of his own job — every field optional,
 *  at least the title/salary the form always sends. */
export class UpdateJobDto {
  @IsOptional() @IsString() @MaxLength(255) title?: string;
  @IsOptional() @IsString() @MaxLength(255) companyName?: string;
  @IsOptional() @IsString() @MaxLength(255) location?: string;
  @IsOptional() @IsString() @MaxLength(255) type?: string;
  @IsOptional() @IsString() @MaxLength(255) salaryText?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(255) specialization?: string;
}
/** R35 (S4-D02): the employer sets an application's review status. */
export class UpdateApplicationDto {
  @IsString() @IsIn(['review', 'accepted', 'rejected']) status!:
    'review' | 'accepted' | 'rejected';
}
/** Fix round 10 (J-1/J-7): the frontend seeker form sends
 *  {name, specialization, area, phone, note} — NO `title` at all, so
 *  the old DTO (title required, no area/note) 400'd EVERY seeker
 *  submit, and the whitelist silently dropped area + note even when
 *  the call got through. `title` is now optional (derived from the
 *  specialization when missing); `area` and `note` are accepted,
 *  stored and returned. `note` is the frontend's field name; the
 *  column stays `notes` (both names are returned). */
export class CreateSeekerDto {
  @IsString() @MaxLength(255) name!: string;
  @IsOptional() @IsString() @MaxLength(255) title?: string;
  @IsOptional() @IsString() @MaxLength(255) specialization?: string;
  @IsOptional() @IsString() @MaxLength(5000) experience?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(255) area?: string;
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

// شكل الوظيفة كما تُرسل للواجهة (بلا حقول داخلية).
function presentJob(j: Job) {
  // الأصل حرفيًا في حقله والترجمة في حقلها المنفصل *En — اختيار
  // لغة المشاهد يعرض من الحقلين ولا يستبدل الأصل بترجمته.
  return {
    id: j.id,
    title: j.title,
    titleAr: j.titleAr ?? null,
    titleEn: j.titleEn ?? null,
    companyName: j.companyName,
    companyNameAr: j.companyNameAr ?? null,
    companyNameEn: j.companyNameEn ?? null,
    vendorId: j.vendorId,
    location: j.location ?? null,
    locationAr: j.locationAr ?? null,
    locationEn: j.locationEn ?? null,
    type: j.type ?? null,
    typeAr: j.typeAr ?? null,
    typeEn: j.typeEn ?? null,
    salaryText: j.salaryText ?? null,
    salaryTextAr: j.salaryTextAr ?? null,
    salaryTextEn: j.salaryTextEn ?? null,
    description: j.description ?? null,
    descriptionAr: j.descriptionAr ?? null,
    descriptionEn: j.descriptionEn ?? null,
    specialization: j.specialization ?? null,
    specializationAr: j.specializationAr ?? null,
    specializationEn: j.specializationEn ?? null,
    createdAt: j.createdAt,
  };
}

/** Fix round 10 (J-1/J-7): seeker rows carry `area` and `note`
 *  (the frontend's field name) as well as the stored `notes` — the
 *  list used to return the raw row, so a stored note was only visible
 *  as `notes` while the form sends/reads `note`. */
// شكل ملف الباحث عن عمل كما يُرسل للواجهة. أحمد 2026-12-09
// (3 تعديلات — أرقام للمسجلين بس): رقم الباحث لا يظهر للضيف
// أبدًا — null + phoneVisible: false؛ أي مسجَّل يشوفه زي قبل كده.
function presentSeeker(s: SeekerProfile, phoneVisible = false) {
  return {
    id: s.id,
    userId: s.userId,
    name: s.name,
    title: s.title,
    titleAr: s.titleAr ?? null,
    titleEn: s.titleEn ?? null,
    specialization: s.specialization ?? null,
    specializationAr: s.specializationAr ?? null,
    specializationEn: s.specializationEn ?? null,
    experience: s.experience ?? null,
    experienceAr: s.experienceAr ?? null,
    experienceEn: s.experienceEn ?? null,
    phone: phoneVisible ? (s.phone ?? null) : null,
    phoneVisible,
    area: s.area ?? null,
    notes: s.notes ?? null,
    note: s.notes ?? null,
    createdAt: s.createdAt,
  };
}

/** Scalar id text: strings pass, numbers stringify, objects never
 *  become '[object Object]' in a comparison or a push tag. */
function scalarIdText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}

@Injectable()
export class JobsService {
  constructor(
    private push: PushService,
    @InjectRepository(Job) private jobs: Repository<Job>,
    @InjectRepository(JobApplication) private apps: Repository<JobApplication>,
    @InjectRepository(SeekerProfile) private seekers: Repository<SeekerProfile>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** R64 (D5) — صف تدقيق واحد لكل حذف (الأسماء فقط، لا قيم)؛ اسم
   *  الفاعل يُخزن وقت الكتابة حتى لا تظهر قائمة التدقيق بهوية عارية. */
  private async log(
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    // Coverage P1-11: audit/notify after a landed mutation are
    // best-effort — their failure must never 500 a succeeded write
    // (retry then collides with duplicate/404).
    try {
      await this.logInner(actorId, action, resourceType, resourceId, details);
    } catch {
      /* best effort */
    }
  }
  private async logInner(
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = actorId
      ? await this.users.findOne({ where: { id: actorId } })
      : null;
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType,
        resourceId,
        details,
        resourceName:
          (details.title as string) ?? (details.name as string) ?? null,
      }),
    );
  }

  /** R35 (S11-D-04 / S4-D-07) — jobs had ZERO notify calls: a job
   *  application, a new job post, or a seeker profile never reached
   *  the owner's bell. Same notify/notifyAdmins pattern as commerce. */
  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    try {
      await this.notifyInner(userId, type, titleAr, bodyAr, data);
    } catch {
      /* Coverage P1-11: best-effort bell — see log(). */
    }
  }
  private async notifyInner(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    // تجميد النشاط (أحمد 2026-12-11): إشعارات النشاط تتكتم عن
    // التاجر المجمّد وفريقه — المستحقات والتجميد/فكه بس اللي توصل.
    if (await shouldSuppressFrozenNotification(this.ds, userId, type, data))
      return;
    // FINISH-LINE (notifications-audit — fill-test sender labels):
    // derive the bell's «من:» sender once, from data the call sites
    // already carry: a notice TO the customer is FROM the merchant;
    // any other notice carrying a customerName is FROM that customer.
    // An explicit data.senderName always wins.
    const d: Record<string, unknown> = { ...data };
    if (d.senderName == null) {
      if (
        d.customerId != null &&
        scalarIdText(d.customerId) === String(userId) &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    // R4-D454 (train 22): stamp event identity on the prepared data so
    // an explicit row from this module also suppresses the work mirror.
    await stampNotificationEventKey(this.ds, type, _prep.data);
    await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        titleAr,
        bodyAr,
        data: _prep.data,
      }),
    );
    // F32 (notifs-matrix) — every bell row ALSO gets a best-effort web
    // push (commerce had this since R60; the other modules only wrote
    // the in-app row, so ticket replies, vendor approvals, job and
    // subscription notices never woke a device). Failure isolation is
    // MANDATORY: a push failure — including unconfigured VAPID
    // (sendToUser throws 503 push-not-configured) — must NEVER fail
    // the transition that called notify. Swallow everything.
    const oid = scalarIdText(data.orderId);
    const bid = scalarIdText(data.bookingId);
    const tag = oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined;
    try {
      await this.push.sendToUser(userId, {
        title: titleAr,
        body: bodyAr,
        url: _prep.url,
        tag,
      });
    } catch {
      // Best-effort only: the bell row above is the durable record.
    }
    // R4-D417: مرآة الشغل — الوحدة كانت بلا مرآة فإشعارات الموظف/
    // المندوب لا تصل تاجره/شركته.
    await dispatchWorkMirror(
      this.ds,
      this.notifications,
      (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
      userId,
      type,
      titleAr,
      bodyAr,
      _prep.data,
    );
  }
  private async notifyAdmins(
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
    skip: string[] = [],
  ) {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    for (const a of admins) {
      if (skip.includes(a.id)) continue;
      await this.notify(a.id, type, titleAr, bodyAr, data).catch(
        () => undefined,
      );
    }
  }

  /** Classifieds-extra P1-3: نشاط الوظيفة العام لازم يكون
   *  معتمَدًا وصلاحياته مفعّلة وغير مجمّد — غير المعتمَد/الموقوف/
   *  المرفوض لا ينشر ولا يظهر ولا يستقبل تقديمات. */
  private vendorMayPublishJobs(v: Vendor | null | undefined): boolean {
    if (!v) return false;
    return (
      v.status === 'approved' &&
      !isActivityFrozen(v) &&
      activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        dayStr(new Date())!,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      )
    );
  }
  private assertVendorMayPublishJobs(v: Vendor, user: AuthedUser): void {
    if (user.role === 'admin') return;
    assertActivityNotFrozen(v);
    if (!this.vendorMayPublishJobs(v)) {
      throw new ForbiddenException(
        'النشاط لسه مش معتمد أو صلاحياته مش مفعّلة — الوظائف بتتنشر بعد اعتماد النشاط وتفعيل صلاحيات التاجر',
      );
    }
  }
  /** Round-8 boot heal: seed the 4 frontend JOBS_SEED jobs when the jobs
   *  table is EMPTY (same pattern as the round-6 orphan cleanup — it
   *  never touches existing rows). Runs on boot and lazily on the first
   *  GET /jobs, so the live DB gets them even if a boot heal was skipped.
   *  Vendor lookup is by nameAr (live ids are UUIDs, not biz ids). */
  // بذرة الإصلاح: تأكد من وجود وظائف تجريبية دون تكرارها إن وُجدت.
  async healJobsSeed() {
    // Coverage P1-4: seed ONCE ever. A durable marker in
    // app_config records that seeding already happened (or that
    // real jobs existed), so an owner who deletes every job does
    // NOT get the seed jobs resurrected by the next boot/GET, and
    // listJobs no longer takes an advisory lock on every public
    // read (boot-only now). Seed vendors must themselves be
    // eligible publishers (approved/unfrozen/activated, sections
    // on) — name match alone never publishes.
    const MARKER = 'jobs_seed_done';
    const run = async (
      jobsRepo: Repository<Job>,
      vendorsRepo: Repository<Vendor>,
      configRepo: Repository<AppConfig> | null,
    ) => {
      const marker = configRepo
        ? await configRepo.findOne({ where: { key: MARKER } }).catch(() => null)
        : null;
      if (marker) return { seeded: false, reason: 'already seeded' };
      const count = await jobsRepo.count();
      const mark = async () => {
        if (!configRepo) return;
        await configRepo
          .save(
            configRepo.create({
              key: MARKER,
              value: { at: new Date().toISOString() },
            }),
          )
          .catch(() => undefined);
      };
      if (count > 0) {
        await mark();
        return { seeded: false, reason: 'jobs already exist', count };
      }
      const names = [...new Set(JOBS_R8.map((j) => j.vendorName))];
      const vendors = await vendorsRepo.find({
        where: { nameAr: In(names) },
      });
      const byName = new Map<string, Vendor>();
      for (const v of vendors) {
        if (
          this.vendorMayPublishJobs(v) &&
          (await this.jobVendorEligible(v).catch(() => false))
        ) {
          if (!byName.has(v.nameAr)) byName.set(v.nameAr, v);
        }
      }
      let inserted = 0;
      for (const j of JOBS_R8) {
        const v = byName.get(j.vendorName);
        if (!v) continue;
        await jobsRepo.save(
          jobsRepo.create({
            vendorId: v.id,
            title: j.title,
            companyName: j.companyName,
            location: j.location,
            salaryText: j.salaryText,
            description: j.description,
            specialization: j.specialization,
          }),
        );
        inserted++;
      }
      if (inserted > 0) await mark();
      return { seeded: inserted > 0, inserted };
    };
    if (typeof this.ds?.transaction === 'function') {
      return this.ds.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'jobs-seed-heal',
        ]);
        return run(
          tx.getRepository(Job),
          tx.getRepository(Vendor),
          tx.getRepository(AppConfig),
        );
      });
    }
    return run(
      this.jobs,
      this.vendors,
      typeof this.ds?.getRepository === 'function'
        ? this.ds.getRepository(AppConfig)
        : null,
    );
  }

  /** GEO-EXTRA P1-1: one public-visibility gate for jobs — the
   *  employer activity must be APPROVED, its own section enabled,
   *  and the jobs section itself enabled. A pending/rejected/
   *  suspended activity (or a disabled section) must not publish,
   *  list, expose or harvest applications (name/phone/CV) — the
   *  same rule drugs/price-compare already apply. Missing category
   *  rows fail CLOSED (category-gates philosophy). */
  private async jobVendorEligible(v: Vendor | null): Promise<boolean> {
    if (!v || v.status !== 'approved') return false;
    const cats = this.ds.getRepository(Category);
    const [jobsCat, vendorCat] = await Promise.all([
      cats.findOne({ where: { slug: 'jobs' } }),
      cats.findOne({ where: { id: v.categoryId } }),
    ]);
    return isCategoryActive(jobsCat) && isCategoryActive(vendorCat);
  }
  /** Coverage P1-5: the jobs section switch closes seekers too —
   *  an explicitly disabled section refuses list/create. */
  private async assertJobsSectionActive(): Promise<void> {
    try {
      const cat = await this.ds
        .getRepository(Category)
        .findOne({ where: { slug: 'jobs' } });
      if (cat && cat.isActive === false) {
        throw new ForbiddenException(
          'قسم الوظائف موقوف مؤقتًا من إدارة المنصة',
        );
      }
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
      /* category read failure: other gates still apply */
    }
  }
  private async assertJobVendorEligible(v: Vendor | null): Promise<void> {
    if (!(await this.jobVendorEligible(v))) {
      throw new ForbiddenException(
        'الوظائف متاحة للأنشطة المعتمدة في قسم مفعّل بس — النشاط ده لسه مش معتمد أو القسم معطّل',
      );
    }
  }

  // قائمة الوظائف (بفلترة التخصص والبحث) — للجميع.
  async listJobs(
    specialization?: string,
    q?: string,
    page?: { limit?: unknown; offset?: unknown },
  ) {
    const pg = parsePagination(page);
    // Coverage P1-4: no seed heal / advisory lock on the public
    // read path — boot heals once (marker-guarded).
    // GEO-EXTRA P1-1: public board only — approved employer +
    // enabled sections, enforced in SQL (EXISTS gates) so paging
    // stays exact and ineligible rows never load.
    const qb = this.jobs
      .createQueryBuilder('j')
      .where(
        `EXISTS (SELECT 1 FROM vendors v WHERE v.id = j."vendorId"
           AND v.status = 'approved'
           AND EXISTS (SELECT 1 FROM categories c
             WHERE c.id::text = v."categoryId" AND c."isActive" IS NOT FALSE))`,
      )
      .andWhere(
        `EXISTS (SELECT 1 FROM categories jc
           WHERE jc.slug = 'jobs' AND jc."isActive" IS NOT FALSE)`,
      );
    // I18N-EXTRA P1-4: specialization filter accepts either
    // language (original or twin).
    if (specialization)
      qb.andWhere(
        '(j.specialization = :spec OR j."specializationAr" = :spec OR j."specializationEn" = :spec)',
        { spec: specialization },
      );
    if (q) {
      const like = `%${escapeLikePattern(q.slice(0, 200))}%`;
      // R35 (S4-D05): the area search sends the area as q= — location
      // must be searched too, or a job whose title/description never
      // mentions its area is dropped server-side before the client's
      // area filter ever runs.
      // I18N-EXTRA: search original + both twins of every field.
      qb.andWhere(
        '(j.title ILIKE :like OR j."titleAr" ILIKE :like OR j."titleEn" ILIKE :like' +
          ' OR j."companyName" ILIKE :like OR j."companyNameAr" ILIKE :like OR j."companyNameEn" ILIKE :like' +
          ' OR j.description ILIKE :like OR j."descriptionAr" ILIKE :like OR j."descriptionEn" ILIKE :like' +
          ' OR j.location ILIKE :like OR j."locationAr" ILIKE :like OR j."locationEn" ILIKE :like' +
          ' OR j.specialization ILIKE :like OR j."specializationAr" ILIKE :like OR j."specializationEn" ILIKE :like)',
        { like },
      );
    }
    // Classifieds-extra P1-3/P2-5 on top of the SQL gates:
    // bounded candidates, then the frozen/activation-powers
    // filter (not expressible in the EXISTS gates), page last.
    // Coverage P2-4: scan in bounded batches until the requested
    // page is actually filled (frozen/activation filter is not in
    // SQL) instead of one fetch-then-filter that returned short/
    // empty pages behind ineligible rows. Scan cap bounds cost.
    const eligible: Job[] = [];
    const need = pg.skip + pg.take;
    let scanned = 0;
    const SCAN_CAP = 10000;
    while (eligible.length < need && scanned < SCAN_CAP) {
      const batch = await qb
        .clone()
        .orderBy('j."createdAt"', 'DESC')
        .addOrderBy('j.id', 'DESC')
        .take(500)
        .skip(scanned)
        .getMany();
      if (!batch.length) break;
      scanned += batch.length;
      const vendorIds = [...new Set(batch.map((j) => j.vendorId))];
      const jobVendors = vendorIds.length
        ? await this.vendors.find({ where: { id: In(vendorIds) } })
        : [];
      const vendorById = new Map(jobVendors.map((v) => [v.id, v]));
      for (const j of batch) {
        if (this.vendorMayPublishJobs(vendorById.get(j.vendorId)))
          eligible.push(j);
      }
      if (batch.length < 500) break;
    }
    return eligible.slice(pg.skip, pg.skip + pg.take).map(presentJob);
  }

  /** Phase1A.2: owner/admin, or scoped merchant employee with
   *  jobs.create on HIS scoped vendor only. */
  private async mayActOnJobVendor(
    user: AuthedUser,
    v: Vendor | null,
  ): Promise<boolean> {
    if (user.role === 'admin') return true;
    if (!v) return false;
    if (v.ownerId === user.id) return true;
    return scopedStaffMayAccessVendor(this.ds, user, v.id, 'jobs.create');
  }
  // وظيفة واحدة بالتفصيل.
  async getJob(id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الوظيفة غير موجودة');
    const j = await this.jobs.findOne({ where: { id } });
    if (!j) throw new NotFoundException('الوظيفة غير موجودة');
    // GEO-EXTRA P1-1 + classifieds-extra P1-3: same gates as
    // the board — an ineligible employer's job answers exactly
    // like a missing one.
    const v = await this.vendors.findOne({ where: { id: j.vendorId } });
    if (!this.vendorMayPublishJobs(v) || !(await this.jobVendorEligible(v)))
      throw new NotFoundException('الوظيفة غير موجودة');
    return presentJob(j);
  }

  /** R35 (S4-D04): a vendor edits ONE of his own jobs (admin: any).
   *  Only the fields the form sends are overwritten. */
  // عدّل وظيفة (صاحبها أو المالك فقط).
  async updateJob(id: string, user: AuthedUser, dto: UpdateJobDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الوظيفة غير موجودة');
    const j = await this.jobs.findOne({ where: { id } });
    if (!j) throw new NotFoundException('الوظيفة غير موجودة');
    const v = await this.vendors.findOne({ where: { id: j.vendorId } });
    if (!(await this.mayActOnJobVendor(user, v))) {
      throw new ForbiddenException('الوظيفة دي مش بتاعتك');
    }
    // تجميد النشاط: كتابة وظيفة/طلباتها جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    if (v) this.assertVendorMayPublishJobs(v, user);
    await this.assertJobsSectionActive();
    if (dto.title !== undefined) {
      if (!dto.title.trim())
        throw new BadRequestException('عنوان الوظيفة مطلوب');
      j.title = dto.title.trim();
    }
    if (dto.companyName !== undefined) {
      if (!dto.companyName.trim())
        throw new BadRequestException('اسم الشركة مطلوب');
      j.companyName = dto.companyName.trim();
    }
    if (dto.location !== undefined) j.location = dto.location;
    if (dto.type !== undefined) j.type = dto.type;
    if (dto.salaryText !== undefined) j.salaryText = dto.salaryText;
    if (dto.description !== undefined) j.description = dto.description;
    if (dto.specialization !== undefined) j.specialization = dto.specialization;
    const savedJob = await this.jobs.save(j);
    // Sections audit: an owner edit to a vendor's job was silent.
    if (v && v.ownerId !== user.id) {
      await this.notify(
        v.ownerId,
        'job',
        'اتعدّلت وظيفة عندك',
        `مالك المنصة عدّل وظيفة «${savedJob.title}» في نشاط «${v.nameAr}»`,
        {
          jobId: savedJob.id,
          vendorId: v.id,
          merchantName: v.nameAr,
          senderName: 'مالك المنصة',
        },
      );
    }
    return presentJob(savedJob);
  }

  /** R35 (S4-D04): a vendor deletes ONE of his own jobs (admin: any).
   *  A job with applications is never silently deleted — 409, the
   *  vendor must decide on the applications first (the frontend
   *  blocks the delete the same way). */
  // احذف وظيفة (صاحبها أو المالك فقط).
  async deleteJob(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الوظيفة غير موجودة');
    const j = await this.jobs.findOne({ where: { id } });
    if (!j) throw new NotFoundException('الوظيفة غير موجودة');
    const v = await this.vendors.findOne({ where: { id: j.vendorId } });
    if (!(await this.mayActOnJobVendor(user, v))) {
      throw new ForbiddenException('الوظيفة دي مش بتاعتك');
    }
    // تجميد النشاط: كتابة وظيفة/طلباتها جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    if (v) assertActivityNotFrozen(v, user.role === 'admin');
    // Coverage P2-5: lock the job row, recount applications and
    // delete in ONE transaction — a concurrent apply either lands
    // first (409 here) or sees the job gone, never an orphan.
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction(async (tx) => {
        const jobRepo = tx.getRepository(Job);
        const locked =
          typeof jobRepo.findOne === 'function'
            ? await jobRepo.findOne({
                where: { id },
                lock: { mode: 'pessimistic_write' },
              })
            : j;
        if (!locked) throw new NotFoundException('الوظيفة غير موجودة');
        const appCount = await tx
          .getRepository(JobApplication)
          .count({ where: { jobId: id } });
        if (appCount > 0) {
          throw new ConflictException(
            `ماينفعش تمسح وظيفة عليها ${appCount} طلب تقديم — راجعهم الأول`,
          );
        }
        await jobRepo.remove(locked);
      });
    } else {
      const appCount = await this.apps.count({ where: { jobId: id } });
      if (appCount > 0) {
        throw new ConflictException(
          `ماينفعش تمسح وظيفة عليها ${appCount} طلب تقديم — راجعهم الأول`,
        );
      }
      await this.jobs.remove(j);
    }
    // R64 (D5) — صف تدقيق بعد الحذف.
    await this.log(user.id, 'job.deleted', 'job', id, {
      title: j.title,
      vendorId: j.vendorId,
      editedBy: user.role === 'admin' ? 'owner' : 'vendor',
    });
    if (v && v.ownerId !== user.id) {
      await this.notify(
        v.ownerId,
        'job',
        'اتحذفت وظيفة عندك',
        `مالك المنصة حذف وظيفة «${j.title}» من نشاط «${v.nameAr}»`,
        { vendorId: v.id, merchantName: v.nameAr, senderName: 'مالك المنصة' },
      );
    }
    return { deleted: true, jobId: id };
  }

  /** A vendor posts a job for ONE of his own businesses (admin: any).
   *  companyName defaults to the vendor's nameAr. */
  // أنشئ وظيفة جديدة (تاجر أو مالك — من نموذج الإنشاء في لوحة الإدارة/التاجر).
  async createJob(user: AuthedUser, dto: CreateJobDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (!(await this.mayActOnJobVendor(user, v))) {
      throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    // تجميد/اعتماد/تفعيل: إنشاء وظيفة نشر عام — نشاط غير معتمَد
    // أو موقوف أو غير مفعَّل ممنوع (P1-3).
    // Coverage P2-6: even the owner cannot mint a job for a
    // pending/frozen/unactivated activity — it would be invisible
    // and un-appliable. Same publisher gate for everyone.
    if (!this.vendorMayPublishJobs(v)) {
      throw new ForbiddenException(
        'النشاط لسه مش معتمد أو صلاحياته مش مفعّلة — الوظائف بتتنشر بعد اعتماد النشاط وتفعيل صلاحيات التاجر',
      );
    }
    if (!dto.title?.trim())
      throw new BadRequestException('عنوان الوظيفة مطلوب');
    if (dto.companyName !== undefined && !dto.companyName.trim())
      throw new BadRequestException('اسم الشركة مطلوب');
    assertActivityNotFrozen(v, false);
    // GEO-EXTRA P1-1: no publishing for a non-approved activity or
    // into a disabled section (admin included — the row would be
    // public the moment it lands).
    await this.assertJobVendorEligible(v);
    const saved = await this.jobs.save(
      this.jobs.create({
        vendorId: v.id,
        title: dto.title.trim(),
        companyName: dto.companyName?.trim() ?? v.nameAr,
        location: dto.location,
        type: dto.type,
        salaryText: dto.salaryText,
        description: dto.description,
        specialization: dto.specialization,
      }),
    );
    await this.notifyAdmins(
      'job',
      'وظيفة جديدة',
      `وظيفة جديدة «${saved.title}» من «${v.nameAr}»`,
      { jobId: saved.id, vendorId: v.id, merchantName: v.nameAr },
      [v.ownerId],
    );
    return presentJob(saved);
  }

  /** Apply to a job. One application per user per job: the unique index
   *  on (jobId, userId) makes a second application a 409 — checked
   *  first for a clean message, and the DB constraint is the backstop
   *  against a race. */
  // قدّم على وظيفة (سيرة ذاتية + بيانات)؛ التقديم المكرر من نفس المستخدم مرفوض.
  async applyJob(jobId: string, user: AuthedUser, dto: ApplyJobDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(jobId)) throw new NotFoundException('الوظيفة غير موجودة');
    const j = await this.jobs.findOne({ where: { id: jobId } });
    if (!j) throw new NotFoundException('الوظيفة غير موجودة');
    // Coverage P2-5: idempotent replay returns the landed
    // application (lost response), different job under the key 409s.
    const idemKey = dto.idempotencyKey?.trim() || null;
    if (idemKey) {
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idemKey)) {
        throw new BadRequestException(
          'مفتاح عدم التكرار (idempotencyKey) غير صالح — أعد المحاولة من التطبيق',
        );
      }
      const prior = await this.apps.findOne({
        where: { userId: user.id, idempotencyKey: idemKey },
      });
      if (prior) {
        if (prior.jobId !== jobId) {
          throw new ConflictException(
            'مفتاح عدم التكرار ده اتستخدم لتقديم مختلف',
          );
        }
        return {
          id: prior.id,
          jobId,
          jobTitle: j.title,
          companyName: j.companyName,
          name: prior.name,
          phone: prior.phone,
          notes: prior.notes ?? null,
          status: prior.status,
          cv: prior.cvFileName ?? null,
          cvData: prior.cvData ?? null,
          summary: prior.summary ?? null,
          createdAt: prior.createdAt,
          deduped: true,
        };
      }
    }
    // تجميد النشاط: نشاط مجمّد ما يستقبلش طلبات تقديم جديدة.
    const jobVendor = await this.vendors.findOne({ where: { id: j.vendorId } });
    // Coverage P2-5: the employer and his team cannot apply to
    // their own job (fake applications / phone harvesting).
    if (jobVendor && jobVendor.ownerId === user.id) {
      throw new ForbiddenException('دي وظيفة نشاطك — ماينفعش تقدّم عليها');
    }
    if (jobVendor && typeof this.ds?.getRepository === 'function') {
      const teamRow = await this.ds
        .getRepository(VendorTeamMember)
        .findOne({ where: { vendorId: jobVendor.id, userId: user.id } })
        .catch(() => null);
      if (
        teamRow &&
        (teamRow as { vendorId?: string }).vendorId === jobVendor.id &&
        (teamRow as { userId?: string }).userId === user.id &&
        (teamRow as { status?: string }).status !== 'inactive'
      ) {
        throw new ForbiddenException(
          'إنت من فريق النشاط صاحب الوظيفة — ماينفعش تقدّم عليها',
        );
      }
    }
    if (isActivityFrozen(jobVendor))
      throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    if (!this.vendorMayPublishJobs(jobVendor))
      throw new NotFoundException('الوظيفة غير موجودة');
    // Classifieds-extra P2-6: حد تقديم عبر الوظائف (20/يوم) وربط
    // الاسم/الرقم بحساب المتقدم متى توفرا في الحساب — لا انتحال
    // رقم/اسم الغير أمام صاحب العمل.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentApps = await this.apps.count({
      where: { userId: user.id, createdAt: MoreThanOrEqual(since) },
    });
    if (recentApps >= 20) {
      throw new HttpException(
        'تقديمات كتير في يوم واحد — حاول مرة أخرى بكرة',
        429,
      );
    }
    const applicant = await this.users.findOne({ where: { id: user.id } });
    // Coverage P2-5: phone binding must not silently drop when the
    // account has no phone — the applicant adds his number to his
    // account first, then applies with that same number.
    if (applicant && !applicant.phone) {
      throw new BadRequestException(
        'ضيف رقم موبايلك لحسابك الأول — التقديم لازم يكون برقم حسابك المسجل',
      );
    }
    if (
      applicant?.phone &&
      normalizeEgyptianPhone(dto.phone) !==
        normalizeEgyptianPhone(applicant.phone)
    ) {
      throw new BadRequestException(
        'رقم الموبايل لازم يكون رقم حسابك المسجل — ماينفعش تقدّم برقم حد تاني',
      );
    }
    if (
      applicant?.fullName &&
      dto.name.trim().toLowerCase() !== applicant.fullName.trim().toLowerCase()
    ) {
      dto.name = applicant.fullName;
    }
    // GEO-EXTRA P1-1: never harvest applicant name/phone/CV for a
    // non-approved activity or a disabled section — including a
    // job posted while approved whose activity was later suspended.
    await this.assertJobVendorEligible(jobVendor);
    // F32 api-contract (F6): the application phone goes to the employer —
    // same Egyptian-mobile rule as the seeker profile.
    if (!isEgyptianMobile(dto.phone)) {
      throw new BadRequestException(
        'رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
      );
    }
    const existing = await this.apps.findOne({
      where: { jobId, userId: user.id },
    });
    if (existing) throw new ConflictException('إنت قدّمت على الوظيفة دي أصلًا');
    try {
      // Coverage P2-5: daily cap + duplicate + insert under a
      // per-user advisory lock and the job row lock, so concurrent
      // applies cannot bust the 20/day cap or orphan on a job
      // being deleted. Falls back to the plain insert only when
      // no transaction seam exists (unit mocks).
      const buildApp = (repo: Repository<JobApplication>) =>
        repo.create({
          jobId,
          userId: user.id,
          name: dto.name,
          phone: normalizeEgyptianPhone(dto.phone),
          notes: dto.notes,
          // R35 (S4-D03/D-55): the CV file (data URL) + filename +
          // experience summary the applicant sent are stored now (they
          // used to be whitelisted away, so the employer saw name +
          // phone only — and a bare filename with no file to open).
          cvFileName: dto.cv?.trim() || undefined,
          // Magic-bytes type check (see validateCvDataUrl): a
          // disguised HTML/SVG/executable CV is a 400, never stored.
          cvData: dto.cvData?.trim()
            ? validateCvDataUrl(dto.cvData)
            : undefined,
          summary: dto.summary?.trim() || undefined,
          idempotencyKey: idemKey,
        });
      let saved: JobApplication;
      if (typeof this.ds?.transaction === 'function') {
        saved = await this.ds.transaction(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `job-apply:${user.id}`,
          ]);
          const jobRepo = tx.getRepository(Job);
          const lockedJob =
            typeof jobRepo.findOne === 'function'
              ? await jobRepo.findOne({
                  where: { id: jobId },
                  lock: { mode: 'pessimistic_write' },
                })
              : j;
          if (!lockedJob) throw new NotFoundException('الوظيفة غير موجودة');
          const appsRepo = tx.getRepository(JobApplication);
          const dup = await appsRepo.findOne({
            where: { jobId, userId: user.id },
          });
          if (dup)
            throw new ConflictException('إنت قدّمت على الوظيفة دي أصلًا');
          const recent = await appsRepo.count({
            where: { userId: user.id, createdAt: MoreThanOrEqual(since) },
          });
          if (recent >= 20) {
            throw new HttpException(
              'تقديمات كتير في يوم واحد — حاول مرة أخرى بكرة',
              429,
            );
          }
          return appsRepo.save(buildApp(appsRepo));
        });
      } else {
        saved = await this.apps.save(buildApp(this.apps));
      }
      const v = await this.vendors.findOne({ where: { id: j.vendorId } });
      const appData = {
        applicationId: saved.id,
        jobId,
        jobTitle: j.title,
        customerId: user.id,
        customerName: dto.name,
        merchantName: v?.nameAr ?? j.companyName ?? null,
        vendorId: j.vendorId,
      };
      if (v) {
        await this.notify(
          v.ownerId,
          'job',
          'تقديم جديد على وظيفة',
          `تقديم جديد من «${dto.name}» على وظيفة «${j.title}» — «${v.nameAr}»`,
          { ...appData, actorId: user.id },
        );
        await notifyVendorTeamWithPermShared(
          this.ds,
          (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
          v,
          ['jobs.create'],
          'job',
          'تقديم جديد على وظيفة',
          `تقديم جديد من «${dto.name}» على وظيفة «${j.title}» — «${v.nameAr}»`,
          appData,
          user.id,
        );
      }
      await this.notifyAdmins(
        'job',
        'تقديم جديد على وظيفة',
        `تقديم جديد من «${dto.name}» على وظيفة «${j.title}» — النشاط: «${v?.nameAr ?? j.companyName ?? ''}»`,
        appData,
        v ? [v.ownerId] : [],
      );
      return {
        id: saved.id,
        jobId,
        jobTitle: j.title,
        companyName: j.companyName,
        name: saved.name,
        phone: saved.phone,
        notes: saved.notes ?? null,
        status: saved.status,
        cv: saved.cvFileName ?? null,
        cvData: saved.cvData ?? null,
        summary: saved.summary ?? null,
        createdAt: saved.createdAt,
      };
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException('إنت قدّمت على الوظيفة دي أصلًا');
      }
      throw e;
    }
  }

  // طلبات التوظيف الخاصة بالمستخدم الحالي.
  async myApplications(
    user: AuthedUser,
    page?: { limit?: unknown; offset?: unknown },
  ) {
    const pg = parsePagination(page, 200);
    const list = await this.apps.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
      take: pg.take,
      skip: pg.skip,
    });
    if (!list.length) return [];
    const jobs = await this.jobs.find({
      where: list.map((a) => ({ id: a.jobId })),
    });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    return list.map((a) => ({
      id: a.id,
      jobId: a.jobId,
      jobTitle: byId.get(a.jobId)?.title ?? null,
      companyName: byId.get(a.jobId)?.companyName ?? null,
      name: a.name,
      phone: a.phone,
      notes: a.notes ?? null,
      // R35 (S4-D02/D03): the applicant follows the vendor-set status
      // here, and sees the CV name/summary he sent.
      // السيرة الذاتية base64 خارج القائمة — علم وجود بس، والملف
      // من GET /jobs/applications/:id/cv بطلب مفرد مصادق.
      status: a.status,
      cv: a.cvFileName ?? null,
      cvData: null,
      hasCvFile: !!a.cvData,
      summary: a.summary ?? null,
      createdAt: a.createdAt,
    }));
  }

  // ملفات الباحثين عن عمل (لأصحاب الأنشطة والإدارة). أحمد
  // 2026-12-09 (أرقام للمسجلين بس): رقم الباحث للمسجَّل بس.
  async listSeekers(
    specialization?: string,
    requester?: AuthedUser,
    page?: { limit?: unknown; offset?: unknown },
  ) {
    // Classifieds-extra P2-5: تصفح محدود (كان كل الملفات وأرقامها
    // في طلب واحد).
    await this.assertJobsSectionActive();
    const pg = parsePagination(page);
    const list = await this.seekers.find({
      // Coverage P2-6: specialization matches original or either
      // language twin, like jobs.
      where: specialization
        ? [
            { specialization },
            { specializationAr: specialization },
            { specializationEn: specialization },
          ]
        : {},
      order: { createdAt: 'DESC' },
      take: pg.take,
      skip: pg.skip,
    });
    return list.map((s) => presentSeeker(s, !!requester));
  }

  // أنشئ ملف باحث عن عمل.
  async createSeeker(user: AuthedUser, dto: CreateSeekerDto) {
    await this.assertJobsSectionActive();
    if (!dto.name?.trim())
      throw new BadRequestException('اسم الباحث عن عمل مطلوب');
    // Fix round 10 (J-1): the frontend never sends `title` — derive
    // it from the specialization (the seeker's headline), so the
    // submit is a 201 instead of a 400. `area` + `note` are stored
    // (they used to be whitelisted away).
    const title =
      dto.title?.trim() ||
      (dto.specialization?.trim()
        ? `باحث عن عمل — ${dto.specialization.trim()}`
        : 'باحث عن عمل');
    // F32 api-contract (F6): a seeker profile is PUBLIC (the «باحثون
    // عن عمل» list shows the phone) — a malformed phone must 400 here,
    // never be stored and published. Same Egyptian-mobile rule as
    // registration; stored canonical.
    let phone: string | undefined;
    if (dto.phone?.trim()) {
      if (!isEgyptianMobile(dto.phone)) {
        throw new BadRequestException(
          'رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
        );
      }
      phone = normalizeEgyptianPhone(dto.phone);
    }
    // Classifieds-extra P2-6: ملف باحث واحد لكل مستخدم (إعادة
    // الإرسال تحدّث ملفه بدل إغراق القائمة) ورقمه رقم حسابه.
    const me = await this.users.findOne({ where: { id: user.id } });
    if (phone && me?.phone && phone !== normalizeEgyptianPhone(me.phone)) {
      throw new BadRequestException(
        'رقم الموبايل لازم يكون رقم حسابك المسجل — ماينفعش تنشر رقم حد تاني',
      );
    }
    // قفل لكل مستخدم: إرسالان متزامنان لا ينشئان ملفين.
    const persistSeeker = async (): Promise<{
      saved: SeekerProfile;
      isNew: boolean;
    }> => {
      const run = async (
        seekersRepo: Repository<SeekerProfile>,
      ): Promise<{ saved: SeekerProfile; isNew: boolean }> => {
        const existingSeeker = await seekersRepo.findOne({
          where: { userId: user.id },
          order: { createdAt: 'DESC' },
        });
        if (existingSeeker) {
          existingSeeker.name = me?.fullName ?? dto.name;
          existingSeeker.title = title;
          // Coverage P2-6: omitted fields keep their stored value
          // instead of being wiped by a partial resubmit.
          existingSeeker.specialization =
            dto.specialization ?? existingSeeker.specialization;
          existingSeeker.experience =
            dto.experience ?? existingSeeker.experience;
          existingSeeker.phone = phone ?? existingSeeker.phone;
          existingSeeker.area = dto.area ?? existingSeeker.area;
          existingSeeker.notes = dto.note ?? dto.notes ?? existingSeeker.notes;
          return {
            saved: await seekersRepo.save(existingSeeker),
            isNew: false,
          };
        }
        return {
          saved: await seekersRepo.save(
            seekersRepo.create({
              userId: user.id,
              name: me?.fullName ?? dto.name,
              title,
              specialization: dto.specialization,
              experience: dto.experience,
              phone,
              area: dto.area,
              notes: dto.note ?? dto.notes ?? undefined,
            }),
          ),
          isNew: true,
        };
      };
      if (typeof this.ds?.transaction === 'function') {
        return this.ds.transaction(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `seeker-profile:${user.id}`,
          ]);
          return run(tx.getRepository(SeekerProfile));
        });
      }
      return run(this.seekers);
    };
    const { saved, isNew: seekerIsNew } = await persistSeeker();
    if (!seekerIsNew) return presentSeeker(saved, true);
    await this.notifyAdmins(
      'job',
      'باحث عن عمل جديد',
      `باحث عن عمل جديد: «${dto.name}»${dto.specialization ? ` — ${dto.specialization}` : ''}${dto.area ? ` — ${dto.area}` : ''}`,
      { seekerId: saved.id, customerId: user.id, customerName: dto.name },
    );
    return presentSeeker(saved, true);
  }

  /** Fix round 10 — the OWNER's applications list (the cleanup
   *  round found orphaned applications with NO way to even list
   *  them: GET /jobs/applications/mine is per-user only). Admin sees
   *  every application; a vendor sees applications to his own jobs
   *  only; anyone else gets 403. Rows carry job title + company so
   *  the owner can act without a second round-trip. */
  // كل طلبات التوظيف (لصاحب الوظيفة والإدارة) — ليست لكل المستخدمين.
  async listApplications(
    user: AuthedUser,
    page?: { limit?: unknown; offset?: unknown },
  ) {
    const pg = parsePagination(page, 200);
    const me = await this.ds
      .getRepository(User)
      .findOne({ where: { id: user.id } });
    const eff = await effectivePermissions(this.ds, user);
    // Owner (DB role, not stale JWT) or unscoped platform delegate
    // explicitly granted jobs.create in a custom role.
    if (me?.role === 'admin' || staffMayReadAll(eff, 'jobs.create')) {
      const list = await this.apps.find({
        order: { createdAt: 'DESC' },
        take: pg.take,
        skip: pg.skip,
      });
      return this.presentApplications(list);
    }
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    // Team member explicitly granted jobs.create at an activity
    // reads THAT activity's applications (multi-activity isolation;
    // toggle/deny/expiry honoured).
    const teamRows = await this.ds
      .getRepository(VendorTeamMember)
      .find({ where: { userId: user.id } });
    for (const row of teamRows) {
      if (mine.some((v) => v.id === row.vendorId)) continue;
      if (await teamRowGrantsWithToggles(this.ds, row, 'jobs.create')) {
        const tv = await this.vendors.findOne({ where: { id: row.vendorId } });
        if (tv) mine.push(tv);
      }
    }
    // Phase1A.2: scoped employee reads HIS vendor's applications.
    const effApps = eff;
    if (
      effApps.scopeVendorId &&
      (effApps.customRolePermissions ?? []).includes('jobs.create') &&
      !mine.some((v) => v.id === effApps.scopeVendorId)
    ) {
      const scoped = await this.vendors.findOne({
        where: { id: effApps.scopeVendorId },
      });
      if (scoped) mine.push(scoped);
    }
    if (!mine.length)
      throw new ForbiddenException('عرض كل طلبات التقديم لمالك المنصة بس');
    const jobs = await this.jobs.find({
      where: mine.map((v) => ({ vendorId: v.id })),
    });
    const ids = jobs.map((j) => j.id);
    if (!ids.length) return [];
    return this.presentApplications(
      await this.apps.find({
        where: ids.map((id) => ({ jobId: id })),
        order: { createdAt: 'DESC' },
        take: pg.take,
        skip: pg.skip,
      }),
    );
  }
  private async presentApplications(list: JobApplication[]) {
    if (!list.length) return [];
    const jobs = await this.jobs.find({
      where: [...new Set(list.map((a) => a.jobId))].map((id) => ({ id })),
    });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    return list.map((a) => ({
      id: a.id,
      jobId: a.jobId,
      userId: a.userId,
      jobTitle: byId.get(a.jobId)?.title ?? null,
      companyName: byId.get(a.jobId)?.companyName ?? null,
      name: a.name,
      phone: a.phone,
      notes: a.notes ?? null,
      // R35 (S4-D02/D03): the employer sees the review status he set
      // plus the CV file (data URL, openable) + filename + summary.
      status: a.status,
      cv: a.cvFileName ?? null,
      cvData: null,
      hasCvFile: !!a.cvData,
      summary: a.summary ?? null,
      createdAt: a.createdAt,
    }));
  }
  /** ملف سيرة ذاتية مفرد: خرج من القوائم (حتى 2MB/صف) ويُجلب
   *  وحده عند الفتح — للمتقدم نفسه أو صاحب وظيفة التقديم أو
   *  المالك بس، بنفس نطاق قائمة التقديمات. */
  async getApplicationCv(id: string, user: AuthedUser) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب التقديم غير موجود');
    const a = await this.apps.findOne({ where: { id } });
    if (!a) throw new NotFoundException('طلب التقديم غير موجود');
    let allowed = user.role === 'admin' || a.userId === user.id;
    if (!allowed) {
      const j = await this.jobs.findOne({ where: { id: a.jobId } });
      const v = j
        ? await this.vendors.findOne({ where: { id: j.vendorId } })
        : null;
      allowed = await this.mayActOnJobVendor(user, v);
    }
    if (!allowed)
      throw new ForbiddenException('السيرة الذاتية دي مش من حقك تشوفها');
    return {
      applicationId: a.id,
      cv: a.cvFileName ?? null,
      cvData: a.cvData ?? null,
    };
  }

  /** R35 (S4-D02): the employer of the job (or the owner) sets an
   *  application's review status — the applicant sees it at once
   *  from GET /jobs/applications/mine. Anyone else gets 403. */
  // حدّث حالة طلب توظيف (قبول/رفض — صاحب الوظيفة أو المالك).
  async updateApplication(
    id: string,
    user: AuthedUser,
    dto: UpdateApplicationDto,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب التقديم غير موجود');
    const a = await this.apps.findOne({ where: { id } });
    if (!a) throw new NotFoundException('طلب التقديم غير موجود');
    const j = await this.jobs.findOne({ where: { id: a.jobId } });
    if (!j) throw new NotFoundException('الوظيفة غير موجودة');
    const v = await this.vendors.findOne({ where: { id: j.vendorId } });
    if (!(await this.mayActOnJobVendor(user, v))) {
      throw new ForbiddenException('تغيير حالة طلب التقديم لصاحب الوظيفة بس');
    }
    // تجميد النشاط: كتابة وظيفة/طلباتها جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    if (v) assertActivityNotFrozen(v, user.role === 'admin');
    // Coverage P2-6: directed transitions; same-status is an
    // idempotent no-op (no repeat bell), accepted/rejected return
    // only via review.
    if (a.status === dto.status) {
      return (await this.presentApplications([a]))[0];
    }
    const allowedApp: Record<string, string[]> = {
      review: ['accepted', 'rejected'],
      accepted: ['rejected', 'review'],
      rejected: ['review'],
    };
    if (!(allowedApp[a.status] ?? []).includes(dto.status)) {
      throw new BadRequestException(
        `ماينفعش تنقل طلب التوظيف من «${a.status}» لـ«${dto.status}» مباشرة`,
      );
    }
    const fromStatus = a.status;
    a.status = dto.status;
    const saved = await this.apps.save(a);
    await this.log(user.id, 'job_application.status_changed', 'job_application', id, {
      from: fromStatus,
      to: dto.status,
      jobId: j.id,
    });
    // F32 (notifs-matrix): the employer changing an application's
    // review status created NO notification (known open hook S4-D07)
    // — the applicant only learned by re-opening his list. Tell him
    // the outcome, FROM the business (or the platform when the owner
    // decided it).
    const _f32employer = v?.nameAr ?? j.companyName ?? null;
    const _f32from = user.role === 'admin' ? 'مالك المنصة' : _f32employer;
    await this.notify(
      a.userId,
      'job',
      dto.status === 'accepted'
        ? 'تم قبول طلب توظيفك'
        : dto.status === 'rejected'
          ? 'تم رفض طلب توظيفك'
          : 'طلب توظيفك قيد المراجعة',
      dto.status === 'accepted'
        ? `قبل «${_f32employer ?? 'صاحب العمل'}» طلب توظيفك لوظيفة «${j.title}» — تواصل معه لاستكمال الإجراءات`
        : dto.status === 'rejected'
          ? `رفض «${_f32employer ?? 'صاحب العمل'}» طلب توظيفك لوظيفة «${j.title}»`
          : `طلب توظيفك لوظيفة «${j.title}» قيد المراجعة لدى «${_f32employer ?? 'صاحب العمل'}»`,
      {
        applicationId: saved.id,
        jobId: j.id,
        jobTitle: j.title,
        customerId: a.userId,
        customerName: a.name,
        merchantName: _f32employer,
        vendorId: j.vendorId,
        senderName: _f32from,
        actorId: user.id,
      },
    );
    // R4-D417: صاحب النشاط (لو القرار أدمن) وفريق jobs.create.
    if (v && v.ownerId !== user.id) {
      await this.notify(
        v.ownerId,
        'job',
        'اتحدّثت حالة طلب توظيف',
        `اتحدّثت حالة طلب «${a.name}» لوظيفة «${j.title}» إلى: ${dto.status}`,
        {
          applicationId: saved.id,
          jobId: j.id,
          vendorId: j.vendorId,
          actorId: user.id,
        },
      );
    }
    if (v) {
      await notifyVendorTeamWithPermShared(
        this.ds,
        (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
        v,
        ['jobs.create'],
        'job',
        'اتحدّثت حالة طلب توظيف',
        `اتحدّثت حالة طلب «${a.name}» لوظيفة «${j.title}» إلى: ${dto.status}`,
        { applicationId: saved.id, jobId: j.id, vendorId: j.vendorId },
        user.id,
      );
    }
    return (await this.presentApplications([saved]))[0];
  }

  /** Fix round 10 — DELETE /jobs/applications/:id. The applicant
   *  himself withdraws; the owner deletes any row (cleanup of test /
   *  orphaned applications). 404 when the row is already gone. */
  // احذف طلب توظيف.
  async deleteApplication(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب التقديم غير موجود');
    const a = await this.apps.findOne({ where: { id } });
    if (!a) throw new NotFoundException('طلب التقديم غير موجود');
    if (user.role !== 'admin' && a.userId !== user.id) {
      throw new ForbiddenException(
        'مسح طلب التقديم ده لصاحبه أو مالك المنصة بس',
      );
    }
    const _job = await this.jobs.findOne({ where: { id: a.jobId } });
    await this.apps.remove(a);
    // R64 (D5) — صف تدقيق بعد الحذف.
    await this.log(user.id, 'application.deleted', 'job_application', id, {
      jobId: a.jobId,
      name: a.name,
      editedBy: user.role === 'admin' ? 'owner' : 'applicant',
    });
    // Sections audit: withdrawing/deleting an application told the
    // other side nothing.
    if (user.id === a.userId) {
      const _v = _job
        ? await this.vendors.findOne({ where: { id: _job.vendorId } })
        : null;
      if (_v && _v.ownerId !== user.id) {
        await this.notify(
          _v.ownerId,
          'job',
          'اتسحب طلب تقديم',
          `«${a.name}» سحب طلب تقديمه على وظيفة «${_job?.title ?? ''}»`,
          {
            jobId: a.jobId,
            vendorId: _v.id,
            merchantName: _v.nameAr,
            customerName: a.name,
          },
        );
      }
    } else if (a.userId !== user.id) {
      await this.notify(
        a.userId,
        'job',
        'اتحذف طلب تقديمك',
        `مالك المنصة حذف طلب تقديمك على وظيفة «${_job?.title ?? ''}»`,
        { jobId: a.jobId, senderName: 'مالك المنصة' },
      );
    }
    return { deleted: true, applicationId: id };
  }

  /** Fix round 10 — DELETE /jobs/seekers/:id. The seeker himself or
   *  the owner (cleanup of orphaned rows, e.g. a seeker whose account
   *  was deleted before the deleteUser cascade covered seekers). */
  // احذف ملف باحث عن عمل (صاحبه أو المالك).
  async deleteSeeker(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('ملف الباحث عن عمل غير موجود');
    const s = await this.seekers.findOne({ where: { id } });
    if (!s) throw new NotFoundException('ملف الباحث عن عمل غير موجود');
    if (user.role !== 'admin' && s.userId !== user.id) {
      throw new ForbiddenException('مسح الملف ده لصاحبه أو مالك المنصة بس');
    }
    await this.seekers.remove(s);
    // R64 (D5) — صف تدقيق بعد الحذف.
    await this.log(user.id, 'seeker.deleted', 'seeker_profile', id, {
      name: s.name,
      editedBy: user.role === 'admin' ? 'owner' : 'seeker',
    });
    return { deleted: true, seekerId: id };
  }
}

@Controller('jobs')
export class JobsController {
  constructor(private svc: JobsService) {}

  /** Public job board. ?specialization= exact match, ?q= free text over
   *  title / company / description. */
  @Get() list(
    @Query('specialization') specialization?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listJobs(specialization, q, { limit, offset });
  }
  /** Public seeker list (?specialization= filter). Registered BEFORE
   *  :id so 'seekers' is never read as a job id. أحمد 2026-12-09
   *  (أرقام للمسجلين بس): رقم الباحث للمسجَّل بس — الضيف يشوف
   *  الاسم والتخصص والمنطقة بلا رقم. */
  @UseGuards(OptionalJwtGuard)
  @Get('seekers')
  seekers(
    @CurrentUser() u: AuthedUser,
    @Query('specialization') specialization?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listSeekers(specialization, u, { limit, offset });
  }
  /** The caller's own applications (job title + company attached). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('jobs.apply')
  @Get('applications/mine')
  mine(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.myApplications(u, { limit, offset });
  }
  @UseGuards(JwtAuthGuard)
  @Get('applications/:id/cv')
  applicationCv(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getApplicationCv(id, u);
  }
  /** Fix round 10 — owner/vendor applications list. Registered BEFORE
   *  :id so 'applications' is never read as a job id. */
  @UseGuards(JwtAuthGuard)
  @Get('applications')
  allApplications(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listApplications(u, { limit, offset });
  }
  /** Fix round 10 — withdraw (applicant) / delete (owner). */
  @UseGuards(JwtAuthGuard)
  @Delete('applications/:id')
  deleteApplication(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteApplication(id, u);
  }
  /** R35 (S4-D02) — the employer sets an application's review status
   *  (the applicant sees it at once from /applications/mine). */
  @UseGuards(JwtAuthGuard)
  @Patch('applications/:id')
  updateApplication(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateApplicationDto,
  ) {
    return this.svc.updateApplication(id, u, dto);
  }
  /** R35 (S4-D04) — the vendor edits one of his own jobs. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('jobs.create')
  @Patch(':id')
  updateJob(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateJobDto,
  ) {
    return this.svc.updateJob(id, u, dto);
  }
  /** R35 (S4-D04) — the vendor deletes one of his own jobs (409 while
   *  applications exist). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('jobs.create')
  @Delete(':id')
  deleteJob(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteJob(id, u);
  }
  /** Fix round 10 — delete a seeker profile (seeker himself / owner). */
  @UseGuards(JwtAuthGuard)
  @Delete('seekers/:id')
  deleteSeeker(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteSeeker(id, u);
  }
  @Get(':id') get(@Param('id') id: string) {
    return this.svc.getJob(id);
  }
  /** Vendor (own business) or admin posts a job. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('jobs.create')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateJobDto,
  ) {
    return this.svc.createJob(u, dto);
  }
  /** Apply to a job (201; 409 on a duplicate application by the same user). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('jobs.apply')
  @Post(':id/apply')
  apply(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ApplyJobDto,
  ) {
    return this.svc.applyJob(id, u, dto);
  }
  /** Any signed-in user publishes his seeker profile. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('seekers.create')
  @Post('seekers')
  createSeeker(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateSeekerDto,
  ) {
    return this.svc.createSeeker(u, dto);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      Job,
      JobApplication,
      SeekerProfile,
      Vendor,
      User,
      Notification,
      AuditLog,
    ]),
  ],
  providers: [JobsService],
  controllers: [JobsController],
  exports: [JobsService],
})
export class JobsModule {}
