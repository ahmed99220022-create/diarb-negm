// Gap inventory 2026-12-17 (security / permissions / isolation /
// privacy) — areas the earlier suites did NOT pin:
//  1) JWT algorithm pinning (alg=none / HS384 / expired / wrong key)
//     on BOTH guards (strict + optional-as-guest).
//  2) esc() (not escJs) left inside single-quoted onclick JS args —
//     the ultimate-security scan assertion was vacuous, so 21 sites
//     slipped through; this scan is the real one.
//  3) admin reportRowsToCsv formula-injection leading-whitespace
//     class drifted from csvCell/xlsxSafeText (\n, BOM, NBSP missing).
//  4) rate-limit path normalisation bypass spellings (backslash,
//     dot segments, ;params) for the auth flood guard.
//  5) pickAllowed prototype-pollution keys (__proto__/constructor).
//  6) notification IDOR by direct id tampering (markRead/delete).
//  7) vendor employee self-grant: grant gate is activity-owner only,
//     even for an employee holding vendor_team.manage / platform admin.
//  8) CSRF gate on cookie-authenticated refresh/logout calls.
//  9) secrets committed to the repo (tracked .env/key files + token
//     shapes), dependabot presence for dependency vulns.
// 10) raw-SQL interpolation allowlist (SQLi regression net).
// 11) upload sniffing rejects SVG/HTML disguised as an image.
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard, OptionalJwtGuard } from './common';
import { normalizePathForRateLimit } from './rate-limit-window';
import { pickAllowed } from './update-whitelist';
import { reportRowsToCsv } from './admin/admin.module';
import { PeopleService } from './people/people.module';
import { AuthController } from './auth/auth.module';
import { sniffImageType } from './uploads/uploads.module';
import { auditRowsByDetail } from './money-locks';

const ROOT = path.join(__dirname, '..', '..');
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';
const SECRET = 'gap-security-test-secret-0123456789';

function fakeDs() {
  const user = {
    id: USER_ID,
    status: 'active',
    statusExpiresAt: null,
    tokenVersion: 0,
    mustChangePassword: false,
    role: 'customer',
    emailVerified: true,
    phoneVerified: true,
    phone: '01000000000',
  };
  const session = {
    id: SID,
    userId: USER_ID,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 86400_000),
    stepUpRequired: false,
    authTimeAt: new Date(),
    createdAt: new Date(),
    lastUsedAt: new Date(),
    tokenVersion: 0,
  };
  return {
    getRepository: (entity: { name?: string }) => ({
      findOne: () =>
        Promise.resolve(entity?.name === 'AuthSession' ? session : user),
    }),
  };
}

function ctxFor(token: string) {
  const req: Record<string, unknown> = {
    headers: { authorization: `Bearer ${token}` },
    path: '/orders',
    method: 'GET',
  };
  return {
    req,
    ctx: {
      switchToHttp: () => ({ getRequest: () => req }),
    } as never,
  };
}

describe('gap-security 1) JWT algorithm pinning', () => {
  const jwt = new JwtService({ secret: SECRET });
  const payload = {
    sub: USER_ID,
    role: 'customer',
    typ: 'access',
    sid: SID,
    tv: 0,
  };
  const guard = () =>
    new JwtAuthGuard(jwt, {} as never, { get: () => fakeDs() } as never);
  const b64 = (o: object) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');

  it('accepts a genuine HS256 access token (regression)', async () => {
    const { ctx, req } = ctxFor(jwt.sign(payload));
    await expect(guard().canActivate(ctx)).resolves.toBe(true);
    expect((req.user as { id: string }).id).toBe(USER_ID);
  });

  it('rejects alg=none, HS384, expired and wrong-secret tokens', async () => {
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.`;
    const hs384 = jwt.sign(payload, { algorithm: 'HS384' } as never);
    const expired = jwt.sign(payload, { expiresIn: -10 });
    const wrong = new JwtService({
      secret: 'another-secret-0123456789abcdef',
    }).sign(payload);
    for (const token of [none, hs384, expired, wrong]) {
      await expect(guard().canActivate(ctxFor(token).ctx)).rejects.toThrow();
    }
  });

  it('optional guard treats an HS384 token as guest, never as the user', async () => {
    const opt = new OptionalJwtGuard(jwt, { get: () => fakeDs() } as never);
    const hs384 = jwt.sign(payload, { algorithm: 'HS384' } as never);
    const { ctx, req } = ctxFor(hs384);
    await expect(opt.canActivate(ctx)).resolves.toBe(true);
    expect(req.user).toBeUndefined();
  });
});

describe('gap-security 2) no esc() inside single-quoted onclick JS args', () => {
  it("every \\'...+ interpolation in a handler uses escJs, not esc", () => {
    const html = fs.readFileSync(
      path.join(ROOT, 'frontend', 'index.html'),
      'utf8',
    );
    const bad: string[] = [];
    html.split('\n').forEach((line, i) => {
      // \' + esc(  — a value interpolated into a single-quoted JS
      // string inside an inline handler. esc() does not escape the
      // quote or backslash, so a stored ' or trailing \ breaks out.
      if (/\\''\s*\+\s*esc\(/.test(line))
        bad.push(`${i + 1}: ${line.trim().slice(0, 120)}`);
    });
    expect(bad).toEqual([]);
  });

  it('audit detail key is bound as a parameter, never interpolated', async () => {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const qb = {
      where: (sql: string, params: Record<string, unknown>) => {
        seen.push([sql, params]);
        return qb;
      },
      andWhere: (sql: string, params: Record<string, unknown>) => {
        seen.push([sql, params]);
        return qb;
      },
      getMany: () => Promise.resolve([]),
    };
    const repo = {
      createQueryBuilder: () => qb,
      find: () => Promise.resolve([]),
    };
    const evil = "marker' OR '1'='1";
    await expect(
      auditRowsByDetail(repo as never, 'act', evil, 'v1'),
    ).rejects.toThrow('invalid audit detail key');
    await auditRowsByDetail(repo as never, 'act', 'someKey', 'v1');
    expect(seen[1][0]).toBe('a.details ->> :k = :v');
    expect(seen[1][1]).toEqual({ k: 'someKey', v: 'v1' });
    // 'marker' keeps the literal form the expression index matches.
    seen.length = 0;
    await auditRowsByDetail(repo as never, 'act', 'marker', 'v2');
    expect(seen[1]).toEqual(["a.details ->> 'marker' = :v", { v: 'v2' }]);
  });
});

describe('gap-security 3) admin CSV formula injection parity', () => {
  it('neutralises =, +, -, @ after newline/BOM/NBSP/tab/space', () => {
    const csv = reportRowsToCsv([
      ['\n=2+5'],
      ['\uFEFF@SUM(1)'],
      ['\u00A0+2+5'],
      ['\t\r-2+5'],
      [' =cmd'],
    ]);
    for (const cell of csv
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n')) {
      expect(cell.startsWith("'") || cell.startsWith('"\'')).toBe(true);
    }
  });

  it('keeps pure numeric strings and plain Arabic text untouched', () => {
    const csv = reportRowsToCsv([['-147.00', 'نشاط تجريبي']]);
    expect(csv).toContain('-147.00,نشاط تجريبي');
  });
});

describe('gap-security 4) rate-limit path normalisation spellings', () => {
  it('backslash, dot-segment and ;param spellings match the guarded path', () => {
    expect(normalizePathForRateLimit('/login')).toBe('/login');
    expect(normalizePathForRateLimit('\\login')).toBe('/login');
    expect(normalizePathForRateLimit('/./login')).toBe('/login');
    expect(normalizePathForRateLimit('/x/../login')).toBe('/login');
    expect(normalizePathForRateLimit('/login;jsessionid=abc')).toBe('/login');
    expect(normalizePathForRateLimit('/%2e/login')).toBe('/login');
    expect(normalizePathForRateLimit('//LOGIN/')).toBe('/login');
  });

  it('does not collapse distinct paths together', () => {
    expect(normalizePathForRateLimit('/login-email')).toBe('/login-email');
    expect(normalizePathForRateLimit('/auth/login')).toBe('/auth/login');
    expect(normalizePathForRateLimit('/')).toBe('/');
  });
});

describe('gap-security 5) pickAllowed prototype pollution', () => {
  it('never copies __proto__/constructor/prototype even if listed', () => {
    const dto = JSON.parse(
      '{"__proto__":{"polluted":1},"constructor":{"x":1},"name":"ok"}',
    ) as Record<string, unknown>;
    const out = pickAllowed(dto, [
      '__proto__',
      'constructor',
      'prototype',
      'name',
    ]) as Record<string, unknown>;
    expect(out.name).toBe('ok');
    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
});

describe('gap-security 6) notification IDOR by direct id', () => {
  const svc = () => {
    const s = Object.create(PeopleService.prototype) as PeopleService;
    const mine = { id: SID, userId: USER_ID, isRead: false };
    const calls: Array<[string, unknown]> = [];
    // Faithful repo semantics for the conditional-update/delete
    // implementation: a row matches ONLY on (id AND userId), so a
    // foreign id affects 0 rows exactly as Postgres would.
    (s as unknown as Record<string, unknown>).notifications = {
      findOne: ({ where }: { where: { id: string; userId: string } }) =>
        Promise.resolve(
          where.id === mine.id && where.userId === mine.userId ? mine : null,
        ),
      update: (where: { id?: string; userId: string }, patch: object) => {
        calls.push(['update', where]);
        const hit =
          where.userId === mine.userId &&
          (where.id === undefined || where.id === mine.id);
        if (hit) Object.assign(mine, patch);
        return Promise.resolve({ affected: hit ? 1 : 0 });
      },
      delete: (where: { id?: string; userId: string }) => {
        calls.push(['delete', where]);
        const hit =
          where.userId === mine.userId &&
          (where.id === undefined || where.id === mine.id);
        return Promise.resolve({ affected: hit ? 1 : 0 });
      },
      count: ({ where }: { where: unknown }) => {
        calls.push(['count', where]);
        return Promise.resolve(0);
      },
    };
    return Object.assign(s, { __mine: mine, __calls: calls });
  };

  it('another user cannot mark-read or delete my notification by id', async () => {
    const s = svc();
    await expect(
      s.markRead('99999999-9999-4999-8999-999999999999', SID),
    ).rejects.toThrow();
    await expect(
      s.deleteNotification('99999999-9999-4999-8999-999999999999', SID),
    ).rejects.toThrow();
  });

  it('non-UUID id is a clean 404, owner still succeeds (regression)', async () => {
    const s = svc();
    await expect(s.markRead(USER_ID, "1' OR '1'='1")).rejects.toThrow();
    await expect(
      s.deleteNotification(USER_ID, "1' OR '1'='1"),
    ).rejects.toThrow();
    // Non-UUID ids never reach the repository at all.
    expect(s.__calls).toEqual([]);
    await expect(s.markRead(USER_ID, SID)).resolves.toMatchObject({
      isRead: true,
    });
    await expect(s.deleteNotification(USER_ID, SID)).resolves.toEqual({
      deleted: true,
    });
  });

  it('foreign mark-read/delete leave the row untouched; bulk paths stay caller-scoped', async () => {
    const s = svc();
    const other = '99999999-9999-4999-8999-999999999999';
    await expect(s.markRead(other, SID)).rejects.toThrow();
    await expect(s.deleteNotification(other, SID)).rejects.toThrow();
    expect(s.__mine.isRead).toBe(false);
    await s.markAllRead(USER_ID);
    await s.clearAllNotifications(USER_ID);
    await s.unreadCount(USER_ID);
    // Every bulk/count criterion carries the caller's userId and
    // nothing else that could widen it to another user's rows.
    expect(s.__calls.slice(-3)).toEqual([
      ['update', { userId: USER_ID, isRead: false }],
      ['delete', { userId: USER_ID }],
      ['count', { userId: USER_ID, isRead: false }],
    ]);
  });
});

describe('gap-security 7) employee cannot grant/edit team permissions', () => {
  it('grant gate admits only the activity owner (not employee, not admin)', async () => {
    interface GateSvc {
      vendors: { findOne: () => Promise<{ id: string; ownerId: string }> };
      vendorGrantOwnerOnly: (
        v: string,
        u: unknown,
      ) => Promise<{ id: string; ownerId: string }>;
    }
    const s = Object.create(PeopleService.prototype) as GateSvc;
    const vendor = { id: SID, ownerId: USER_ID };
    s.vendors = { findOne: () => Promise.resolve(vendor) };
    const gate = (v: string, u: unknown) => s.vendorGrantOwnerOnly(v, u);
    await expect(gate(SID, { id: USER_ID, role: 'vendor' })).resolves.toBe(
      vendor,
    );
    // An employee of the activity (even a manager) and the platform
    // admin are both outside the grant scope — self-grant included.
    await expect(
      gate(SID, {
        id: '33333333-3333-4333-8333-333333333333',
        role: 'employee',
      }),
    ).rejects.toThrow();
    await expect(
      gate(SID, { id: '44444444-4444-4444-8444-444444444444', role: 'admin' }),
    ).rejects.toThrow();
  });
});

describe('gap-security 8) CSRF gate on cookie-authenticated calls', () => {
  const ctrl = Object.create(AuthController.prototype) as {
    assertCookieRequest: (r: unknown) => void;
  };
  const assertCookie = (r: unknown) => ctrl.assertCookieRequest(r);

  it('missing custom header or foreign Origin is refused', () => {
    expect(() => assertCookie({ headers: {} })).toThrow();
    expect(() =>
      assertCookie({
        headers: { 'x-dn-client': 'web', origin: 'https://evil.example' },
      }),
    ).toThrow();
  });

  it('allowlisted Origin + custom header passes (regression)', () => {
    expect(() =>
      assertCookie({
        headers: {
          'x-dn-client': 'web',
          origin: 'https://diarb-negm.pages.dev',
        },
      }),
    ).not.toThrow();
  });
});

describe('gap-security 9) no secrets committed; dependabot watches deps', () => {
  it('no tracked .env (non-example), key or token-shaped secret', () => {
    // Gate snapshots may carry no .git (29172eff final gate): the
    // scan must still run there, so fall back to a tree walk that
    // skips VCS/deps/build output instead of crashing.
    let files: string[];
    try {
      files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
    } catch {
      const skip = new Set(['.git', 'node_modules', 'dist', 'coverage']);
      const walk = (d: string, rel: string): string[] =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
          if (skip.has(e.name)) return [];
          const r = rel ? `${rel}/${e.name}` : e.name;
          return e.isDirectory() ? walk(path.join(d, e.name), r) : [r];
        });
      files = walk(ROOT, '');
    }
    expect(files.length).toBeGreaterThan(100);
    const badNames = files.filter(
      (f) =>
        (/(^|\/)\.env($|\.)/.test(f) &&
          !/\.(example|sample|template)$/.test(f)) ||
        /\.(pem|key|p12|pfx)$/.test(f),
    );
    expect(badNames).toEqual([]);
    // AKIA… is an AWS access-key id only as a STANDALONE token
    // (delimited by quote/space/=…): the same 20 chars occurring
    // inside a multi-megabyte base64 wasm blob are random bytes,
    // not a credential (proven false positive 2026-12-21: vendored
    // tesseract cores, sha256-pinned in SHA256SUMS, matches sit
    // >1M chars inside the base64 run). Other shapes keep their
    // original unanchored form.
    const shapes =
      /(?<![A-Za-z0-9+/=_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9+/=_-])|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[bap]-[A-Za-z0-9-]{10,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
    // Fixtures that intentionally carry fake shapes for redaction tests.
    const fixtures = new Set([
      'backend/src/log-redaction-sinks.spec.ts',
      'backend/src/gap-security-20261217.spec.ts',
    ]);
    const hits: string[] = [];
    for (const f of files) {
      if (
        fixtures.has(f) ||
        /package-lock\.json$|\.(png|jpe?g|webp|gif|ico|woff2?|pdf|zip)$/.test(f)
      )
        continue;
      const full = path.join(ROOT, f);
      if (!fs.existsSync(full) || fs.statSync(full).size > 8 * 1024 * 1024)
        continue;
      if (shapes.test(fs.readFileSync(full, 'utf8'))) hits.push(f);
    }
    expect(hits).toEqual([]);
  });

  it('secret shapes still catch a delimited key, ignore blob-embedded bytes', () => {
    const shapes =
      /(?<![A-Za-z0-9+/=_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9+/=_-])|ghp_[A-Za-z0-9]{30,}/;
    const fake = 'AKIA' + 'A'.repeat(16);
    expect(shapes.test(`key = "${fake}"`)).toBe(true);
    expect(shapes.test(`ghp_${'a'.repeat(36)}`)).toBe(true);
    expect(shapes.test(`x${fake}y`)).toBe(false);
  });

  it('dependabot covers npm backend + github-actions', () => {
    const yml = fs.readFileSync(
      path.join(ROOT, '.github', 'dependabot.yml'),
      'utf8',
    );
    expect(yml).toContain('package-ecosystem: npm');
    expect(yml).toContain('package-ecosystem: github-actions');
  });
});

describe('gap-security 10) raw SQL interpolation allowlist', () => {
  it('every ${} inside a query/where template is a known-safe fragment', () => {
    const srcDir = path.join(ROOT, 'backend', 'src');
    const walk = (d: string): string[] =>
      fs
        .readdirSync(d, { withFileTypes: true })
        .flatMap((e) =>
          e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)],
        );
    const bad: string[] = [];
    for (const file of walk(srcDir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'),
    )) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(
        /\.(?:query|where|andWhere|orWhere)\(\s*`([^`]*)`/g,
      )) {
        for (const interp of m[1].matchAll(/\$\{([^}]*)\}/g)) {
          const expr = interp[1].trim();
          // Internal SQL fragments built only from literals/column
          // names in code (admin revenue aggregates, backup quoting,
          // wallet-ledger where fragments with $n params, fixed
          // table-name lists) — never request data. A NEW fragment
          // name fails here until a human reviews it into this list.
          // A fragment name is proven safe only when its SOLE
          // definition in this file is a const template literal
          // with no interpolation of its own (e.g.
          // JOB_VENDOR_POWERS_SQL, foldExpr): the interpolated
          // text is then fixed at authoring time, never input.
          const constLiteral = (name: string) => {
            const defs = [
              ...text.matchAll(
                new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=`, 'g'),
              ),
            ];
            if (defs.length !== 1) return false;
            const m = text.match(
              new RegExp(`\\bconst\\s+${name}\\s*=\\s*` + '`([^`]*)`'),
            );
            return !!m && !m[1].includes('${');
          };
          const safe =
            /^norm\('[\w."]+'\)$/.test(expr) ||
            /^fold\('[\w."]+'\)$/.test(expr) ||
            (/^[A-Za-z_$][\w$]*$/.test(expr) && constLiteral(expr)) ||
            /^rangeTail\(/.test(expr) ||
            /^refundJoinSql\('/.test(expr) ||
            /^quoteIdent\(/.test(expr) ||
            /^this\.selectList\(table\)$/.test(expr) ||
            /^qIdent\(r\.(table|column)_name\)$/.test(expr) ||
            /^table\.replace\(/.test(expr) ||
            // Reviewed 2026-12-22: literal column fold, numeric
            // timeout floor, fixed DDL type map, identifier-
            // validated JSON key, literal batch size.
            /^fold\('[\w."]+'\)$/.test(expr) ||
            /^Math\.floor\(/.test(expr) ||
            expr === 'ACTION_IDEMPOTENCY_ADDABLE[want.name]' ||
            expr === 'foldExpr' ||
            expr === 'detailKey' ||
            expr === 'BATCH' ||
            [
              'normLike',
              'like',
              'i18nLike',
              'nameArFold',
              'ownerNameFold',
              'activeCategoryGate',
              'zone',
              'table',
              'order',
              'whereSql',
              'nHeadBook',
              'nHeadOrd',
              'nOrdVend',
              'nBookVend',
              'nOrdDay',
              'nBookDay',
              'nRefOwed',
              'nRefPend',
              'orderDay',
              'orderAccruesSql',
              'collectedOrderTotalSql',
              'orderPctSql',
              'bookingCommissionSql',
              'insertGuard',
              'updateOrderGuard',
              // owner restore: quoted column lists, $n placeholders,
              // fixed OVERRIDING literal — never request data.
              'colSql',
              'selectList',
              "hasIdentity ? 'OVERRIDING SYSTEM VALUE' : ''",
              "values.join(', ')",
              // Reviewed cycle4: FK orphan fragments from
              // quoteIdent(catalog columns); literal ISO regex;
              // public branch from literal slug/type map + params.
              'notNull',
              'match',
              'isoDate',
              '_publicBranch',
            ].includes(expr);
          if (!safe) bad.push(`${path.relative(ROOT, file)}: \${${expr}}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('gap-security 11) upload sniffing rejects scriptable images', () => {
  it('SVG/HTML/GIF disguised uploads sniff as null; real JPEG/PNG pass', () => {
    expect(sniffImageType(Buffer.from('<svg onload=alert(1)>'))).toBeNull();
    expect(
      sniffImageType(Buffer.from('<html><script>alert(1)</script>')),
    ).toBeNull();
    expect(sniffImageType(Buffer.from('GIF89a'))).toBeNull();
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      'image/jpeg',
    );
    expect(
      sniffImageType(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe('image/png');
  });
});
