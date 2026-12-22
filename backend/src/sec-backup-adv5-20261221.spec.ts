// Adv5 security + backup fixes (2026-12-21): 5 sec P2 +
// backup 3 P1 + 7 P2 from diarb-negm-adv5-sec-2026-12-21.md and
// diarb-negm-adv5-backup-2026-12-21.md, on base 2635f069.
import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import { User, userSelectWithPasswordHash } from './entities';
import { JwtAuthGuard } from './common';
import { legacyOwnerOnlyRouteFor } from './action-registry/legacy-high-owner.interceptor';
import { loopbackEscapeAllowed } from './ssrf-guard';
import { createCloudflareAiImageProvider } from './ai-image-cloudflare';
import {
  ENV_VAR_NAMES_EXPECTED,
  EXCLUDED_TABLES,
  EXCLUDED_TABLE_REASONS,
  postDeployBackupWarning,
} from './backup/backup.service';
import {
  restoreUniqueConstraintProblems,
  type RestoreDoc,
} from './backup/backup-restore';

const BACKEND = path.join(__dirname, '..');
const ROOT = path.join(BACKEND, '..');
const read = (p: string) => fs.readFileSync(p, 'utf8');
const src = (p: string) => read(path.join(__dirname, p));

describe('sec P2-1 impersonation cannot phone-claim', () => {
  it('guard denies imp token on phone-claim object/finalize (any case)', async () => {
    const guard = new JwtAuthGuard(
      {
        verify: () => ({
          sub: '33333333-3333-4333-8333-333333333333',
          role: 'customer',
          imp: true,
          impBy: '11111111-1111-4111-8111-111111111111',
          impSid: 'sid-1',
          impTv: 0,
        }),
      } as never,
      { getAllAndOverride: () => undefined } as never,
      { get: () => ({}) } as never,
    );
    for (const p of [
      '/auth/phone-claim/object',
      '/auth/phone-claim/finalize',
      '/AUTH/PHONE-CLAIM/FINALIZE',
      '/auth/phone-claim/object/',
    ]) {
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: 'Bearer x' },
            path: p,
            url: p,
            method: 'POST',
          }),
        }),
      } as never;
      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        status: 403,
      });
    }
  });
});

describe('sec P2-2 legacy interceptor HEAD + canonicalisation', () => {
  it('HEAD matches the GET-classified high route', () => {
    const route = legacyOwnerOnlyRouteFor(
      'HEAD',
      '/admin/backups/44444444-4444-4444-8444-444444444444/download',
    );
    expect(route?.method).toBe('GET');
    expect(route?.risk).toBe('high');
  });
  it('alternate spellings still match (dot-segments, ;param, backslash)', () => {
    for (const p of [
      '/admin/./backups/44444444-4444-4444-8444-444444444444/download',
      '/admin/backups/44444444-4444-4444-8444-444444444444/download;x=1',
      '\\admin\\backups\\44444444-4444-4444-8444-444444444444\\download',
      '//ADMIN//BACKUPS//44444444-4444-4444-8444-444444444444//DOWNLOAD',
    ]) {
      expect(legacyOwnerOnlyRouteFor('GET', p)?.risk).toBe('high');
    }
  });
  it('HEAD on a non-legacy route stays unmatched', () => {
    expect(legacyOwnerOnlyRouteFor('HEAD', '/health')).toBeUndefined();
  });
});

describe('sec P2-3 loopback escape needs a loopback literal', () => {
  it('flag alone never suffices for public/private names', () => {
    expect(loopbackEscapeAllowed('https://example.com/x', true)).toBe(false);
    expect(loopbackEscapeAllowed('https://10.0.0.5/x', true)).toBe(false);
    expect(loopbackEscapeAllowed('https://192.168.1.9/x', true)).toBe(false);
    expect(loopbackEscapeAllowed('not a url', true)).toBe(false);
  });
  it('loopback literals pass only with the local-dev flag', () => {
    expect(loopbackEscapeAllowed('http://localhost:3000/health', true)).toBe(
      true,
    );
    expect(loopbackEscapeAllowed('http://127.0.0.1:3000/health', true)).toBe(
      true,
    );
    expect(loopbackEscapeAllowed('http://[::1]:3000/health', true)).toBe(true);
    expect(loopbackEscapeAllowed('http://localhost:3000/health', false)).toBe(
      false,
    );
  });
  it('expansion/hosting/receipt callers use the helper, no bare flag', () => {
    for (const f of [
      'expansion-center/expansion-center.module.ts',
      'hosting/hosting.module.ts',
      'receipt-antifraud.ts',
    ]) {
      const s = src(f);
      expect(s).toContain('loopbackEscapeAllowed(');
      expect(s).not.toMatch(
        /allowLoopback: isLocalDevEnv\(\) && process\.env\.LOCAL_DEV/,
      );
    }
  });
});

describe('sec P2-4 fixed-host fetch refuses redirects', () => {
  it('whatsapp + gmail fetch pin redirect:error', () => {
    expect(src('whatsapp/whatsapp.module.ts')).toContain("redirect: 'error'");
    expect(src('mail/mailer.service.ts')).toContain("redirect: 'error'");
  });
  it('cloudflare provider sends redirect:error with the bearer call', async () => {
    let seenInit: Record<string, unknown> | null = null;
    const provider = createCloudflareAiImageProvider(
      { accountId: 'acct', apiToken: 'tok', model: '@cf/test/model' },
      (_url: string, init: Record<string, unknown>) => {
        seenInit = init;
        return Promise.resolve({
          ok: false,
          status: 500,
          headers: { get: () => 'application/json' },
          json: () => Promise.resolve({}),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        });
      },
    );
    await expect(
      provider.generate('x', new AbortController().signal),
    ).rejects.toThrow();
    expect(seenInit).toMatchObject({ redirect: 'error' });
  });
});

describe('sec P2-5 passwordHash select:false + toJSON', () => {
  it('both secret columns are select:false in entity metadata', () => {
    const cols = getMetadataArgsStorage().columns.filter(
      (c) => c.target === User,
    );
    for (const prop of ['passwordHash', 'logoutNonceHash']) {
      const col = cols.find((c) => c.propertyName === prop);
      expect(col?.options?.select).toBe(false);
    }
  });
  it('JSON serialisation never carries the secrets', () => {
    const u = Object.assign(new User(), {
      id: 'u1',
      fullName: 'X',
      passwordHash: 'HASH-SECRET',
      logoutNonceHash: 'NONCE-SECRET',
    });
    const json = JSON.stringify(u);
    expect(json).not.toContain('HASH-SECRET');
    expect(json).not.toContain('NONCE-SECRET');
    expect(json).not.toContain('passwordHash');
    expect(json).toContain('fullName');
  });
  it('explicit select names every column; metadata-less fake = undefined', () => {
    const sel = userSelectWithPasswordHash({
      columns: [{ propertyName: 'id' }, { propertyName: 'passwordHash' }],
    });
    expect(sel).toEqual({ id: true, passwordHash: true });
    expect(userSelectWithPasswordHash(undefined)).toBeUndefined();
    expect(userSelectWithPasswordHash(null)).toBeUndefined();
  });
  it('every bcrypt.compare credential loader loads the hash explicitly', () => {
    const auth = src('auth/auth.module.ts');
    // 8 credential loaders: stepUp, login, verify-for-reset,
    // reset same-password, verifyEmail, loginEmail,
    // changePassword, verifyPhoneOtp.
    expect(auth.match(/this\.findUserWithHash\(/g)).toHaveLength(8);
    expect(src('seed.ts')).toContain('userSelectWithPasswordHash');
  });
});

describe('backup P1-1 applied migration byte-identical', () => {
  it('fresh-schema carries no receiptPhotoUnfetchable; the new file adds it later in chain', () => {
    const fresh = read(
      path.join(BACKEND, 'migrations/fresh-schema-convergence.sql'),
    );
    expect(fresh).not.toContain('receiptPhotoUnfetchable');
    const money = read(
      path.join(
        BACKEND,
        'migrations/money-medium-receipt-photo-unfetchable.sql',
      ),
    );
    expect(money).toContain('receiptPhotoUnfetchable');
    const chain = read(path.join(BACKEND, 'migrations/run-all.sh'));
    expect(chain.indexOf('fresh-schema-convergence.sql')).toBeLessThan(
      chain.indexOf('money-medium-receipt-photo-unfetchable.sql'),
    );
  });
});

describe('backup P1-2/P2-6 env documentation', () => {
  it('the 7 merged vars are documented and the glued line is split', () => {
    const env = read(path.join(BACKEND, '.env.example'));
    for (const v of [
      'AI_PRODUCT_IMAGE_GLOBAL_DAILY_LIMIT',
      'AI_PRODUCT_IMAGE_OWNER_DAILY_LIMIT',
      'AUTH_LOGIN_TARPIT_MS',
      'AUTH_ENUM_PAD_MS',
      'DN_ALLOWED_CLIENT_BUILDS',
      'DN_MIN_CLIENT_BUILD',
      'SCALE_BUS_HMAC_SECRET',
    ]) {
      expect(env).toMatch(new RegExp(`^# ${v}=`, 'm'));
    }
    expect(env).not.toContain('KEEP=14#');
    expect(env).toMatch(/^# BACKUP_OFFSITE_RETENTION_KEEP=14$/m);
  });
});

describe('backup P1-3/P2-4 phone_claims + manifest honesty', () => {
  it('phone_claims excluded from backups with its real reason', () => {
    expect(EXCLUDED_TABLES).toContain('phone_claims');
    for (const t of EXCLUDED_TABLES) {
      expect(EXCLUDED_TABLE_REASONS[t]).toBeTruthy();
    }
    expect(EXCLUDED_TABLE_REASONS.phone_claims).not.toBe(
      'backup storage itself',
    );
    expect(EXCLUDED_TABLE_REASONS.action_idempotency_records).not.toBe(
      'backup storage itself',
    );
  });
  it('operator restore tool drops claim rows and recreates empty', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const tool = require('../tools/restore-backup.js') as {
      RUNTIME_CLEAR_TABLES: string[];
      PHONE_CLAIMS_DDL: string;
      phoneClaimsTableToCreate: (names: string[]) => string[];
    };
    // Coverage P1-9 (2026-12-21) extended the runtime-clear set
    // to the session/OTP/lockout tables (hashes excluded from
    // backups, never resurrected by a restore).
    expect(tool.RUNTIME_CLEAR_TABLES).toEqual([
      // Adv7-backup P2-11 additions first.
      'action_idempotency_records',
      'platform_backups',
      'platform_backup_chunks',
      'phone_claims',
      'auth_sessions',
      'auth_refresh_tokens',
      'otp_codes',
      'logout_nonces',
      'auth_lockout_counters',
    ]);
    expect(tool.phoneClaimsTableToCreate([])).toEqual(['phone_claims']);
    expect(tool.phoneClaimsTableToCreate(['phone_claims'])).toEqual([]);
    expect(tool.PHONE_CLAIMS_DDL).toContain('ENABLE ROW LEVEL SECURITY');
    expect(tool.PHONE_CLAIMS_DDL).toContain('UQ_phone_claims_pending_phone');
    const toolSrc = read(path.join(BACKEND, 'tools/restore-backup.js'));
    expect(toolSrc).toContain('RUNTIME_CLEAR_TABLES.includes(t.name)');
  });
  it('manifest env names mirror .env.example exactly', () => {
    const env = read(path.join(BACKEND, '.env.example'));
    const names: string[] = [];
    for (const line of env.split('\n')) {
      const m = /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
      if (m && !names.includes(m[1])) names.push(m[1]);
    }
    expect([...ENV_VAR_NAMES_EXPECTED].sort()).toEqual([...names].sort());
    for (const v of ['CARD_GATEWAY_ENABLED', 'SCALE_BUS_HMAC_SECRET']) {
      if (names.includes(v)) expect(ENV_VAR_NAMES_EXPECTED).toContain(v);
    }
  });
});

describe('backup P2-1 post-deploy backup warning', () => {
  it('warns until a ready backup from the current build exists', () => {
    expect(postDeployBackupWarning([], 'abcdef123456')).toContain('البناء');
    expect(
      postDeployBackupWarning(
        [{ status: 'ready', appCommit: 'oldbuild999' }],
        'abcdef123456',
      ),
    ).toContain('البناء');
    expect(
      postDeployBackupWarning(
        [{ status: 'ready', appCommit: 'abcdef1' }],
        'abcdef123456',
      ),
    ).toBeNull();
    expect(
      postDeployBackupWarning(
        [{ status: 'running', appCommit: 'abcdef123456' }],
        'abcdef123456',
      ),
    ).toContain('البناء');
    expect(postDeployBackupWarning([], '')).toBeNull();
  });
  it('publish checklist is mandatory in migrations README', () => {
    const readme = read(path.join(BACKEND, 'migrations/README.md'));
    expect(readme).toContain('Publish checklist (mandatory');
    expect(readme).toContain('manual encrypted backup');
  });
});

describe('backup P2-3 fallback/local boot paths', () => {
  it('render fallback carries the backup gate values', () => {
    const render = read(path.join(ROOT, 'render.yaml'));
    expect(render).toMatch(/PLATFORM_BACKUP_ENABLED\s*\n\s*value: 'true'/);
    expect(render).toContain('BACKUP_ENCRYPTION_REQUIRED');
    expect(render).toMatch(/BACKUP_ENCRYPTION_KEY\s*\n\s*sync: false/);
    expect(render).not.toMatch(/PLATFORM_BACKUP_ENABLED\s*\n\s*value: 'false'/);
  });
  it('staging compose requires the key explicitly; local compose is development', () => {
    const staging = read(
      path.join(ROOT, 'infra/compose/docker-compose.staging.yml'),
    );
    expect(staging).toContain('PLATFORM_BACKUP_ENABLED');
    expect(staging).toContain('${BACKUP_ENCRYPTION_KEY:?');
    const local = read(path.join(BACKEND, 'docker-compose.yml'));
    expect(local).toContain('NODE_ENV: development');
    // hf-space legacy (the only image that baked
    // BACKUP_ENCRYPTION_REQUIRED=true) was deleted by
    // coverage-infra; pin that it stays gone. The backend image
    // never carried the flag — render/staging set it explicitly
    // (asserted above).
    expect(fs.existsSync(path.join(ROOT, 'hf-space/Dockerfile'))).toBe(false);
  });
});

describe('backup P2-5 unique pre-validation', () => {
  const doc = (tables: Record<string, Array<Record<string, unknown>>>) =>
    ({
      format: 'diarb-negm-backup',
      format_version: 1,
      manifest: {
        tables: Object.keys(tables).map((name) => ({
          name,
          columns: [],
          row_count: tables[name].length,
          content_sha256: 'x'.repeat(64),
        })),
        tables_count: Object.keys(tables).length,
        rows_total: Object.values(tables).reduce((n, r) => n + r.length, 0),
      },
      tables,
    }) as unknown as RestoreDoc;

  it('catches duplicate lower(btrim(email)) under its predicate', () => {
    const d = doc({
      users: [
        { id: '1', email: ' A@Example.com ' },
        { id: '2', email: 'a@example.com' },
        { id: '3', email: null },
        { id: '4', email: '' },
        { id: '5', email: '  ' },
      ],
    });
    const r = restoreUniqueConstraintProblems(d, [
      {
        table: 'users',
        index: 'UQ_users_email_lower',
        keyColumns: [null],
        expression: 'lower(btrim((email)::text))',
        predicate: "(email IS NOT NULL) AND (btrim((email)::text) <> ''::text)",
      },
    ]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('UQ_users_email_lower');
    expect(r.unvalidated).toEqual([]);
  });
  it('partial plain-column unique respects predicate + NULL distinctness', () => {
    const d = doc({
      reviews: [
        { userId: 'u1', orderId: 'o1' },
        { userId: 'u1', orderId: 'o1' },
        { userId: 'u1', orderId: null },
        { userId: 'u1', orderId: null },
      ],
      wallet_ledger: [
        { bookingId: 'b1', refundRequestId: 'r1', kind: 'wallet_spend' },
        { bookingId: 'b1', refundRequestId: 'r1', kind: 'spend_reversal' },
      ],
    });
    const r = restoreUniqueConstraintProblems(d, [
      {
        table: 'reviews',
        index: 'IDX_reviews_user_order_unique',
        keyColumns: ['userId', 'orderId'],
        expression: null,
        predicate: '"orderId" IS NOT NULL',
      },
      {
        table: 'wallet_ledger',
        index: 'UQ_wallet_ledger_booking_spend',
        keyColumns: ['bookingId', 'refundRequestId'],
        expression: null,
        predicate:
          '((kind)::text = \'wallet_spend\'::text) AND ("bookingId" IS NOT NULL) AND ("refundRequestId" IS NOT NULL)',
      },
    ]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('IDX_reviews_user_order_unique');
  });
  it('unevaluable indexes are named unvalidated, never assumed clean', () => {
    const d = doc({ users: [{ id: '1' }] });
    const r = restoreUniqueConstraintProblems(d, [
      {
        table: 'users',
        index: 'weird_idx',
        keyColumns: [null],
        expression: 'md5((email)::text)',
        predicate: null,
      },
    ]);
    expect(r.problems).toEqual([]);
    expect(r.unvalidated).toEqual(['users.weird_idx']);
  });
  it('preview and execute both run the check; boot retries email index', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore.match(/restoreUniqueConstraintProblems\(/g)?.length).toBe(
      3, // definition + preview + execute
    );
    expect(src('main.ts')).toContain('ensureUsersEmailLowerUniqueIndex');
  });
});

describe('backup P2-7 capacity split', () => {
  it('prep is transactional extension/columns; indexes file is CONCURRENTLY only', () => {
    const prep = read(path.join(BACKEND, 'migrations/capacity-extra-prep.sql'));
    expect(prep).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    expect(prep).toContain('ENABLE ROW LEVEL SECURITY');
    const idx = read(
      path.join(BACKEND, 'migrations/capacity-extra-indexes.sql'),
    );
    expect(idx).not.toContain('CREATE EXTENSION');
    expect(idx).not.toMatch(/^ALTER TABLE/m);
    const chain = read(path.join(BACKEND, 'migrations/run-all.sh'));
    expect(chain.indexOf('capacity-extra-prep.sql')).toBeLessThan(
      chain.indexOf('capacity-extra-indexes.sql'),
    );
    const verify = read(path.join(BACKEND, 'migrations/verify-chain.sh'));
    expect(verify).toContain('capacity-extra-prep.sql');
  });
});
