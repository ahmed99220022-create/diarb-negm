// Owner-published news (fix round 35, D-44 / sections item 7).
// Before this, saveNews() only pushed to localStorage — an
// owner-published news item never left the owner's device, and the
// public view read the same local list seeded with 4 demo items.
// News now lives on the server: public GET /news (newest first),
// owner-only POST / PATCH / DELETE. The source is mandatory and shown
// on every card (audit rule: no news without a trusted source).
// Visibility default is UNCHANGED (news hidden by default per Ahmed's
// 2026-11-25 decision) — only the persistence was broken. No demo
// rows are seeded: an empty news list is honest.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body,
  UseGuards, NotFoundException, ForbiddenException, ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional } from 'class-validator';
import { NewsItem, User } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';

export class CreateNewsDto {
  @IsString() title!: string;
  @IsString() body!: string;
  @IsString() source!: string;
  @IsOptional() @IsString() cat?: string;
  @IsOptional() @IsString() date?: string;
}
export class UpdateNewsDto {
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsString() body?: string;
  @IsOptional() @IsString() source?: string;
  @IsOptional() @IsString() cat?: string;
  @IsOptional() @IsString() date?: string;
}

/** Today in Africa/Cairo (YYYY-MM-DD) — the display date when the
 *  owner does not pick one. */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
}

function presentNews(n: NewsItem) {
  return {
    id: n.id, title: n.title, body: n.body, source: n.source,
    cat: n.cat ?? null, date: n.date, createdAt: n.createdAt, updatedAt: n.updatedAt,
  };
}

@Injectable()
export class NewsService {
  constructor(
    @InjectRepository(NewsItem) private news: Repository<NewsItem>,
    @InjectRepository(User) private users: Repository<User>,
  ) {}

  private async assertOwner(user: AuthedUser) {
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db || db.role !== 'admin') {
      throw new ForbiddenException('Only the owner can publish news');
    }
  }

  async list() {
    const rows = await this.news.find({ order: { createdAt: 'DESC' } });
    return rows.map(presentNews);
  }

  async create(user: AuthedUser, dto: CreateNewsDto) {
    await this.assertOwner(user);
    if (!dto.source?.trim()) throw new ForbiddenException('News source is required');
    const date = dto.date?.trim() || cairoToday();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
      throw new ForbiddenException('date is required as YYYY-MM-DD');
    }
    const saved: NewsItem = await this.news.save(this.news.create({
      title: dto.title.trim(), body: dto.body.trim(),
      source: dto.source.trim(), cat: dto.cat?.trim() || undefined, date,
    }));
    return presentNews(saved);
  }

  async update(user: AuthedUser, id: string, dto: UpdateNewsDto) {
    await this.assertOwner(user);
    const n = await this.news.findOne({ where: { id } });
    if (!n) throw new NotFoundException('News item not found');
    if (dto.title !== undefined) n.title = dto.title.trim();
    if (dto.body !== undefined) n.body = dto.body.trim();
    if (dto.source !== undefined) {
      if (!dto.source.trim()) throw new ForbiddenException('News source is required');
      n.source = dto.source.trim();
    }
    if (dto.cat !== undefined) n.cat = dto.cat?.trim() || undefined;
    if (dto.date !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dto.date) || Number.isNaN(Date.parse(dto.date))) {
        throw new ForbiddenException('date is required as YYYY-MM-DD');
      }
      n.date = dto.date;
    }
    const saved: NewsItem = await this.news.save(n);
    return presentNews(saved);
  }

  async remove(user: AuthedUser, id: string) {
    await this.assertOwner(user);
    const n = await this.news.findOne({ where: { id } });
    if (!n) throw new NotFoundException('News item not found');
    await this.news.remove(n);
    return { deleted: true, newsId: id };
  }
}

@Controller('news')
export class NewsController {
  constructor(private svc: NewsService) {}

  /** Public news list, newest first. */
  @Get() list() {
    return this.svc.list();
  }
  /** Owner publishes a news item. */
  @UseGuards(JwtAuthGuard)
  @Post() create(@CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateNewsDto) {
    return this.svc.create(u, dto);
  }
  /** Owner edits a news item. */
  @UseGuards(JwtAuthGuard)
  @Patch(':id') update(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateNewsDto) {
    return this.svc.update(u, id, dto);
  }
  /** Owner deletes a news item. */
  @UseGuards(JwtAuthGuard)
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.remove(u, id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([NewsItem, User])],
  providers: [NewsService],
  controllers: [NewsController],
  exports: [NewsService],
})
export class NewsModule {}
