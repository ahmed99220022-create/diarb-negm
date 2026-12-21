// Security review 2026-12-21 (high): GET /badges/vendors/:vendorId
// required only badges.view — a base permission of every customer —
// and returned verification + documents + violations in full, so any
// signed-in stranger could collect every vendor's national_id /
// trade_license / tax_card fileUrls (signed by the uploads
// interceptor) from public vendorIds. The read also CREATED a
// verification row for an arbitrary id.
//
// Fix under test: a stranger sees the public badge STATUS only;
// documents/violations/full criteria go to the activity owner, the
// platform admin, or a badges.manage holder; the read never creates
// a row (unknown/non-UUID vendor = 404, no row yet = synthetic
// 'unverified').
import { NotFoundException } from '@nestjs/common';
import { OpsService } from './ops/ops.module';
import type { AuthedUser } from './common';

const VENDOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = '11111111-1111-4111-8111-111111111111';
const STRANGER = '99999999-9999-4999-8999-999999999999';
const MANAGER = '55555555-5555-4555-8555-555555555555';

const user = (id: string, role = 'customer'): AuthedUser =>
  ({ id, role }) as unknown as AuthedUser;

interface MockSvc {
  vendors: { findOne: jest.Mock };
  verifs: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock };
  docs: { find: jest.Mock };
  violations: { find: jest.Mock };
  hasPerm: jest.Mock;
  getBadge: OpsService['getBadge'];
}

function makeSvc(opts: { verification?: unknown; manage?: boolean } = {}) {
  const svc = Object.create(OpsService.prototype) as unknown as MockSvc;
  svc.vendors = {
    findOne: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === VENDOR ? { id: VENDOR, ownerId: OWNER } : null,
      ),
    ),
  };
  svc.verifs = {
    findOne: jest.fn(() =>
      Promise.resolve(
        'verification' in opts
          ? opts.verification
          : {
              vendorId: VENDOR,
              status: 'trusted',
              documentsComplete: true,
              phoneVerified: true,
              completedOrders: 42,
              avgRating: 4.9,
              openComplaints: 1,
              violationsCount: 2,
              grantedBy: OWNER,
              revokeReason: 'secret-reason',
            },
      ),
    ),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
  };
  svc.docs = {
    find: jest.fn(() =>
      Promise.resolve([
        {
          id: 'doc-1',
          vendorId: VENDOR,
          docType: 'national_id',
          fileUrl: 'https://example/photos-private/document/secret.jpg',
          status: 'approved',
          reviewNote: 'private-note',
        },
      ]),
    ),
  };
  svc.violations = {
    find: jest.fn(() =>
      Promise.resolve([
        { id: 'v-1', vendorId: VENDOR, reason: 'private-violation' },
      ]),
    ),
  };
  svc.hasPerm = jest.fn((_u: AuthedUser, perm: string) =>
    Promise.resolve(perm === 'badges.manage' && !!opts.manage),
  );
  return svc;
}

describe('badges documents leak (stranger customer)', () => {
  it('stranger sees badge status only — no documents, violations or criteria', async () => {
    const svc = makeSvc();
    const r = await svc.getBadge(VENDOR, user(STRANGER));
    expect(r.verification).toEqual({ vendorId: VENDOR, status: 'trusted' });
    expect(r.documents).toEqual([]);
    expect(r.violations).toEqual([]);
    const wire = JSON.stringify(r);
    expect(wire).not.toContain('national_id');
    expect(wire).not.toContain('fileUrl');
    expect(wire).not.toContain('secret.jpg');
    expect(wire).not.toContain('private-violation');
    expect(wire).not.toContain('secret-reason');
    expect(wire).not.toContain('completedOrders');
    // The private tables are not even read for a stranger.
    expect(svc.docs.find).not.toHaveBeenCalled();
    expect(svc.violations.find).not.toHaveBeenCalled();
  });

  it('activity owner still sees documents and violations in full', async () => {
    const svc = makeSvc();
    const r = await svc.getBadge(VENDOR, user(OWNER, 'vendor'));
    expect(r.documents).toHaveLength(1);
    expect(r.violations).toHaveLength(1);
    expect(
      (r.verification as { documentsComplete?: boolean }).documentsComplete,
    ).toBe(true);
  });

  it('badges.manage holder sees the full record; platform admin too', async () => {
    const mgr = makeSvc({ manage: true });
    const r1 = await mgr.getBadge(VENDOR, user(MANAGER, 'employee'));
    expect(r1.documents).toHaveLength(1);

    const adm = makeSvc();
    const r2 = await adm.getBadge(VENDOR, user(MANAGER, 'admin'));
    expect(r2.documents).toHaveLength(1);
    expect(r2.violations).toHaveLength(1);
  });

  it('read never creates a verification row; no row yet reads unverified', async () => {
    const svc = makeSvc({ verification: null });
    const r = await svc.getBadge(VENDOR, user(OWNER, 'vendor'));
    expect((r.verification as { status?: string }).status).toBe('unverified');
    expect(svc.verifs.create).not.toHaveBeenCalled();
    expect(svc.verifs.save).not.toHaveBeenCalled();
  });

  it('unknown or non-UUID vendor is 404 and creates nothing', async () => {
    const svc = makeSvc();
    await expect(
      svc.getBadge('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', user(STRANGER)),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      svc.getBadge('not-a-uuid', user(STRANGER)),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(svc.verifs.create).not.toHaveBeenCalled();
    expect(svc.verifs.save).not.toHaveBeenCalled();
    expect(svc.docs.find).not.toHaveBeenCalled();
  });
});
