// P3 (2026-12-22, mutations-new3 report): a non-string `field`
// on POST translation/retry was treated as an absent field and
// ran a full retry (201) instead of being rejected. Absent field
// stays an intentional full retry; any present value that is not
// one of the four known field names is a 400 with no DB/audit
// effect. The same boundary is pinned for translation/edit.
import { CatalogService } from './catalog/catalog.module';

const VENDOR = '22222222-2222-4222-8222-222222222222';
const PID = '33333333-3333-4333-8333-333333333333';

interface AuditRow {
  action: string;
  details: { requestedField?: unknown };
}
interface ProductRow {
  id: string;
  vendorId: string;
  nameAr: string;
  nameEn: string | null;
  description: string;
  descriptionAr: string;
  descriptionEn: string | null;
  price: number;
  stock: number;
}
interface TranslationSvc {
  retryProductTranslation(
    vendorId: string,
    productId: string,
    userId: string,
    isAdmin: boolean,
    field?: unknown,
  ): Promise<unknown>;
  editProductTranslation(
    vendorId: string,
    productId: string,
    userId: string,
    isAdmin: boolean,
    body?: { field?: unknown; text?: unknown },
  ): Promise<unknown>;
}

function setup() {
  const audits: AuditRow[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const product: ProductRow = {
    id: PID,
    vendorId: VENDOR,
    nameAr: 'طماطم',
    nameEn: null,
    description: 'طماطم طازجة',
    descriptionAr: 'طماطم طازجة',
    descriptionEn: null,
    price: 10,
    stock: 5,
  };
  const raw: Record<string, unknown> = Object.create(
    CatalogService.prototype,
  ) as Record<string, unknown>;
  raw.translationProduct = () => Promise.resolve(product);
  raw.ds = {
    getRepository: () => ({ findOne: () => Promise.resolve(null) }),
  };
  raw.products = {
    update: (_where: unknown, patch: Record<string, unknown>) => {
      updates.push(patch);
      Object.assign(product, patch);
      return Promise.resolve({ affected: 1 });
    },
    findOne: () => Promise.resolve(product),
    save: () => {
      throw new Error('full-entity save must not be used');
    },
  };
  raw.users = { findOne: () => Promise.resolve({ fullName: 'Vendor' }) };
  raw.audit = {
    create: (x: Record<string, unknown>) => x,
    save: (x: Record<string, unknown>) => {
      audits.push(x as unknown as AuditRow);
      return Promise.resolve(x);
    },
  };
  const svc = raw as unknown as TranslationSvc;
  return { svc, audits, updates, product };
}

async function expectBadRequest(p: Promise<unknown>) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeDefined();
  const status =
    err instanceof Object && 'getStatus' in err
      ? (err as { getStatus: () => number }).getStatus()
      : undefined;
  expect(status).toBe(400);
}

describe('P3: translation/retry field validation', () => {
  it.each([
    ['number', 123],
    ['zero', 0],
    ['boolean', true],
    ['null', null],
    ['object', { name: 'nameEn' }],
    ['array', ['nameEn']],
    ['empty string', ''],
    ['whitespace-padded name', ' nameEn '],
    ['unknown string', 'priceEn'],
  ])(
    'present but invalid field (%s) is 400 with no DB/audit effect',
    async (_label, field) => {
      const { svc, audits, updates, product } = setup();
      await expectBadRequest(
        svc.retryProductTranslation(VENDOR, PID, 'u1', false, field),
      );
      expect(updates).toHaveLength(0);
      expect(audits).toHaveLength(0);
      expect(product.nameEn).toBeNull();
      expect(product.descriptionEn).toBeNull();
    },
  );

  it('absent field stays an intentional full retry', async () => {
    const { svc, audits, product } = setup();
    await svc.retryProductTranslation(VENDOR, PID, 'u1', false, undefined);
    expect(product.nameEn).toBe('Tomato');
    expect(product.descriptionEn).toBeTruthy();
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('product.translation_retried');
    expect(audits[0].details.requestedField).toBeNull();
  });

  it('field=nameEn refills only nameEn', async () => {
    const { svc, audits, updates, product } = setup();
    product.descriptionEn = 'Keep me';
    await svc.retryProductTranslation(VENDOR, PID, 'u1', false, 'nameEn');
    expect(product.nameEn).toBe('Tomato');
    expect(product.descriptionEn).toBe('Keep me');
    expect(updates).toEqual([{ nameEn: 'Tomato' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].details.requestedField).toBe('nameEn');
  });
});

describe('P3 boundary check: translation/edit stays strict', () => {
  it.each([
    ['numeric field', { field: 123, text: 'Tomato' }],
    ['null field', { field: null, text: 'Tomato' }],
    ['empty field', { field: '', text: 'Tomato' }],
    ['unknown field', { field: 'priceEn', text: 'Tomato' }],
    ['missing field', { text: 'Tomato' }],
    ['numeric text', { field: 'nameEn', text: 123 }],
    ['null text', { field: 'nameEn', text: null }],
    ['missing text', { field: 'nameEn' }],
    ['blank text', { field: 'nameEn', text: '   ' }],
    ['missing body', undefined],
  ])('%s is 400 with no DB/audit effect', async (_label, body) => {
    const { svc, audits, updates, product } = setup();
    await expectBadRequest(
      svc.editProductTranslation(VENDOR, PID, 'u1', false, body),
    );
    expect(updates).toHaveLength(0);
    expect(audits).toHaveLength(0);
    expect(product.nameEn).toBeNull();
  });
});
