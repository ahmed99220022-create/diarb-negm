-- النسخة الاحتياطية الكاملة (أحمد 2026-12-11) — جداول تخزين النسخ.
-- أسماء الأعمدة camelCase مقتبسة مطابقة لما ينشئه TypeORM synchronize
-- من entities.ts، فالهجرة والـsynchronize يتقاربان على نفس المخطط.
-- RLS مفعّلة في هذه الهجرة نفسها، بلا policies وبلا FORCE (قاعدة
-- AGENTS.md) — وتُفرض أيضًا عند الإقلاع (rls.ts + BackupService).
CREATE TABLE IF NOT EXISTS public.platform_backups (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "kind" varchar(10) NOT NULL,
  "status" varchar(10) NOT NULL DEFAULT 'running',
  "nightlyDateCairo" date,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "finishedAt" timestamptz,
  "createdBy" uuid,
  "fileName" varchar NOT NULL,
  "sizeBytes" bigint NOT NULL DEFAULT 0,
  "sha256" varchar(64),
  "formatVersion" int NOT NULL DEFAULT 1,
  "appCommit" varchar NOT NULL,
  "tablesCount" int NOT NULL DEFAULT 0,
  "rowsTotal" bigint NOT NULL DEFAULT 0,
  "manifest" jsonb,
  "error" varchar,
  "attemptNo" int NOT NULL DEFAULT 1,
  "heartbeatAt" timestamptz,
  "leaseToken" uuid,
  CONSTRAINT "PK_platform_backups" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS public.platform_backup_chunks (
  "backupId" uuid NOT NULL,
  "seq" int NOT NULL,
  "data" bytea NOT NULL,
  CONSTRAINT "PK_platform_backup_chunks" PRIMARY KEY ("backupId", "seq"),
  CONSTRAINT "FK_platform_backup_chunks_backup" FOREIGN KEY ("backupId")
    REFERENCES public.platform_backups ("id") ON DELETE CASCADE
);
-- قفل الإنشاء الواحد: صف running وحيد في المنصة كلها.
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_one_running"
  ON public.platform_backups ((1)) WHERE "status" = 'running';
-- ليلة واحدة جارية/جاهزة لكل تاريخ قاهرة؛ failed لا تحجز الليلة
-- فإعادة المحاولة تُدرج صفًا جديدًا ويبقى أثر الفشل ظاهرًا.
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_nightly_date"
  ON public.platform_backups ("nightlyDateCairo")
  WHERE "kind" = 'nightly' AND "status" IN ('running', 'ready');
CREATE INDEX IF NOT EXISTS "IDX_platform_backups_status_created"
  ON public.platform_backups ("status", "createdAt");
ALTER TABLE public.platform_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_backup_chunks ENABLE ROW LEVEL SECURITY;
