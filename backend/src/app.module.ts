// Diarb Negm backend — AppModule.
// ORM choice: TypeORM (documented in README § "Tech decisions").
// synchronize: true is DEV ONLY — in production use migrations.
import { Module, Controller, Get } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ALL_ENTITIES } from './entities';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { CommerceModule } from './commerce/commerce.module';
import { PeopleModule } from './people/people.module';
import { AdminModule } from './admin/admin.module';
import { OpsModule } from './ops/ops.module';

@Controller()
export class HealthController {
  @Get('health')
  health() {
    return { status: 'ok', app: 'diarb-negm-backend', version: '0.1.0', db: 'postgresql' };
  }
  @Get()
  root() {
    return {
      app: 'Diarb Negm API | ديرب نجم',
      docs: 'See API.md in the backend folder',
      health: '/health',
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      // Hosted Postgres (e.g. Supabase): set DATABASE_URL (full URI, SSL on).
      // Local dev: DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME as before.
      ...(process.env.DATABASE_URL
        ? {
            url: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false },
          }
        : {
            host: process.env.DB_HOST ?? 'localhost',
            port: Number(process.env.DB_PORT ?? 5432),
            username: process.env.DB_USER ?? 'diarbnegm',
            password: process.env.DB_PASSWORD ?? 'diarbnegm_dev',
            database: process.env.DB_NAME ?? 'diarbnegm',
          }),
      entities: ALL_ENTITIES,
      synchronize: process.env.DB_SYNCHRONIZE !== 'false', // dev only; production: migrations
      logging: false,
    }),
    AuthModule,
    CatalogModule,
    CommerceModule,
    PeopleModule,
    AdminModule,
    OpsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
