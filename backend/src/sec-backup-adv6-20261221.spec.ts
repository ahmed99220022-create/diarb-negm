// Adv6 security + backup fixes (2026-12-21): sec 6 P2 + backup
// 5 P1 / 10 P2 from diarb-negm-adv6-sec-2026-12-21.md and
// diarb-negm-adv6-backup-2026-12-21.md, on be1aa4d3 with the
// adv5 fix (14f38f1c) cherry-picked first (carried backup
// P1-1/2/3 + P2-1..7). Behavioural where cheap, source pins
// where the surface is SQL/frontend/scheduler wiring.
import * as fs from 'fs';
import * as path from 'path';
import { CommerceService } from './commerce/commerce.module';
import { OpsService } from './ops/ops.module';
import {
  beginRestoreWriteGate,
  endRestoreWriteGate,
} from './backup/restore-write-gate';
import {
  RESTORE_CLEAR_TABLES,
  RESTORE_PRESERVE_TABLES,
  restoreCheckConstraintProblems,
  type RestoreDoc,
} from './backup/backup-restore';
import { EXCLUDED_TABLES } from './backup/backup.service';

const BACKEND = path.join(__dirname, '..');
const ROOT = path.join(BACKEND, '..');
const read = (p: string) => fs.readFileSync(p, 'utf8');
const src = (p: string) => read(path.join(__dirname, p));
const HTML = read(path.join(ROOT, 'frontend', 'index.html'));

describe('sec P2-1 CSP connect-src pinned, loopback stripped at publish', () => {
  it('source meta pins API + OCR paths; _headers has no loopback/wildcard', () => {
    const meta = HTML.match(
      /http-equiv="Content-Security-Policy" content="([^"]*)"/,
    )?.[1];
    expect(meta).toContain(
      "connect-src 'self' https://diarb-negm-production.up.railway.app",
    );
    expect(meta).not.toMatch(/connect-src 'self' https:(\s|;)/);
    expect(meta).not.toContain('wss:');
    const headers = read(path.join(ROOT, 'frontend', '_headers'));
    const csp = headers
      .split('\n')
      .find((l) => l.trim().startsWith('Content-Security-Policy:')) as string;
    expect(csp).not.toContain('localhost');
    expect(csp).not.toContain('https: wss:');
    const stamp = read(path.join(ROOT, 'tools', 'stamp-version.sh'));
    expect(stamp).toContain('CSP_LOOPBACK_FINAL');
    expect(stamp).toMatch(/refusing to publish/);
  });
});

describe('sec P2-2 expansion links via safeHref', () => {
  it('no dynamic href bypasses safeHref in the expansion centre', () => {
    expect(HTML).not.toContain('href="\'+esc(svc.currentLink)');
    expect(HTML).not.toContain('href="\'+esc(svc.dashboardLink)');
    expect(HTML).toContain('safeHref(svc.currentLink)');
    expect(HTML).toContain('safeHref(svc.dashboardLink)');
    // Whole-file: every dynamic href goes through safeHref/esc of a
    // literal — the two adv6 spots were the only esc() hrefs.
    expect(HTML.match(/href="'\+esc\(/g) ?? []).toEqual([]);
  });
});

describe('sec P2-3/P2-4 + backup P2-8/P2-9 waitlist + reminder sweep', () => {
  it('join is advisory-locked in a transaction; unique index in migration+entity', () => {
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain('booking-waitlist:${user.id}');
    expect(commerce).toContain(
      'pg_advisory_xact_lock(hashtextextended($1, 0))',
    );
    const mig = read(
      path.join(BACKEND, 'migrations', 'sec-backup-adv6-20261221.sql'),
    );
    expect(mig).toContain('UQ_booking_waitlist_waiting_slot');
    expect(mig).toContain("WHERE status = ''waiting''");
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    expect(src('entities.ts')).toContain('UQ_booking_waitlist_waiting_slot');
  });

  it('reminder sweep is bounded, date-filtered and restore-gated', async () => {
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain('restoreWriteGateActive()');
    expect(commerce).toContain('LessThanOrEqual(today)');
    expect(commerce).not.toContain(
      "repo.find({ where: { status: 'waiting' } })",
    );

    const svc = Object.create(CommerceService.prototype) as CommerceService;
    const bookingFind = jest.fn(() => Promise.resolve([]));
    const waitFind = jest.fn(() => Promise.resolve([]));
    Object.assign(svc, {
      bookings: { find: bookingFind, update: jest.fn() },
      vendors: { findOne: jest.fn(() => Promise.resolve(null)) },
      ds: {
        getRepository: () => ({ find: waitFind, update: jest.fn() }),
        query: jest.fn(() => Promise.resolve([])),
      },
      notify: jest.fn(() => Promise.resolve(undefined)),
      vendorIdForBooking: jest.fn(() => Promise.resolve(null)),
    });
    // Gate active: no reads/writes at all.
    beginRestoreWriteGate();
    try {
      const gated = await svc.remindUpcomingBookings(new Date());
      expect(gated.skippedRestoreGate).toBe(true);
      expect(bookingFind).not.toHaveBeenCalled();
    } finally {
      endRestoreWriteGate();
    }
    // Gate open: bounded finds (take set on both scans).
    const open = await svc.remindUpcomingBookings(new Date());
    expect(open.skippedRestoreGate).toBe(false);
    expect(bookingFind).toHaveBeenCalledWith(
      expect.objectContaining({ take: 500 }),
    );
    expect(waitFind).toHaveBeenCalledWith(
      expect.objectContaining({ take: 500 }),
    );
  });

  it('booking_waitlist is normal app data in backups (decision pinned)', () => {
    expect(EXCLUDED_TABLES).not.toContain('booking_waitlist');
    expect(RESTORE_PRESERVE_TABLES).not.toContain('booking_waitlist');
    expect(RESTORE_CLEAR_TABLES).not.toContain('booking_waitlist');
  });
});

describe('sec P2-5 ad counter fingerprint dedupe', () => {
  it('same IP+UA counts once per window; distinct viewer counts again', async () => {
    const svc = Object.create(OpsService.prototype) as OpsService;
    const row = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      impressions: 0,
      clicks: 0,
      status: 'approved',
      price: 0,
      startsAt: new Date(Date.now() - 86400000),
      endsAt: new Date(Date.now() + 86400000),
    };
    Object.assign(svc, {
      ads: {
        increment: jest.fn((_w: unknown, field: 'impressions' | 'clicks') => {
          row[field] += 1;
          return Promise.resolve({ affected: 1 });
        }),
        findOne: jest.fn(() => Promise.resolve(row)),
      },
      isAdCurrentlyServing: jest.fn(() => Promise.resolve(true)),
    });
    const first = await svc.bumpAd(row.id, 'impressions', '1.2.3.4', 'UA-A');
    expect(first).toMatchObject({ impressions: 1 });
    const repeat = await svc.bumpAd(row.id, 'impressions', '1.2.3.4', 'UA-A');
    expect(repeat).toMatchObject({ impressions: 1, deduped: true });
    const other = await svc.bumpAd(row.id, 'impressions', '1.2.3.4', 'UA-B');
    expect(other).toMatchObject({ impressions: 2 });
    // Click is a separate dedupe surface.
    const click = await svc.bumpAd(row.id, 'clicks', '1.2.3.4', 'UA-A');
    expect(click).toMatchObject({ clicks: 1 });
  });
});

describe('sec P2-6 tesseract core integrity (self-hosted merge)', () => {
  // Semantic-stage3 (2026-12-21): capacity-debt self-hosted
  // tesseract under vendor/tesseract-5.1.1/, superseding the
  // CDN-era runtime w3VerifyTesseractCore() — same-origin core
  // files are pinned by SHA256SUMS (supplychain-check.sh) and
  // the main script by sha384 SRI. The two LSTM core sha384
  // pins from the sec branch must still match the vendored
  // bytes exactly, or the merge swapped the core silently.
  it('vendored core bytes match the sec sha384 pins; SRI + sums hold', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const crypto = require('crypto') as typeof import('crypto');
    const dir = path.join(ROOT, 'frontend', 'vendor', 'tesseract-5.1.1');
    const sha384 = (f: string) =>
      'sha384-' +
      crypto
        .createHash('sha384')
        .update(fs.readFileSync(path.join(dir, f)))
        .digest('base64');
    expect(sha384('tesseract-core-simd-lstm.wasm.js')).toBe(
      'sha384-YM1G+zaWYy9VSRP2C101LCgzh7n3Hqb6OEm9qDoZYgCADsni3nnECskC3WialQB7',
    );
    expect(sha384('tesseract-core-lstm.wasm.js')).toBe(
      'sha384-EKWY5JDwphQoyxhvYU7eaCcyQ0EdV6fZK3L2vzfZcv2ichRdNd6pSnyWPNv6fMuR',
    );
    // Main script SRI in the page matches the vendored file.
    expect(HTML).toContain(sha384('tesseract.min.js'));
    expect(HTML).toContain('s.integrity = W3_TESS_SRI');
    // SHA256SUMS covers every vendored asset and matches bytes.
    const sums = read(path.join(dir, 'SHA256SUMS'));
    for (const line of sums.trim().split('\n')) {
      const [hex, file] = line.split(/\s+/);
      const actual = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(dir, file)))
        .digest('hex');
      expect(actual).toBe(hex);
    }
    // No CDN fetch remains in the OCR loader; worker/core/lang
    // are all same-origin vendored paths.
    const ocr = HTML.slice(HTML.indexOf('function w3LoadTesseract'));
    expect(ocr.slice(0, 4000)).not.toContain('jsdelivr');
    expect(HTML).toContain("workerPath: w3TessBase() + 'worker.min.js'");
    expect(HTML).toContain("langPath: w3TessBase() + 'lang'");
  });
});

describe('backup P1-4/P2-10 classification, CHECKs, varchar parity', () => {
  it('waitlist classified + orphan-scanned; hardening carries the 14 CHECKs', () => {
    const manifest = JSON.parse(
      read(path.join(BACKEND, 'migrations', 'fk-classification.json')),
    ) as { columns: Array<{ table: string; column: string }> };
    const waitlist = manifest.columns.filter(
      (c) => c.table === 'booking_waitlist',
    );
    expect(waitlist.map((c) => c.column).sort()).toEqual([
      'productId',
      'resourceId',
      'userId',
      'vendorId',
    ]);
    const scan = read(
      path.join(BACKEND, 'migrations', 'validation', 'orphan-scan.sql'),
    );
    expect(scan.match(/'booking_waitlist','\w+'/g)).toHaveLength(4);
    // assignedUserId scanned against users, not categories.
    expect(scan).not.toContain(
      `'assignedUserId','users','C-varchar-convert-first', (SELECT count(*) FROM "bookable_resources" x WHERE x."assignedUserId" IS NOT NULL AND x."assignedUserId" <> '' AND NOT EXISTS (SELECT 1 FROM "categories"`,
    );
    const hardening = read(
      path.join(BACKEND, 'migrations', 'ultimate-db-hardening.sql'),
    );
    for (const name of [
      'CK_dbh_products_stock',
      'CK_dbh_products_sortOrder',
      'CK_dbh_products_serviceDuration',
      'CK_dbh_products_depositAmount',
      'CK_dbh_orders_couponValue',
      'CK_dbh_resources_seats',
      'CK_dbh_resources_maxBookingHours',
      'CK_dbh_bookings_guests',
      'CK_dbh_bookings_durationMinutes',
      'CK_dbh_bookings_walletCredit',
      'CK_dbh_coupons_maxUses',
      'CK_dbh_coupons_maxUsesPerUser',
      'CK_dbh_coupons_minSubtotal',
      'CK_dbh_waitlist_duration',
    ]) {
      expect(hardening).toContain(name);
    }
  });

  it('entity varchar lengths match migrations (80 / 255)', () => {
    const entities = src('entities.ts');
    expect(entities).toMatch(
      /length: 80, nullable: true \}\)\s*\n\s*menuSection/,
    );
    expect(entities).toMatch(
      /length: 80, nullable: true \}\)\s*\n\s*batchCode/,
    );
    const mig = read(
      path.join(BACKEND, 'migrations', 'sec-backup-adv6-20261221.sql'),
    );
    expect(mig).toContain('TYPE varchar(255)');
  });
});

describe('backup P1-5 python-full date NameError', () => {
  it('_r35_qdate is defined before every use; horizons respected', () => {
    const py = read(path.join(BACKEND, 'test-e2e.py'));
    const defAt = py.indexOf('_r35_qdate =');
    for (const m of py.matchAll(/_r35_qdate/g)) {
      expect((m as RegExpMatchArray).index).toBeGreaterThanOrEqual(defAt);
    }
    expect(py).toContain('days=min(_OFF + 12, 80)');
    expect(py).toContain('_r35_req_date');
  });
});

describe('backup P2-5 CHECK pre-validation', () => {
  const doc = (tables: Record<string, Array<Record<string, unknown>>>) =>
    ({
      format: 'x',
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

  it('catches negative deposit / out-of-range stars / paid>amount', () => {
    const d = doc({
      products: [
        { depositAmount: -5 },
        { depositAmount: 10 },
        { depositAmount: null },
      ],
      reviews: [{ stars: 9 }, { stars: 5 }],
      commission_statements: [{ paidAmount: 120, amount: 100 }],
    });
    const r = restoreCheckConstraintProblems(d, [
      {
        table: 'products',
        constraint: 'CK_dbh_products_depositAmount',
        definition: 'CHECK (("depositAmount" >= (0)::numeric)) NOT VALID',
      },
      {
        table: 'reviews',
        constraint: 'CK_dbh_reviews_stars',
        definition: 'CHECK ((stars >= 1) AND (stars <= 5))',
      },
      {
        table: 'commission_statements',
        constraint: 'CK_dbh_commission_statements_paid_le_amount',
        definition: 'CHECK (("paidAmount" <= amount))',
      },
    ]);
    expect(r.problems).toHaveLength(3);
    expect(r.unvalidated).toEqual([]);
  });

  it('BETWEEN + unevaluable named unvalidated; preview+execute wired', () => {
    const d = doc({
      vendors: [{ commissionPercent: 140 }],
      users: [{ id: '1' }],
    });
    const r = restoreCheckConstraintProblems(d, [
      {
        table: 'vendors',
        constraint: 'CK_dbh_vendors_commissionPercent',
        definition:
          'CHECK ((("commissionPercent" >= (0)::numeric) AND ("commissionPercent" <= (100)::numeric)))',
      },
      {
        table: 'users',
        constraint: 'weird_check',
        definition: 'CHECK ((length((email)::text) > 3))',
      },
    ]);
    expect(r.problems).toHaveLength(1);
    expect(r.unvalidated).toEqual(['users.weird_check']);
    const restore = src('backup/backup-restore.ts');
    expect(restore.match(/restoreCheckConstraintProblems\(/g)?.length).toBe(
      3, // definition + preview + execute
    );
  });
});
