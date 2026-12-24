// Blocker-documents — verification_documents.fileUrl remediation.
// Service-level proof that submitDocument stores ONLY an app-issued
// private 'document' upload ref (submitter's or vendor owner's),
// rejects arbitrary external URLs with 400 and stores nothing, and
// keeps the previous docType-only behaviour when fileUrl is omitted.
// Plus: entity column is text (DTO 2048 no longer exceeds
// varchar(255)) and a public product image may not point at a
// document object.
import { getMetadataArgsStorage } from 'typeorm';
import { OpsService } from './ops/ops.module';
import { VerificationDocument } from './entities';
import { isSafeProductImageUrl } from './product-contract';
import type { AuthedUser } from './common';

const SUPABASE_URL = 'https://example-ref.supabase.co';
const OWNER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const FILE = '33333333-3333-4333-8333-333333333333';
const docRef = (uid: string) =>
  `${SUPABASE_URL}/storage/v1/object/photos-private/document/${uid}/${FILE}.jpg`;

interface SavedDoc {
  id?: string;
  vendorId?: string;
  docType?: string;
  fileUrl?: string;
  status?: string;
}

interface MockOpsService {
  vendorOrAdmin: () => Promise<{
    id: string;
    ownerId: string;
    activityFrozen: boolean;
  }>;
  team: { findOne: () => Promise<null> };
  docs: {
    create: (x: SavedDoc) => SavedDoc;
    save: (x: SavedDoc) => Promise<SavedDoc>;
    find: () => Promise<SavedDoc[]>;
  };
  verificationFor: () => Promise<{ status: string }>;
  verifs: {
    save: (x: { status: string }) => Promise<{ status: string }>;
    findOne: () => Promise<{ status: string; documentsComplete: boolean }>;
    update: () => Promise<{ affected: number }>;
  };
  users: { find: () => Promise<unknown[]> };
  submitDocument: OpsService['submitDocument'];
}

function makeSvc(): { svc: MockOpsService; saved: SavedDoc[] } {
  const saved: SavedDoc[] = [];
  const svc = Object.create(OpsService.prototype) as unknown as MockOpsService;
  svc.vendorOrAdmin = () =>
    Promise.resolve({
      id: 'vendor-1',
      ownerId: OWNER,
      activityFrozen: false,
    });
  svc.team = { findOne: () => Promise.resolve(null) };
  svc.docs = {
    find: () => Promise.resolve([...saved]),
    create: (x: SavedDoc) => x,
    save: (x: SavedDoc) => {
      saved.push(x);
      return Promise.resolve({ id: 'doc-1', ...x });
    },
  };
  svc.verificationFor = () => Promise.resolve({ status: 'docs_pending' });
  svc.verifs = {
    save: (x: { status: string }) => Promise.resolve(x),
    findOne: () =>
      Promise.resolve({ status: 'docs_pending', documentsComplete: false }),
    update: () => Promise.resolve({ affected: 1 }),
  };
  // Sections audit: submitDocument now notifies admins (notifyAdmins
  // reads this.users) — empty admin list keeps the gate isolated.
  svc.users = { find: () => Promise.resolve([]) };
  return { svc, saved };
}

describe('Blocker-documents — submitDocument fileUrl gate', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.SUPABASE_URL = SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  const owner: AuthedUser = {
    id: OWNER,
    sub: OWNER,
    phone: null,
    role: 'customer',
  };
  const admin: AuthedUser = {
    id: ADMIN,
    sub: ADMIN,
    phone: null,
    role: 'admin',
  };

  it("accepts the owner's own private document ref", async () => {
    const { svc, saved } = makeSvc();
    const d = await svc.submitDocument('vendor-1', owner, {
      docType: 'national_id',
      fileUrl: docRef(OWNER),
    });
    expect(d.fileUrl).toBe(docRef(OWNER));
    expect(saved).toHaveLength(1);
  });

  it("accepts an admin submitting the vendor owner's ref (or his own upload)", async () => {
    const { svc } = makeSvc();
    await expect(
      svc.submitDocument('vendor-1', admin, {
        docType: 'trade_license',
        fileUrl: docRef(OWNER),
      }),
    ).resolves.toMatchObject({ fileUrl: docRef(OWNER) });
    await expect(
      svc.submitDocument('vendor-1', admin, {
        // Different type: second pending trade_license now 409s.
        docType: 'tax_card',
        fileUrl: docRef(ADMIN),
      }),
    ).resolves.toMatchObject({ fileUrl: docRef(ADMIN) });
  });

  it('rejects arbitrary external URLs with 400 and stores nothing', async () => {
    const { svc, saved } = makeSvc();
    for (const bad of [
      'https://example.com/doc.pdf',
      'https://evil.example.com/storage/v1/object/photos-private/document/' +
        OWNER +
        '/' +
        FILE +
        '.jpg',
      `${SUPABASE_URL}/storage/v1/object/public/photos/document/${OWNER}/${FILE}.jpg`,
      docRef('99999999-9999-4999-8999-999999999999'), // someone else's document
      'javascript:alert(1)',
    ]) {
      await expect(
        svc.submitDocument('vendor-1', owner, {
          docType: 'national_id',
          fileUrl: bad,
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(saved).toHaveLength(0);
  });

  it('omitted/empty fileUrl keeps the previous docType-only behaviour', async () => {
    const { svc, saved } = makeSvc();
    await expect(
      svc.submitDocument('vendor-1', owner, { docType: 'shop_photo' }),
    ).resolves.toMatchObject({ docType: 'shop_photo', status: 'pending' });
    await expect(
      svc.submitDocument('vendor-1', owner, {
        // Different type: a second pending shop_photo now 409s
        // (duplicate-pending gate), which is not this test's subject.
        docType: 'other',
        fileUrl: '  ',
      }),
    ).resolves.toMatchObject({ docType: 'other' });
    expect(saved.every((x) => x.fileUrl === undefined)).toBe(true);
  });

  it('entity column is text, aligned with the 2048 DTO cap', () => {
    const col = getMetadataArgsStorage().columns.find(
      (c) => c.target === VerificationDocument && c.propertyName === 'fileUrl',
    );
    expect(col?.options.type).toBe('text');
    expect(col?.options.nullable).toBe(true);
  });

  it('a public product image may not point at a document object', () => {
    expect(isSafeProductImageUrl(docRef(OWNER))).toBe(false);
    expect(
      isSafeProductImageUrl(
        `${SUPABASE_URL}/storage/v1/object/public/photos/product/${OWNER}/${FILE}.jpg`,
      ),
    ).toBe(true);
  });
});
