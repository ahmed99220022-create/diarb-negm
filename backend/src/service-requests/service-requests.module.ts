// Home-service requests (fix round 15 follow-up, BD-NEW-1 — R-20).
// Before this, the request lived only in the customer's localStorage
// (`submitSvcRequest` in the frontend): it vanished on reload and
// never reached the owner or any vendor. The request is the PRE-OFFER
// step — the customer asks for a service type, vendors offering that
// type reply with offers, and choosing one creates the booking
// (POST /bookings) and flips this row to 'confirmed'.
//   POST   /service-requests          any signed-in customer
//   GET    /service-requests/mine     the caller's own, newest first
//   GET    /service-requests          owner only (?status=open default)
//   GET    /service-requests/vendor   the caller's matching requests
//   PATCH  /service-requests/:id      status flow (see entities.ts)
// Offers are matched BY SERVICE TYPE (R-29): a priced service
// product (kind='service') of an APPROVED home-services vendor whose
// name/description names the requested type. The vendor NAME is
// never part of the match — that name match is what returned
// carpentry + plumbing offers for an electricity request.
import {
  Module, Injectable, Controller, Get, Post, Patch, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException, ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, QueryFailedError } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsIn } from 'class-validator';
import {
  ServiceRequest, SERVICE_REQUEST_TYPES,
  SERVICE_REQUEST_TRANSITIONS, User, Vendor, Product, Category, Notification,
} from '../entities';
import type { ServiceRequestStatus } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';

export class CreateServiceRequestDto {
  /** One of SERVICE_REQUEST_TYPES (the frontend's SVC_TYPES list). */
  @IsString() @IsIn(SERVICE_REQUEST_TYPES) type!: string;
  @IsString() area!: string;
  /** Cairo calendar day, YYYY-MM-DD. */
  @IsString() date!: string;
  /** Preferred hour of day, 0–23 (the frontend's `timeHour`). */
  @IsNumber() timeHour!: number;
  @IsOptional() @IsString() description?: string;
}
export class UpdateServiceRequestDto {
  @IsString() @IsIn(['open', 'accepted', 'assigned', 'confirmed', 'done', 'cancelled']) status!: ServiceRequestStatus;
  @IsOptional() @IsString() bookingId?: string;
}

function requestNumber(): string {
  return `SR-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

@Injectable()
export class ServiceRequestsService {
  constructor(
    @InjectRepository(ServiceRequest) private requests: Repository<ServiceRequest>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Category) private categories: Repository<Category>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** R35 (S11-D-05 / S4-D-13) — service requests had ZERO notify calls.
   *  The owner (all active admins) and every type-matching home-services
   *  vendor owner are now notified on creation. */
  private async notify(userId: string, type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    await this.notifications.save(this.notifications.create({ userId, type, titleAr, bodyAr, data }));
  }
  private async notifyAdmins(type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}, skip: string[] = []) {
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) {
      if (skip.includes(a.id)) continue;
      await this.notify(a.id, type, titleAr, bodyAr, data);
    }
  }

  /** Offers for one service type, matched BY SERVICE TYPE (R-29):
   *  a priced service product (kind='service') of an APPROVED
   *  home-services vendor whose name or description names the type.
   *  The vendor name is never consulted. Cheapest first. */
  async offersFor(type: string) {
    const homeServices = await this.categories.findOne({ where: { slug: 'home-services' } });
    if (!homeServices) return [];
    const vendors = await this.vendors.find({
      where: { categoryId: homeServices.id, status: 'approved' },
    });
    if (!vendors.length) return [];
    const vById = new Map(vendors.map((v) => [v.id, v]));
    const products = await this.products.find({ where: { kind: 'service' } });
    const needle = type.trim();
    const out: Array<{ name: string; price: number; vendorId: string; vendorName: string; productId: string }> = [];
    for (const p of products) {
      const v = vById.get(p.vendorId);
      if (!v) continue;
      const hay = `${p.nameAr} ${p.description ?? ''}`;
      if (!hay.includes(needle)) continue;
      out.push({
        name: p.nameAr, price: Number(p.price),
        vendorId: v.id, vendorName: v.nameAr, productId: p.id,
      });
    }
    return out.sort((a, b) => a.price - b.price);
  }

  /** The service types one vendor offers: the types named by his
   *  service products' name/description, or by his own business
   *  name/description. A vendor with no type mention sees no
   *  requests — the list is type-matched, never «all requests». */
  private vendorServiceTypes(v: Vendor, serviceProducts: Product[]): string[] {
    const hay = [
      v.nameAr, v.description ?? '',
      ...serviceProducts.filter((p) => p.vendorId === v.id)
        .map((p) => `${p.nameAr} ${p.description ?? ''}`),
    ].join(' ');
    return SERVICE_REQUEST_TYPES.filter((t) => hay.includes(t));
  }

  private async present(r: ServiceRequest) {
    const customer = await this.users.findOne({ where: { id: r.userId } });
    return {
      ...r,
      no: r.requestNumber,
      customerName: customer?.fullName ?? null,
      offers: await this.offersFor(r.type),
    };
  }
  private async presentMany(rows: ServiceRequest[]) {
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) out.push(await this.present(r));
    return out;
  }

  async create(user: AuthedUser, dto: CreateServiceRequestDto) {
    if (!dto.area?.trim()) throw new BadRequestException('area is required');
    if (!dto.date || !/^\d{4}-\d{2}-\d{2}$/.test(dto.date) || Number.isNaN(Date.parse(dto.date))) {
      throw new BadRequestException('date is required as YYYY-MM-DD');
    }
    if (!Number.isInteger(dto.timeHour) || dto.timeHour < 0 || dto.timeHour > 23) {
      throw new BadRequestException('timeHour must be an integer hour 0–23');
    }
    // The request number is random (collision-safe via the unique
    // index + one retry); the frontend keys its local mirror on `no`.
    let saved: ServiceRequest | null = null;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      try {
        saved = await this.requests.save(this.requests.create({
          requestNumber: requestNumber(), userId: user.id,
          type: dto.type, area: dto.area.trim(), date: dto.date,
          timeHour: dto.timeHour, description: dto.description?.trim() ?? '',
          status: 'open',
        }));
      } catch (e) {
        if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') continue;
        throw e;
      }
    }
    if (!saved) throw new BadRequestException('Could not create the service request — please retry');
    const customer = await this.users.findOne({ where: { id: user.id } });
    const reqData = {
      serviceRequestId: saved.id, requestNumber: saved.requestNumber,
      customerId: user.id, customerName: customer?.fullName ?? null,
      type: saved.type, area: saved.area,
    };
    await this.notifyAdmins('service_request', 'طلب خدمة منزلية جديد',
      `طلب خدمة جديد (${saved.type}) من «${customer?.fullName ?? 'عميل'}» — ${saved.area} — ${saved.requestNumber}`,
      reqData);
    // Type-matching vendors: same match as offersFor/listVendor — an
    // approved home-services vendor whose service products name the type.
    try {
      const homeServices = await this.categories.findOne({ where: { slug: 'home-services' } });
      if (homeServices) {
        const vs = await this.vendors.find({ where: { categoryId: homeServices.id, status: 'approved' } });
        if (vs.length) {
          const serviceProducts = await this.products.find({ where: { kind: 'service' } });
          const notified = new Set<string>();
          for (const v of vs) {
            if (!this.vendorServiceTypes(v, serviceProducts).includes(saved.type)) continue;
            if (notified.has(v.ownerId)) continue;
            notified.add(v.ownerId);
            await this.notify(v.ownerId, 'service_request', 'طلب خدمة جديد في تخصصك',
              `طلب خدمة جديد (${saved.type}) من «${customer?.fullName ?? 'عميل'}» — ${saved.area} — ${saved.requestNumber}`,
              reqData);
          }
        }
      }
    } catch { /* best effort — the request itself is already saved */ }
    return this.present(saved);
  }

  async listMine(user: AuthedUser) {
    const rows = await this.requests.find({
      where: { userId: user.id }, order: { createdAt: 'DESC' },
    });
    return this.presentMany(rows);
  }

  /** Owner list. Default is the open work queue (?status=open);
   *  ?status=all lists every status. Any other status value filters
   *  to exactly that status. */
  async listAll(user: AuthedUser, status?: string) {
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db || db.role !== 'admin') throw new ForbiddenException('Only the owner can list all service requests');
    const wanted = status ?? 'open';
    const rows = await this.requests.find({
      where: wanted === 'all' ? {} : { status: wanted as ServiceRequestStatus },
      order: { createdAt: 'DESC' },
    });
    return this.presentMany(rows);
  }

  /** The caller's matching requests: only requests whose type is one
   *  of the service types his APPROVED home-services vendors offer.
   *  The owner sees everything here too (he owns the queue). */
  async listVendor(user: AuthedUser) {
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('User not found');
    if (db.role === 'admin') return this.listAll(user, 'all');
    const mine = await this.vendors.find({
      where: { ownerId: user.id, status: 'approved' },
    });
    if (!mine.length) return [];
    const homeServices = await this.categories.findOne({ where: { slug: 'home-services' } });
    const mineHome = homeServices
      ? mine.filter((v) => v.categoryId === homeServices.id) : [];
    if (!mineHome.length) return [];
    const serviceProducts = await this.products.find({ where: { kind: 'service' } });
    const types = new Set<string>();
    for (const v of mineHome) {
      for (const t of this.vendorServiceTypes(v, serviceProducts)) types.add(t);
    }
    if (!types.size) return [];
    const rows = await this.requests.find({
      where: [...types].map((type) => ({ type, status: 'open' as ServiceRequestStatus })),
      order: { createdAt: 'DESC' },
    });
    return this.presentMany(rows);
  }

  async update(user: AuthedUser, id: string, dto: UpdateServiceRequestDto) {
    const r = await this.requests.findOne({ where: { id } });
    if (!r) throw new NotFoundException('Service request not found');
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('User not found');
    const isOwner = db.role === 'admin';
    const isMine = r.userId === user.id;
    const allowed = SERVICE_REQUEST_TRANSITIONS[r.status] ?? [];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(`Cannot move a ${r.status} request to ${dto.status}`);
    }
    // Who may move it where: the owner anywhere legal; the customer
    // cancels his own or confirms it (offer chosen, bookingId
    // attached); a matching vendor accepts/assigns it. A vendor
    // confirming or a customer accepting someone else's request is a
    // 403, never a silent no-op.
    if (!isOwner) {
      if (isMine) {
        if (!['cancelled', 'confirmed'].includes(dto.status)) {
          throw new ForbiddenException('The customer may only cancel or confirm his own request');
        }
      } else {
        if (!['accepted', 'assigned'].includes(dto.status)) {
          throw new ForbiddenException('Only a matching vendor accepts a service request');
        }
        const mine = await this.vendors.find({
          where: { ownerId: user.id, status: 'approved' },
        });
        const homeServices = await this.categories.findOne({ where: { slug: 'home-services' } });
        const mineHome = homeServices
          ? mine.filter((v) => v.categoryId === homeServices.id) : [];
        const serviceProducts = await this.products.find({ where: { kind: 'service' } });
        const types = new Set<string>();
        for (const v of mineHome) {
          for (const t of this.vendorServiceTypes(v, serviceProducts)) types.add(t);
        }
        if (!types.has(r.type)) {
          throw new ForbiddenException('This request is not for one of your service types');
        }
      }
    }
    r.status = dto.status;
    if (dto.bookingId !== undefined) r.bookingId = dto.bookingId || null;
    const saved = await this.requests.save(r);
    return this.present(saved);
  }
}

@Controller('service-requests')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ServiceRequestsController {
  constructor(private svc: ServiceRequestsService) {}

  @RequirePermissions('service_requests.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateServiceRequestDto) {
    return this.svc.create(u, dto);
  }
  @RequirePermissions('service_requests.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMine(u); }
  /** Static routes before :id (same pattern as /orders/mine): 'mine',
   *  'vendor' and the owner list must not fall through to @Get(':id')
   *  and 500 on a uuid cast. */
  @RequirePermissions('service_requests.view')
  @Get('vendor') vendor(@CurrentUser() u: AuthedUser) { return this.svc.listVendor(u); }
  @RequirePermissions('service_requests.view')
  @Get() all(@CurrentUser() u: AuthedUser, @Query('status') status?: string) {
    return this.svc.listAll(u, status);
  }
  @RequirePermissions('service_requests.view')
  @Patch(':id') update(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: UpdateServiceRequestDto) {
    return this.svc.update(u, id, dto);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([ServiceRequest, User, Vendor, Product, Category, Notification])],
  providers: [ServiceRequestsService],
  controllers: [ServiceRequestsController],
  exports: [ServiceRequestsService],
})
export class ServiceRequestsModule {}
