// Semantic stage3 merge-check fixes (2026-12-21, snapshot
// a10f9a43, 0P0/3P1/3P2): P1-1 waitlist unique definition,
// P1-2 job_application_attempts restore classification, P1-3
// chain pins/README (pinned in audit-arch2.spec.ts), P2-1
// README numbering, P2-2 CSP comment, P2-3 out-of-plan units
// counted. Behavioural for the waitlist join + restore
// compatibility; source pins for SQL wiring. No DB connection:
// the PG index behaviour itself is NOT RUN here.
import * as fs from 'fs';
import * as path from 'path';
import { CommerceService } from './commerce/commerce.module';
import { EXCLUDED_TABLES } from './backup/backup.service';
import {
  RESTORE_CLEAR_TABLES,
  RESTORE_OPTIONAL_TABLES,
  RESTORE_PRESERVE_TABLES,
  restoreCompatibilityProblems,
  type RestoreDoc,
} from './backup/backup-restore';

const BACKEND = path.join(__dirname, '..');
const read = (p: string) => fs.readFileSync(p, 'utf8');
const src = (p: string) => read(path.join(__dirname, p));
const mig = (p: string) => read(path.join(BACKEND, 'migrations', p));

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const RES_A = '33333333-3333-4333-8333-333333333333';
const RES_B = '44444444-4444-4444-8444-444444444444';

function futureDate(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

type WaitRow = Record<string, unknown>;

function makeSvc(existing: WaitRow[], opts?: { txThrows?: unknown }) {
  const saved: WaitRow[] = [];
  const repo = {
    find: jest.fn(() => Promise.resolve(existing)),
    create: jest.fn((row: WaitRow) => row),
    save: jest.fn((row: WaitRow) => {
      saved.push(row);
      return Promise.resolve({ id: 'new-row', ...row });
    }),
    findOne: jest.fn(() => Promise.resolve(null)),
  };
  const svc = Object.create(CommerceService.prototype) as CommerceService;
  Object.assign(svc, {
    config: { findOne: jest.fn(() => Promise.resolve(null)) },
    vendors: {
      findOne: jest.fn(() =>
        Promise.resolve({
          id: VENDOR_ID,
          status: 'approved',
          ownerId: 'someone-else',
          categoryId: 'cat-1',
        }),
      ),
    },
    categories: {
      findOne: jest.fn(() =>
        Promise.resolve({ id: 'cat-1', slug: 'doctors', isActive: true }),
      ),
    },
    resources: {
      findOne: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve({
          id: where.id,
          vendorId: VENDOR_ID,
          isActive: true,
          // Waitlist now enforces resource-type/section binding:
          // a doctor resource under the clinics category.
          type: 'doctor',
          nameAr: 'دكتور',
        }),
      ),
    },
    products: { findOne: jest.fn(() => Promise.resolve(null)) },
    ds: {
      transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        if (opts?.txThrows) throw opts.txThrows as Error;
        return cb({
          query: jest.fn(() => Promise.resolve([])),
          // ADV8: join locks the target resource row in-tx.
          findOne: jest.fn(
            (_e: unknown, q: { where: { id: string } }) =>
              Promise.resolve({
                id: q.where.id,
                vendorId: VENDOR_ID,
                isActive: true,
                type: 'doctor',
              }),
          ),
          getRepository: () => repo,
        });
      }),
      getRepository: () => repo,
    },
  });
  return { svc, repo, saved };
}

const user = { id: USER_ID, role: 'customer' } as never;
const dtoFor = (resourceId: string) =>
  ({
    vendorId: VENDOR_ID,
    resourceId,
    date: futureDate(7),
    startTime: '10:00',
    durationMinutes: 60,
  }) as never;

describe('semantic P1-1 waitlist duplicate definition is one definition', () => {
  it('different resource, same vendor/date/time: a NEW row is saved', async () => {
    const date = futureDate(7);
    const existing = [
      {
        id: 'row-a',
        userId: USER_ID,
        vendorId: VENDOR_ID,
        resourceId: RES_A,
        productId: null,
        date,
        startTime: '10:00',
        durationMinutes: 60,
        status: 'waiting',
      },
    ];
    const { svc, saved } = makeSvc(existing);
    const out = (await svc.joinBookingWaitlist(user, dtoFor(RES_B))) as WaitRow;
    expect(saved).toHaveLength(1);
    expect(saved[0].resourceId).toBe(RES_B);
    expect(out.id).toBe('new-row');
  });

  it('same resource+product+duration: the existing row returns, no save', async () => {
    const date = futureDate(7);
    const existing = [
      {
        id: 'row-a',
        userId: USER_ID,
        vendorId: VENDOR_ID,
        resourceId: RES_A,
        productId: null,
        date,
        startTime: '10:00',
        durationMinutes: 60,
        status: 'waiting',
      },
    ];
    const { svc, saved } = makeSvc(existing);
    const out = (await svc.joinBookingWaitlist(user, dtoFor(RES_A))) as WaitRow;
    expect(saved).toHaveLength(0);
    expect(out.id).toBe('row-a');
  });

  it('23505 winner lookup carries resource+product+duration', async () => {
    const { svc, repo } = makeSvc([], {
      txThrows: Object.assign(new Error('unique'), { code: '23505' }),
    });
    repo.findOne.mockResolvedValue({ id: 'winner' } as never);
    const out = (await svc.joinBookingWaitlist(user, dtoFor(RES_B))) as WaitRow;
    expect(out.id).toBe('winner');
    const where = (
      repo.findOne.mock.calls[0][0] as { where: Record<string, unknown> }
    ).where;
    expect(where.resourceId).toBe(RES_B);
    expect(where.durationMinutes).toBe(60);
    expect(where.productId).toBeDefined(); // IsNull() for absent product
    expect(where.status).toBe('waiting');
  });

  it('23505 with no exact winner rethrows instead of returning a twin', async () => {
    const boom = Object.assign(new Error('unique'), { code: '23505' });
    const { svc } = makeSvc([], { txThrows: boom });
    await expect(svc.joinBookingWaitlist(user, dtoFor(RES_B))).rejects.toBe(
      boom,
    );
  });

  it('migration + entity unique include resource/product/duration, NND', () => {
    const sql = mig('sec-backup-adv6-20261221.sql');
    expect(sql).toContain('NULLS NOT DISTINCT');
    expect(sql).toContain('"resourceId", "productId", "durationMinutes")');
    // Dedupe uses the wide definition (never cancels another
    // doctor's row) and a narrow pre-existing index is replaced.
    expect(sql).toContain(
      'earlier."resourceId" IS NOT DISTINCT FROM w."resourceId"',
    );
    expect(sql).toContain(
      'earlier."productId" IS NOT DISTINCT FROM w."productId"',
    );
    expect(sql).toContain(
      'DROP INDEX public."UQ_booking_waitlist_waiting_slot"',
    );
    const entities = src('entities.ts');
    const idx = entities.slice(
      entities.indexOf('UQ_booking_waitlist_waiting_slot'),
      entities.indexOf('export class BookingWaitlist'),
    );
    for (const col of [
      'userId',
      'vendorId',
      'date',
      'startTime',
      'resourceId',
      'productId',
      'durationMinutes',
    ]) {
      expect(idx).toContain(`'${col}'`);
    }
  });
});

describe('semantic P1-2 job_application_attempts restore classification', () => {
  it('optional (old backups restorable), not preserved/excluded/cleared', () => {
    expect(RESTORE_OPTIONAL_TABLES).toContain('job_application_attempts');
    expect(RESTORE_PRESERVE_TABLES).not.toContain('job_application_attempts');
    expect(EXCLUDED_TABLES).not.toContain('job_application_attempts');
    expect(RESTORE_CLEAR_TABLES).not.toContain('job_application_attempts');
  });

  it('a backup predating the table is compatible; other gaps still reject', () => {
    const cols = [{ name: 'id', type: 'uuid' }];
    const doc = {
      manifest: { tables: [{ name: 'users', columns: cols }] },
      tables: { users: [] },
    } as unknown as RestoreDoc;
    const current = new Map([
      ['users', cols],
      ['booking_waitlist', cols],
      ['job_application_attempts', cols],
    ]);
    expect(restoreCompatibilityProblems(doc, current)).toEqual([]);
    const withOrders = new Map([...current, ['orders', cols]]);
    expect(restoreCompatibilityProblems(doc, withOrders).join(' ')).toMatch(
      /orders/,
    );
  });

  it('preview warns (ar+en) that current attempt rows are preserved', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain(
      'current job_application_attempts rows are preserved',
    );
    expect(restore).toContain('job_application_attempts) فمش موجود فيها');
  });
});

describe('semantic P1-3/P2-1/P2-2/P2-3 chain + docs', () => {
  it('README: no duplicate numbering, bookings-catalog documented', () => {
    const readme = mig('README.md');
    const labels = [
      ...readme.matchAll(/^\| ([0-9]+[A-Z]*[0-9]*|C[0-9]+) \|/gm),
    ].map((m) => m[1]);
    expect(new Set(labels).size).toBe(labels.length);
    expect(readme).toContain('bookings-catalog-adv6-20261221.sql');
    expect(readme).toContain('| 58AE | `classifieds-admin-adv5-20261221.sql`');
    expect(readme).toContain('| 58AF | `bookings-catalog-adv6-20261221.sql`');
    expect(readme).toContain('| 58Y | `news-events-extra.sql`');
  });

  it('CSP spec comment no longer claims a jsDelivr OCR fetch', () => {
    const csp = src('csp-xss-dynamic.spec.ts');
    expect(csp).not.toContain('pinned jsDelivr OCR packages');
    expect(csp).toContain('OCR is self-hosted');
  });
});
