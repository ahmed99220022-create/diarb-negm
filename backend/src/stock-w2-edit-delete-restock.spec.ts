// W2 (stock verify2) — order edit / admin user-delete move stock
// through the same noteStockChange + lastStockoutAt path as create /
// cancel / delete-order / catalog edit. Synthetic in-memory fakes only;
// the REAL CommerceService.editOrder, AdminService.deleteUser and
// StockWatchService.noteStockChange run against them (no DB, no HTTP).
import { CommerceService } from './commerce/commerce.module';
import { AdminService } from './admin/admin.module';
import { StockWatchService } from './stock-watch/stock-watch.module';
import { Order, OrderItem, Product, User, Vendor } from './entities';

const U = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CUSTOMER = U(1);
const WATCHER_USER = U(2);
const VENDOR_ID = U(3);
const VENDOR_OWNER = U(4);
const PRODUCT_ID = U(5);
const ORDER_ID = U(6);
const CATEGORY_ID = U(7);
const OWNER_ID = U(8);
const DELETED_USER = U(9);
const T0 = new Date(Date.now() - 60 * 60_000); // stockout event 1h ago

type Row = Record<string, unknown>;

/** Real StockWatchService over shared in-memory rows. */
function makeStockWatch(product: Row, watcher: Row, sent: Row[]) {
  const vendor = {
    id: VENDOR_ID,
    ownerId: VENDOR_OWNER,
    status: 'approved',
    categoryId: CATEGORY_ID,
    nameAr: 'نشاط تجريبي',
  };
  const category = { id: CATEGORY_ID, slug: 'grocery', isActive: true };
  const watchers = {
    find: () => Promise.resolve([watcher]),
    update: (_where: Row, patch: Row) => {
      Object.assign(watcher, patch);
      return Promise.resolve({ affected: 1 });
    },
    save: (w: Row) => Promise.resolve(w),
  };
  const products = {
    findOne: () => Promise.resolve(product),
    update: (_where: Row, patch: Row) => {
      Object.assign(product, patch);
      return Promise.resolve({ affected: 1 });
    },
    save: (p: Row) => Promise.resolve(p),
  };
  const notifications = {
    create: (x: Row) => x,
    save: (x: Row) => {
      sent.push(x);
      return Promise.resolve(x);
    },
    // no createQueryBuilder: cooldown read is optional in the service
  };
  const vendors = { findOne: () => Promise.resolve(vendor) };
  const cats = { findOne: () => Promise.resolve(category) };
  const push = { sendToUser: () => Promise.resolve(undefined) };
  return new StockWatchService(
    watchers as never,
    products as never,
    notifications as never,
    vendors as never,
    push as never,
    cats as never,
  );
}

function makeProduct(stock: number): Row {
  return {
    id: PRODUCT_ID,
    vendorId: VENDOR_ID,
    nameAr: 'منتج تجريبي',
    nameEn: 'Synthetic product',
    price: 10,
    stock,
    isAvailable: true,
    quantityType: 'limited',
    unit: 'piece',
    sizes: null,
    sizePrices: null,
    extras: null,
    expiryDate: null,
    lastStockoutAt: T0,
  };
}

function makeWatcher(lastNotified: Date | null): Row {
  return {
    id: U(20),
    userId: WATCHER_USER,
    productId: PRODUCT_ID,
    lastNotifiedStockoutAt: lastNotified,
    createdAt: T0,
  };
}

/** CommerceService with only the fields editOrderLocked touches. */
function makeCommerce(product: Row, oldQty: number, sent: Row[], watcher: Row) {
  const order: Row = {
    id: ORDER_ID,
    userId: CUSTOMER,
    vendorId: VENDOR_ID,
    orderNumber: 'SYN-W2-1',
    status: 'new',
    paymentStatus: 'pending_cod',
    receiptStatus: null,
    walletCreditApplied: 0,
    subtotal: oldQty * 10,
    discount: 0,
    total: oldQty * 10,
    deliveryType: 'pickup',
    deliveryFee: 0,
    cashOnDeliveryFee: 0,
    deliveryGroupId: null,
    couponCode: null,
    paymentModeSnapshot: null,
    place: null,
  };
  const oldItem: Row = {
    id: U(21),
    orderId: ORDER_ID,
    productId: PRODUCT_ID,
    nameSnapshot: 'منتج تجريبي',
    quantity: oldQty,
    size: null,
    extras: null,
    quantityType: 'limited',
  };
  const vendor = {
    id: VENDOR_ID,
    ownerId: VENDOR_OWNER,
    status: 'approved',
    categoryId: CATEGORY_ID,
    nameAr: 'نشاط تجريبي',
    workingHours: null,
    workingDays: null,
    frozenAt: null,
  };
  const category = { id: CATEGORY_ID, slug: 'grocery', isActive: true };
  const tx = {
    findOneOrFail: async (entity: unknown) => {
      await Promise.resolve();
      if (entity === Order) return order;
      throw new Error('unexpected findOneOrFail');
    },
    findOne: (entity: unknown) => {
      if (entity === Product) return Promise.resolve(product);
      return Promise.resolve(null);
    },
    find: (entity: unknown) => {
      if (entity === OrderItem) return Promise.resolve([oldItem]);
      return Promise.resolve([]);
    },
    remove: () => Promise.resolve(undefined),
    create: (_entity: unknown, x: Row) => x,
    save: (x: unknown) => Promise.resolve(x),
  };
  const svc = Object.create(CommerceService.prototype) as Record<
    string,
    unknown
  >;
  svc.orders = { findOne: () => Promise.resolve(order) };
  svc.orderItems = { find: () => Promise.resolve([oldItem]) };
  svc.vendors = { findOne: () => Promise.resolve(vendor) };
  svc.categories = { findOne: () => Promise.resolve(category) };
  svc.people = { assertVendorActivated: () => Promise.resolve(undefined) };
  svc.ds = {
    transaction: async (fn: (t: typeof tx) => unknown) => await fn(tx),
  };
  svc.audit = { create: (x: Row) => x, save: (x: Row) => Promise.resolve(x) };
  svc.stockWatch = makeStockWatch(product, watcher, sent);
  svc.voidPendingPartialOffer = () => Promise.resolve(undefined);
  svc.auditActorName = () => Promise.resolve('عميل تجريبي');
  svc.customerNameOf = () => Promise.resolve('عميل تجريبي');
  svc.notify = () => Promise.resolve(undefined);
  svc.notifyAdmins = () => Promise.resolve(undefined);
  svc.notifyVendorTeamWithPerm = () => Promise.resolve(undefined);
  svc.getOrder = () => Promise.resolve({ id: ORDER_ID, total: order.total });
  return svc as unknown as CommerceService;
}

describe('W2 — editOrder stock transitions notify/stamp watchers', () => {
  it('restock by edit (qty 3→1, stock 0→2) notifies the watcher once', async () => {
    const product = makeProduct(0);
    const watcher = makeWatcher(null);
    const sent: Row[] = [];
    const svc = makeCommerce(product, 3, sent, watcher);
    await svc.editOrder(ORDER_ID, { id: CUSTOMER } as never, {
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
    });
    expect(product.stock).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe(WATCHER_USER);
    expect(sent[0].type).toBe('back_in_stock');
  });

  it('sell-out by edit (qty 1→3, stock 2→0) stamps a fresh event; next restock notifies again', async () => {
    const product = makeProduct(2);
    // watcher was already notified for the PREVIOUS event T0
    const watcher = makeWatcher(T0);
    const sent: Row[] = [];
    const svc = makeCommerce(product, 1, sent, watcher);
    await svc.editOrder(ORDER_ID, { id: CUSTOMER } as never, {
      items: [{ productId: PRODUCT_ID, quantity: 3 }],
    });
    expect(product.stock).toBe(0);
    const stamped = new Date(product.lastStockoutAt as Date).getTime();
    expect(stamped).toBeGreaterThan(T0.getTime());
    expect(sent).toHaveLength(0); // sell-out itself sends nothing
    // vendor restocks later through the catalog hook path
    product.stock = 5;
    const sw = makeStockWatch(product, watcher, sent);
    const r = await sw.noteStockChange(PRODUCT_ID, 0, true);
    expect(r.notified).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('no crossing (qty 3→2, stock 5→6) sends nothing and keeps the marker', async () => {
    const product = makeProduct(5);
    const watcher = makeWatcher(null);
    const sent: Row[] = [];
    const svc = makeCommerce(product, 3, sent, watcher);
    await svc.editOrder(ORDER_ID, { id: CUSTOMER } as never, {
      items: [{ productId: PRODUCT_ID, quantity: 2 }],
    });
    expect(product.stock).toBe(6);
    expect(sent).toHaveLength(0);
    expect(new Date(product.lastStockoutAt as Date).getTime()).toBe(
      T0.getTime(),
    );
  });
});

describe('W2 — admin deleteUser stock restore notifies other watchers', () => {
  it('restock 0→3 by deleting the ordering user notifies the watcher', async () => {
    process.env.PLATFORM_OWNER_EMAIL = 'owner@synthetic.test';
    const product = makeProduct(0);
    const watcher = makeWatcher(null);
    const sent: Row[] = [];
    const owner: Row = {
      id: OWNER_ID,
      role: 'admin',
      email: 'owner@synthetic.test',
      fullName: 'مالك تجريبي',
      status: 'active',
    };
    const target: Row = {
      id: DELETED_USER,
      role: 'customer',
      email: 'gone@synthetic.test',
      phone: null,
      fullName: 'مستخدم محذوف تجريبي',
      status: 'active',
    };
    const ownOrder: Row = { id: ORDER_ID, userId: DELETED_USER };
    const genericRepo = (entity: unknown) => ({
      findOne: (opts?: { where?: Row }) => {
        if (entity === User) {
          const id = opts?.where?.id;
          if (id === OWNER_ID) return Promise.resolve(owner);
          if (id === DELETED_USER) return Promise.resolve(target);
          return Promise.resolve(null);
        }
        return Promise.resolve(null);
      },
      find: (opts?: { where?: Row }) => {
        if (entity === Order && opts?.where?.userId === DELETED_USER)
          return Promise.resolve([ownOrder]);
        if (entity === Vendor) return Promise.resolve([]);
        return Promise.resolve([]);
      },
      count: () => Promise.resolve(0),
      delete: () => Promise.resolve({ affected: 0 }),
      update: () => Promise.resolve({ affected: 0 }),
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve(x),
      createQueryBuilder: () => {
        const qb: Record<string, unknown> = {};
        for (const m of ['update', 'set', 'where', 'andWhere', 'select']) {
          qb[m] = () => qb;
        }
        qb.execute = () => Promise.resolve({ affected: 0 });
        qb.getRawMany = () => Promise.resolve([]);
        qb.getMany = () => Promise.resolve([]);
        qb.getCount = () => Promise.resolve(0);
        return qb;
      },
    });
    const query = (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM auth_sessions')) {
        return Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'admin',
          },
        ]);
      }
      if (sql.includes('SUM(quantity)')) {
        return Promise.resolve([{ productId: PRODUCT_ID, qty: '3' }]);
      }
      if (sql.includes('UPDATE products SET stock')) {
        product.stock = Number(product.stock) + Number(params?.[0] ?? 0);
        // TypeORM pg UPDATE..RETURNING shape: [rows, affected]
        return Promise.resolve([
          [{ stock: product.stock, isAvailable: product.isAvailable }],
          1,
        ]);
      }
      if (sql.includes('COUNT(*)')) return Promise.resolve([{ c: '0' }]);
      if (sql.includes('wallet_ledger')) return Promise.resolve([{ bal: 0 }]);
      return Promise.resolve([]);
    };
    const tx = {
      getRepository: (entity: unknown) => genericRepo(entity),
      query,
    };
    const ds = {
      getRepository: (entity: unknown) => genericRepo(entity),
      query,
      transaction: async (fn: (t: typeof tx) => unknown) => await fn(tx),
      // no createQueryRunner: platform lock is a no-op in unit fakes
    };
    const svc = Object.create(AdminService.prototype) as Record<
      string,
      unknown
    >;
    svc.ds = ds;
    svc.users = genericRepo(User);
    svc.orders = { ...genericRepo(Order), count: () => Promise.resolve(1) };
    svc.bookings = genericRepo(null);
    svc.audit = { create: (x: Row) => x, save: (x: Row) => Promise.resolve(x) };
    svc.stockWatch = makeStockWatch(product, watcher, sent);
    const admin = svc as unknown as AdminService;
    const actor = { id: OWNER_ID, sid: U(30) } as never;
    const preview = await admin.deleteUserPreview(DELETED_USER, actor);
    const res = await admin.deleteUser(DELETED_USER, actor, {
      confirmText: 'احذف',
      previewHash: preview.previewHash,
    });
    expect(res.deleted).toBe(true);
    expect(product.stock).toBe(3);
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe(WATCHER_USER);
    expect(sent[0].type).toBe('back_in_stock');
  });
});
