// R4-D454 (G12b حالة 1) — ازدواج مرآة الإشعارات عند تركيب الأدوار:
// عميل هو موظف عند تاجر ويطلب من نشاطه فكان صاحب النشاط يأخذ +2 عن
// طلب واحد (صريح «طلب جديد» + مرآة «تم استلام طلبك» بنص العميل).
// هذه الوحدات تثبت الطبقات الثلاث: دور العميل لا يُمسخ، مرآة الفريق
// بنطاق النشاط فقط (ومهمة المنصة بلا مرآة)، وكتم المرآة عن مستلم
// صريح لنفس هوية الحدث (كيان+مرحلة) لا بالعنوان — مع بقاء مرآة
// شغل المندوب المشروعة لشركته.
import {
  dispatchWorkMirror,
  mirrorEventKey,
  mirrorOwnersForWorkNotification,
  notificationEventKey,
  stampNotificationEventKey,
} from './company-notify';
import {
  Booking,
  CompanyTask,
  Courier,
  Delivery,
  DeliveryCompany,
  Order,
  ServiceRequest,
  Vendor,
  VendorTeamInvitation,
  VendorTeamMember,
} from './entities';
import type { DataSource } from 'typeorm';

type Row = Record<string, unknown>;
type BellRow = {
  userId: string;
  type?: string;
  titleAr?: string;
  bodyAr?: string;
  data: Record<string, unknown>;
  createdAt: Date;
};

const OWNER = 'owner-1';
const EMP = 'emp-1'; // موظف عند OWNER وعميل عنده في نفس الوقت
const COMPANY_OWNER = 'company-owner-1';
const COURIER_USER = 'courier-user-1';
const CUSTOMER = 'customer-1';
const VENDOR = 'vendor-1';
const OTHER_VENDOR = 'vendor-2';

/** ds وهمي: مستودع لكل كيان يرد من جداول ثابتة حسب where. */
function fakeDs(tables: Map<unknown, Row[]>) {
  return {
    getRepository(entity: unknown) {
      const rows = tables.get(entity) ?? [];
      const match = (row: Row, where: unknown) =>
        Object.entries((where ?? {}) as Record<string, unknown>).every(
          ([k, v]) => String(row[k]) === String(v),
        );
      return {
        findOne: ({ where }: { where?: unknown }) =>
          Promise.resolve(rows.find((r) => match(r, where)) ?? null),
        find: ({ where }: { where?: unknown }) => {
          const wheres = Array.isArray(where) ? where : [where];
          return Promise.resolve(
            rows.filter((r) => wheres.some((w) => match(r, w))),
          );
        },
      };
    },
  } as unknown as DataSource;
}

function baseTables() {
  return new Map<unknown, Row[]>([
    [
      Vendor,
      [
        { id: VENDOR, ownerId: OWNER },
        { id: OTHER_VENDOR, ownerId: 'other-owner' },
      ],
    ],
    [
      VendorTeamMember,
      [
        { id: 'tm-1', userId: EMP, vendorId: VENDOR, status: 'active' },
        {
          id: 'tm-2',
          userId: COURIER_USER,
          vendorId: 'company-vendor',
          status: 'active',
        },
      ],
    ],
    [
      Courier,
      [
        {
          id: 'courier-1',
          userId: COURIER_USER,
          companyId: 'company-1',
          status: 'approved',
        },
      ],
    ],
    [
      DeliveryCompany,
      [
        {
          id: 'company-1',
          ownerUserId: COMPANY_OWNER,
          vendorId: 'company-vendor',
        },
      ],
    ],
    // طلب العميل-الموظف عند نشاط صاحبه، وطلب عميل عادي للتوصيل.
    [
      Order,
      [
        {
          id: 'order-g12b',
          userId: EMP,
          vendorId: VENDOR,
          status: 'awaiting_payment_confirmation',
          paymentStatus: 'pending_cod',
        },
        {
          id: 'order-plain',
          userId: CUSTOMER,
          vendorId: VENDOR,
          status: 'confirmed',
          paymentStatus: 'pending_cod',
        },
      ],
    ],
    [
      Booking,
      [
        {
          id: 'booking-1',
          userId: EMP,
          vendorId: VENDOR,
          status: 'awaiting_payment_confirmation',
          paymentStatus: 'awaiting_payment_confirmation',
        },
      ],
    ],
    [ServiceRequest, [{ id: 'sr-1', userId: EMP, status: 'open' }]],
    [
      Delivery,
      [{ id: 'delivery-1', orderId: 'order-plain', status: 'accepted' }],
    ],
    [VendorTeamInvitation, [{ id: 'inv-1', status: 'pending' }]],
    [CompanyTask, [{ id: 'task-1', assigneeId: EMP, status: 'open' }]],
  ]);
}

describe('R4-D454 طبقة دور المستلم: إشعار العميل لا يُمسخ لصاحب عمله', () => {
  it('G12b-1: تأكيد استلام العميل-الموظف (customerId + vendorId) بلا مرآة للصاحب', async () => {
    const owners = await mirrorOwnersForWorkNotification(
      fakeDs(baseTables()),
      EMP,
      'order',
      { orderId: 'order-g12b', customerId: EMP, vendorId: VENDOR },
    );
    expect(owners).toEqual([]);
  });

  it('نفس الحكم بلا customerId: صاحب الطلب في القاعدة هو المستلم', async () => {
    // مسارات تأكيد/إلغاء الطلب لا تحمل customerId دائمًا.
    for (const type of ['order', 'delivery', 'order_chat']) {
      const owners = await mirrorOwnersForWorkNotification(
        fakeDs(baseTables()),
        EMP,
        type,
        { orderId: 'order-g12b', vendorId: VENDOR },
      );
      expect(owners).toEqual([]);
    }
  });

  it('حجز وطلب خدمة العميل-الموظف بلا مرآة أيضًا (تعميم الآلية)', async () => {
    const ds = fakeDs(baseTables());
    expect(
      await mirrorOwnersForWorkNotification(ds, EMP, 'booking', {
        bookingId: 'booking-1',
        vendorId: VENDOR,
      }),
    ).toEqual([]);
    expect(
      await mirrorOwnersForWorkNotification(ds, EMP, 'service_request', {
        serviceRequestId: 'sr-1',
        vendorId: VENDOR,
      }),
    ).toEqual([]);
  });

  it('نسخة الفريق نفسها للعميل-الموظف لا تُمسخ (كان actorId وحده يمنعها)', async () => {
    const owners = await mirrorOwnersForWorkNotification(
      fakeDs(baseTables()),
      EMP,
      'order',
      {
        orderId: 'order-g12b',
        customerId: EMP,
        vendorId: VENDOR,
        actorId: OWNER,
      },
    );
    expect(owners).toEqual([]);
  });
});

describe('R4-D454 طبقة النطاق: فريق بنشاطه فقط ومهمة منصة بلا مرآة', () => {
  it('بقية G12b: مهمة منصة (task بلا vendorId) لموظف-فريق لا تصل صاحب نشاطه', async () => {
    const owners = await mirrorOwnersForWorkNotification(
      fakeDs(baseTables()),
      EMP,
      'task',
      { taskId: 'task-1' },
    );
    expect(owners).toEqual([]);
  });

  it('مهمة منصة لمندوب شركة لا تصل شركته أيضًا', async () => {
    const owners = await mirrorOwnersForWorkNotification(
      fakeDs(baseTables()),
      COURIER_USER,
      'task',
      { taskId: 'task-1' },
    );
    expect(owners).toEqual([]);
  });

  it('إشعار فريق بلا vendorId لا يُمسخ لأصحاب كل الأنشطة', async () => {
    const owners = await mirrorOwnersForWorkNotification(
      fakeDs(baseTables()),
      EMP,
      'team',
      {},
    );
    expect(owners).toEqual([]);
  });

  it('شغل فريق منسوب لنشاطه يُمسخ لصاحبه، ولنشاط آخر لا', async () => {
    const ds = fakeDs(baseTables());
    // حدث شغل عند النشاط ليس العميل فيه هو الموظف.
    expect(
      await mirrorOwnersForWorkNotification(ds, EMP, 'order', {
        orderId: 'order-plain',
        customerId: CUSTOMER,
        vendorId: VENDOR,
      }),
    ).toEqual([OWNER]);
    expect(
      await mirrorOwnersForWorkNotification(ds, EMP, 'order', {
        orderId: 'order-plain',
        customerId: CUSTOMER,
        vendorId: OTHER_VENDOR,
      }),
    ).toEqual([]);
  });
});

describe('R4-D454 هوية الحدث: كيان+مرحلة لا عنوان', () => {
  it('صريح الصاحب وتأكيد العميل لنفس الطلب/المرحلة هوية واحدة', async () => {
    const ds = fakeDs(baseTables());
    const explicit = await notificationEventKey(ds, 'order', {
      orderId: 'order-g12b',
      customerId: EMP,
      vendorId: VENDOR,
      actionKind: 'order_review',
    });
    const receipt = await notificationEventKey(ds, 'order', {
      orderId: 'order-g12b',
      customerId: EMP,
      vendorId: VENDOR,
    });
    expect(explicit).toBe(
      'orderId:order-g12b:awaiting_payment_confirmation/pending_cod',
    );
    expect(receipt).toBe(explicit);
  });

  it('مرحلة لاحقة لنفس الكيان هوية مختلفة فلا تُكتم مرآتها المشروعة', async () => {
    const tables = baseTables();
    const ds = fakeDs(tables);
    const before = await notificationEventKey(ds, 'delivery', {
      deliveryId: 'delivery-1',
    });
    tables.get(Delivery)![0].status = 'on_way';
    const after = await notificationEventKey(ds, 'delivery', {
      deliveryId: 'delivery-1',
    });
    expect(before).toBe('deliveryId:delivery-1:accepted');
    expect(after).toBe('deliveryId:delivery-1:on_way');
    expect(after).not.toBe(before);
  });

  it('الختم يضع eventKey على إشعار الشغل فقط ولا يبدّل ختمًا قائمًا', async () => {
    const ds = fakeDs(baseTables());
    const work: Record<string, unknown> = {
      orderId: 'order-g12b',
      vendorId: VENDOR,
    };
    await stampNotificationEventKey(ds, 'order', work);
    expect(work.eventKey).toBe(
      'orderId:order-g12b:awaiting_payment_confirmation/pending_cod',
    );
    const personal: Record<string, unknown> = { orderId: 'order-g12b' };
    await stampNotificationEventKey(ds, 'wallet', personal);
    expect(personal.eventKey).toBeUndefined();
    const stamped: Record<string, unknown> = {
      orderId: 'order-g12b',
      eventKey: 'keep-me',
    };
    await stampNotificationEventKey(ds, 'order', stamped);
    expect(stamped.eventKey).toBe('keep-me');
    expect(mirrorEventKey('order', stamped)).toBe('keep-me');
  });
});

describe('R4-D454 إرسال المرآة: كتم الصريح وبقاء المشروعة', () => {
  function bell(rows: BellRow[]) {
    return {
      find: ({ where }: { where: { userId: string } }) =>
        Promise.resolve(rows.filter((r) => r.userId === where.userId)),
    };
  }

  it('مرآة مشروعة باقية: شغل مندوب الشركة يصل شركته مرة واحدة ولو تكرر البث بعنوان آخر', async () => {
    const sent: BellRow[] = [];
    const notify = (
      userId: string,
      type: string,
      titleAr: string,
      bodyAr: string,
      data: Record<string, unknown>,
    ) => {
      sent.push({ userId, type, titleAr, bodyAr, data, createdAt: new Date() });

      return Promise.resolve();
    };
    const ds = fakeDs(baseTables());
    const data = {
      deliveryId: 'delivery-1',
      orderId: 'order-plain',
      customerId: CUSTOMER,
      vendorId: VENDOR,
    };
    await dispatchWorkMirror(
      ds,
      bell(sent),
      notify,
      COURIER_USER,
      'delivery',
      'تم قبول الطلب',
      'قبلت مهمة التوصيل',
      { ...data },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe(COMPANY_OWNER);
    expect(sent[0].data.mirroredForUserId).toBe(COURIER_USER);
    expect(sent[0].data.eventKey).toBe('deliveryId:delivery-1:accepted');
    // بث ثانٍ لنفس الحدث/المرحلة بعنوان مختلف: لا نسخة ثانية.
    await dispatchWorkMirror(
      ds,
      bell(sent),
      notify,
      COURIER_USER,
      'delivery',
      'عنوان مختلف لنفس الحدث',
      'نفس المرحلة',
      { ...data },
    );
    expect(sent).toHaveLength(1);
  });

  it('لا مرآة لمستلم صريح لنفس الحدث ولو اختلف عنوانه ونوعه', async () => {
    const key = 'deliveryId:delivery-1:accepted';
    const rows = [
      {
        userId: COMPANY_OWNER,
        type: 'order',
        titleAr: 'قَبِل مسؤول التوصيل مهمة التوصيل',
        data: { deliveryId: 'delivery-1', eventKey: key },
        createdAt: new Date(),
      },
    ];
    const sent: unknown[][] = [];
    await dispatchWorkMirror(
      fakeDs(baseTables()),
      bell(rows),
      (...a: unknown[]) => {
        sent.push(a);

        return Promise.resolve();
      },
      COURIER_USER,
      'delivery',
      'تم قبول الطلب',
      'قبلت المهمة',
      {
        deliveryId: 'delivery-1',
        orderId: 'order-plain',
        customerId: CUSTOMER,
        vendorId: VENDOR,
      },
    );
    expect(sent).toEqual([]);
  });

  it('صف صريح قديم بلا ختم في دفعة الحدث يكتم، وصف قديم من مرحلة سابقة لا يكتم', async () => {
    const mk = (createdAt: Date) => [
      {
        userId: COMPANY_OWNER,
        type: 'delivery',
        titleAr: 'صريح قبل الختم',
        data: { deliveryId: 'delivery-1' },
        createdAt,
      },
    ];
    const data = {
      deliveryId: 'delivery-1',
      orderId: 'order-plain',
      customerId: CUSTOMER,
      vendorId: VENDOR,
    };
    const sentFresh: unknown[][] = [];
    await dispatchWorkMirror(
      fakeDs(baseTables()),
      bell(mk(new Date())),
      (...a: unknown[]) => {
        sentFresh.push(a);

        return Promise.resolve();
      },
      COURIER_USER,
      'delivery',
      'تم قبول الطلب',
      'قبلت',
      { ...data },
    );
    expect(sentFresh).toEqual([]);
    const sentOld: unknown[][] = [];
    await dispatchWorkMirror(
      fakeDs(baseTables()),
      bell(mk(new Date(Date.now() - 60 * 60 * 1000))),
      (...a: unknown[]) => {
        sentOld.push(a);

        return Promise.resolve();
      },
      COURIER_USER,
      'delivery',
      'تم قبول الطلب',
      'قبلت',
      { ...data },
    );
    expect(sentOld).toHaveLength(1);
    expect(sentOld[0][0]).toBe(COMPANY_OWNER);
  });

  it('الفاعل ونفس الشخص لا يأخذان مرآة، والنسخة لا تُمسخ ثانية', async () => {
    const ds = fakeDs(baseTables());
    expect(
      await mirrorOwnersForWorkNotification(ds, EMP, 'order', {
        orderId: 'order-plain',
        customerId: CUSTOMER,
        vendorId: VENDOR,
        actorId: OWNER,
      }),
    ).toEqual([]);
    expect(
      await mirrorOwnersForWorkNotification(ds, COURIER_USER, 'delivery', {
        deliveryId: 'delivery-1',
        mirroredForUserId: 'someone',
      }),
    ).toEqual([]);
  });
});

describe('R4-D454 train 22: recurring stage transitions are distinct events', () => {
  it('unsuspend mirror is not suppressed by the original approval mirror (same stage)', async () => {
    // Courier approved (mirror to company, stage 'approved'), later
    // suspended, then unsuspended back to 'approved': entity+stage
    // identity alone collides with the approval mirror and the company
    // never hears the unsuspend (r4fix-notifications-gaps D415, CI
    // pipeline #50). Transition instances carry distinct eventIds.
    const rows: BellRow[] = [
      {
        userId: COMPANY_OWNER,
        type: 'courier',
        titleAr: 'تم اعتماد حساب التوصيل',
        data: {
          courierId: 'courier-1',
          eventKey: 'event:courier-status-approval',
          mirrorEventKey: 'event:courier-status-approval',
        },
        createdAt: new Date(),
      },
    ];
    const sent: BellRow[] = [];
    const notify = (
      userId: string,
      type: string,
      titleAr: string,
      bodyAr: string,
      data: Record<string, unknown>,
    ) => {
      const row = {
        userId,
        type,
        titleAr,
        bodyAr,
        data,
        createdAt: new Date(),
      };
      sent.push(row);
      rows.push(row);

      return Promise.resolve();
    };
    const bell = {
      find: ({ where }: { where: { userId: string } }) =>
        Promise.resolve(rows.filter((r) => r.userId === where.userId)),
    };
    await dispatchWorkMirror(
      fakeDs(baseTables()),
      bell,
      notify,
      COURIER_USER,
      'courier',
      'اتفعّل حساب التوصيل من جديد',
      'فكّ مالك المنصة إيقاف حسابك',
      { courierId: 'courier-1', eventId: 'courier-status-unsuspend' },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe(COMPANY_OWNER);
    // The SAME transition instance re-broadcast still dedups.
    await dispatchWorkMirror(
      fakeDs(baseTables()),
      bell,
      notify,
      COURIER_USER,
      'courier',
      'اتفعّل حساب التوصيل من جديد',
      'نفس الانتقال',
      { courierId: 'courier-1', eventId: 'courier-status-unsuspend' },
    );
    expect(sent).toHaveLength(1);
  });
});
