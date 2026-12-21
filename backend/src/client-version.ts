// PWA P1-4 — minimum client build gate (opt-in, owner-controlled).
//
// A tab/PWA left open for days kept running old code after a
// financial/security fix shipped, with only a dismissible toast as a
// signal. The frontend now sends X-DN-Build (its stamped build) on
// every API call. When the owner sets DN_MIN_CLIENT_BUILD (exact
// build) or DN_ALLOWED_CLIENT_BUILDS (comma list) in the server env,
// a MUTATION from a stamped web client whose build is not allowed is
// refused 426 CLIENT_UPDATE_REQUIRED so the client forces a reload
// instead of writing with an old contract.
//
// Deliberately conservative defaults:
// - env unset -> gate off, behaviour identical to before.
// - no X-DN-Build header -> allowed (non-web clients, curl, tests).
// - reads (GET/HEAD/OPTIONS) always allowed; only writes are gated.
// - /health and logout paths always allowed (a stale client must
//   still be able to sign out).
export function allowedClientBuilds(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const list = (env.DN_ALLOWED_CLIENT_BUILDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const min = (env.DN_MIN_CLIENT_BUILD ?? '').trim();
  if (min && !list.includes(min)) list.push(min);
  return list;
}

export function clientBuildAllowed(
  build: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const allowed = allowedClientBuilds(env);
  if (!allowed.length) return true;
  if (!build) return true;
  return allowed.includes(build.trim());
}

interface ClientVersionRequest {
  method?: string;
  path?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}
interface ClientVersionResponse {
  status(code: number): { json(body: unknown): unknown };
  setHeader?(name: string, value: string): unknown;
}

export function clientVersionMiddleware(env: NodeJS.ProcessEnv = process.env) {
  return function clientVersion(
    req: ClientVersionRequest,
    res: ClientVersionResponse,
    next: () => void,
  ): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      next();
      return;
    }
    const path = (req.path ?? (req.url ?? '').split('?')[0]).toLowerCase();
    if (
      path === '/health' ||
      path.startsWith('/auth/logout') ||
      path === '/auth/refresh'
    ) {
      next();
      return;
    }
    const raw = req.headers?.['x-dn-build'];
    const build = Array.isArray(raw) ? raw[0] : raw;
    if (clientBuildAllowed(build, env)) {
      next();
      return;
    }
    res.setHeader?.('Cache-Control', 'no-store');
    res.status(426).json({
      statusCode: 426,
      code: 'CLIENT_UPDATE_REQUIRED',
      message:
        'فيه إصدار جديد من المنصة ولازم تحدّث الصفحة قبل ما تكمل — حمّل الصفحة تاني وحاول مرة أخرى.',
    });
  };
}
