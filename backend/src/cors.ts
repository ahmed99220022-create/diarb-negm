// تدقيق أمني 2026-12-12 — CORS كان `origin: true, credentials: true`:
// أي موقع في العالم يقدر يقرأ ردود الـAPI من متصفح زائر مسجّل.
// الواجهة معروفة العناوين، فقائمة سماح صريحة: GitHub Pages +
// Cloudflare Pages (المرآة) + أي عناوين إضافية من CORS_ORIGINS
// (مفصولة بفواصل، للنطاق الخاص لما يجهز) + localhost في التطوير بس.
// المصادقة Bearer token مش كوكيز، فـcredentials مش لازمة أصلًا —
// مقفولة، وبكده حتى origin مسموح ما يقدرش يبعت كوكيز جلسة.
import { isLocalDevEnv } from './prod-env';

const PROD_ORIGINS = [
  'https://ahmed99220022-create.github.io',
  'https://diarb-negm.pages.dev',
];

export function allowedCorsOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  // Audit-api-edge (LOW): validate extras as bare origins — a
  // stray '*' or a URL with a path used to be safe only by
  // accident of exact comparison. https anywhere; http only for
  // localhost in explicit local dev.
  const extra = (env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean)
    .filter((origin) => {
      try {
        const u = new URL(origin);
        if (u.origin !== origin) return false;
        if (u.protocol === 'https:') return true;
        return (
          u.protocol === 'http:' &&
          isLocalDevEnv(env) &&
          (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
        );
      } catch {
        return false;
      }
    });
  const origins = [...PROD_ORIGINS, ...extra];
  // Localhost origins only in explicit local dev/test — never on a
  // Railway deploy that merely forgot NODE_ENV (prod-env.ts).
  if (isLocalDevEnv(env)) {
    origins.push(
      'http://localhost:3000',
      'http://localhost:5173',
      'http://localhost:8080',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:8080',
    );
  }
  return [...new Set(origins)];
}

export function corsOptions(env: NodeJS.ProcessEnv = process.env) {
  const allowed = new Set(allowedCorsOrigins(env));
  return {
    origin: (
      origin: string | undefined,
      cb: (err: Error | null, ok?: boolean) => void,
    ) => {
      // طلبات بلا Origin (curl/تطبيقات/نفس الأصل) تمر؛ المتصفحات
      // من أصول غير مسموحة ما تاخدش ترويسات CORS فتتحجب قراءتها.
      if (!origin || allowed.has(origin.replace(/\/$/, '')))
        return cb(null, true);
      return cb(null, false);
    },
    // Continuous sessions: the HttpOnly refresh cookie is sent on
    // credentialed fetch to /auth/refresh only. Origin stays an
    // explicit allowlist (never reflected), so credentials are safe;
    // cookie endpoints additionally require a custom header + Origin
    // check (CSRF) in AuthController.
    credentials: true,
    // Ultimate-infra: let the frontend read the trace id on errors
    // so a user report can quote it (value is an opaque UUID).
    exposedHeaders: ['X-Request-Id', 'X-Ads-Scan-Truncated'], // adv8 P2-9: frontend (cross-origin) must read the ads truncation signal
    maxAge: 86400,
  };
}
