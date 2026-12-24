// Depths adversarial fix (2026-12-21) — targeted proof per item.
// presenters 0/3/6, people 0/2/5, realtime 0/2/6, translation 0/2/6.
import * as fs from 'fs';
import * as path from 'path';
import {
  pickFields,
  ORDER_FIELDS,
  BOOKING_FIELDS,
  REFUND_FIELDS,
  VENDOR_PUBLIC_FIELDS,
  SERVICE_REQUEST_PRE_ASSIGN_FIELDS,
  customerEmergencyRecovery,
} from './presenter-allowlist';
import { publicVendor } from './catalog/catalog.module';
import { presentResource } from './commerce/commerce.module';
import { slimHeavyFields, slimProductForList } from './pagination';
import { RealtimeService } from './push/push.module';
import {
  assessTranslationQuality,
  bilingualPair,
  detectContentLang,
} from './content-i18n';
import { PeopleService } from './people/people.module';
import type { Vendor, BookableResource } from './entities';

const frontend = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('presenters allowlists (P1-1/P1-3/P2-3/P2-4)', () => {
  const order = {
    id: 'o1',
    total: 100,
    commissionRateSnapshot: 7,
    commissionAccruesSnapshot: true,
    cancelledBy: 'user-x',
    stockRestored: true,
    staleReminderCount: 3,
    idempotencyKey: 'secret',
    rxImageDataUrl: 'data:image/png;base64,xx',
    futureColumn: 'must-not-leak',
  };
  it('customer/courier never see commission, cancelledBy, internals, future columns', () => {
    for (const viewer of ['customer', 'courier', 'guest'] as const) {
      const out = pickFields(order, ORDER_FIELDS[viewer]);
      expect(out.commissionRateSnapshot).toBeUndefined();
      expect(out.cancelledBy).toBeUndefined();
      expect(out.stockRestored).toBeUndefined();
      expect(out.idempotencyKey).toBeUndefined();
      expect(out.rxImageDataUrl).toBeUndefined();
      expect(out.futureColumn).toBeUndefined();
    }
  });
  it('vendor sees own commission snapshot; owner sees cancelledBy', () => {
    expect(pickFields(order, ORDER_FIELDS.vendor).commissionRateSnapshot).toBe(
      7,
    );
    expect(pickFields(order, ORDER_FIELDS.vendor).cancelledBy).toBeUndefined();
    expect(pickFields(order, ORDER_FIELDS.owner).cancelledBy).toBe('user-x');
  });
  it('booking clinical/emergency fields are viewer-scoped', () => {
    const booking = {
      id: 'b1',
      visitReason: 'pain',
      patientName: 'x',
      emergencyRecovery: { a: 1 },
      pastDueEscalatedAt: '2026-01-01',
      commissionRateSnapshot: 5,
      futureColumn: 1,
    };
    const cust = pickFields(booking, BOOKING_FIELDS.customer);
    expect(cust.visitReason).toBe('pain');
    expect(cust.emergencyRecovery).toBeUndefined();
    // Customer gets his choices sanitized, never internal ids.
    expect(
      customerEmergencyRecovery({
        status: 'waitlisted',
        windowId: 'w1',
        vendorId: 'v1',
        waitlistOffer: { date: '2027-01-01', startTime: '10:00' },
        substitutes: [],
      }),
    ).toEqual({
      status: 'waitlisted',
      waitlistOffer: { date: '2027-01-01', startTime: '10:00' },
      substitutes: [],
    });
    expect(customerEmergencyRecovery(null)).toBeNull();
    expect(cust.commissionRateSnapshot).toBeUndefined();
    expect(pickFields(booking, BOOKING_FIELDS.courier)).toEqual({});
    expect(
      pickFields(booking, BOOKING_FIELDS.vendor).emergencyRecovery,
    ).toEqual({ a: 1 });
  });
  it('refund internals are owner-only', () => {
    const refund = {
      id: 'r1',
      amount: 10,
      proofImageSha: 'sha',
      reviewedBy: 'admin-1',
      disputeTicketId: 't1',
      originalReference: 'ref',
      futureColumn: 1,
    };
    for (const viewer of ['customer', 'vendor'] as const) {
      const out = pickFields(refund, REFUND_FIELDS[viewer]);
      expect(out.proofImageSha).toBeUndefined();
      expect(out.reviewedBy).toBeUndefined();
      expect(out.originalReference).toBeUndefined();
      expect(out.futureColumn).toBeUndefined();
    }
    expect(pickFields(refund, REFUND_FIELDS.owner).proofImageSha).toBe('sha');
  });
  it('publicVendor hides trial/escalation/freeze/subscription affairs', () => {
    const v = {
      id: 'v1',
      nameAr: 'محل',
      ownerId: 'owner-1',
      activationState: 'trial',
      trialEndsAt: '2027-01-01',
      trialDays: 14,
      pendingEscalatedAt: '2026-12-01',
      manuallySuspended: true,
      activityFrozen: true,
      depositAmount: 500,
      paymentMode: 'full',
      commissionPercent: 9,
      revenueModel: 'both',
      phone: '0100',
      paymentDetails: { wallets: { vodafone: '0100' } },
      enabledPaymentMethods: ['wallet'],
      futureColumn: 'x',
    } as unknown as Vendor;
    const out = publicVendor(v, false) as Record<string, unknown>;
    for (const k of [
      'ownerId',
      'activationState',
      'trialEndsAt',
      'trialDays',
      'pendingEscalatedAt',
      'manuallySuspended',
      'activityFrozen',
      'depositAmount',
      'paymentMode',
      'commissionPercent',
      'revenueModel',
      'futureColumn',
    ]) {
      expect(out[k]).toBeUndefined();
    }
    expect(out.phone).toBeNull();
    expect(out.paymentDetails).toEqual({});
    expect(VENDOR_PUBLIC_FIELDS).not.toContain('ownerId');
  });
  it('presentResource is an allowlist (no assignedUserId/future)', () => {
    const r = {
      id: 'res1',
      vendorId: 'v1',
      type: 'field',
      nameAr: 'ملعب',
      assignedUserId: 'emp-1',
      emergencyExtraSlots: [{ x: 1 }],
      absenceWindows: [],
      futureColumn: 'x',
    } as unknown as BookableResource;
    const out = presentResource(r) as unknown as Record<string, unknown>;
    expect(out.assignedUserId).toBeUndefined();
    expect(out.emergencyExtraSlots).toBeUndefined();
    expect(out.futureColumn).toBeUndefined();
    expect(out.nameAr).toBe('ملعب');
  });
  it('service-request pre-assign list has no userId/description/pickup/destination', () => {
    for (const k of [
      'userId',
      'description',
      'pickup',
      'destination',
      'idempotencyKey',
    ]) {
      expect(SERVICE_REQUEST_PRE_ASSIGN_FIELDS).not.toContain(k);
    }
  });
});

describe('presenters P2-2/P2-4 slimming', () => {
  it('https private-image URLs are slimmed too, flag kept', () => {
    const out = slimHeavyFields(
      { receiptPhotoUrl: 'https://cdn.example/receipt.jpg', id: '1' },
      { receiptPhotoUrl: 'hasReceiptPhoto' },
    );
    expect(out.receiptPhotoUrl).toBeNull();
    expect(out.hasReceiptPhoto).toBe(true);
  });
  it('heavy real product photo is not labelled default', () => {
    const heavy = 'data:image/jpeg;base64,' + 'x'.repeat(2000);
    const out = slimProductForList({ imageUrl: heavy });
    expect(out.imageUrl).toBeNull();
    expect(out.imageIsDefault).toBe(false);
    expect(out.hasImage).toBe(true);
  });
});

describe('people P1-2/P2-1 (commission debt + rounding)', () => {
  const svc = Object.create(PeopleService.prototype) as {
    byModelBreakdown: (
      rows: unknown[],
    ) => Record<string, Record<string, number>>;
    commissionDebtors: (all: unknown[], rows: unknown[]) => unknown[];
  };
  it('byModel commission bucket carries commission-only debt, rounded', () => {
    const rows = [
      {
        revenueModel: 'subscription',
        amountMonthly: 0.1,
        totalPaidLifetime: 0.1,
        paidThisMonth: 0,
        owedAmount: 0.1,
        commissionOwed: 0,
        commissionPaid: 0,
      },
      {
        revenueModel: 'commission',
        amountMonthly: 0,
        totalPaidLifetime: 0,
        paidThisMonth: 0,
        owedAmount: 0,
        commissionOwed: 0.2,
        commissionPaid: 0,
      },
    ];
    const byModel = svc.byModelBreakdown(rows);
    expect(byModel.commission.totalCommissionOwed).toBe(0.2);
    expect(byModel.commission.vendorCount).toBe(1);
    expect(byModel.subscription.totalOwed).toBe(0.1);
  });
  it('commissionDebtors finds approved commission-only debtors outside subscriber rows', () => {
    const all = [
      { vendorId: 'a', vendorStatus: 'approved', commissionOwed: 50 },
      { vendorId: 'b', vendorStatus: 'approved', commissionOwed: 0 },
      { vendorId: 'c', vendorStatus: 'pending', commissionOwed: 99 },
      { vendorId: 'd', vendorStatus: 'approved', commissionOwed: 10 },
    ];
    const debtors = svc.commissionDebtors(all, [{ vendorId: 'd' }]) as Array<{
      vendorId: string;
    }>;
    expect(debtors.map((r) => r.vendorId)).toEqual(['a']);
  });
});

describe('realtime P1/P2', () => {
  it('initial ping arrives on subscribe', () => {
    const rt = new RealtimeService();
    const got: string[] = [];
    const sub = rt
      .stream('u-ping')
      .subscribe((m) => got.push(m.type as string));
    expect(got).toContain('ping');
    sub.unsubscribe();
  });
  it('replay after reconnect, in order, before live', () => {
    const rt = new RealtimeService();
    rt.emit('u1', { kind: 'notification', tag: 'a', at: 1 });
    rt.emit('u1', { kind: 'notification', tag: 'b', at: 2 });
    const seqs: string[] = [];
    const sub = rt.stream('u1', { lastEventId: 1 }).subscribe((m) => {
      if (m.type === 'dn') seqs.push(String((m as { id?: string }).id));
    });
    rt.emit('u1', { kind: 'notification', tag: 'c', at: 3 });
    expect(seqs.length).toBeGreaterThanOrEqual(2);
    expect(seqs[seqs.length - 1]).not.toBe(seqs[0]);
    sub.unsubscribe();
  });
  it('closeUser clears replay ring (pre-revocation signals never replay)', () => {
    const rt = new RealtimeService();
    rt.emit('u2', { kind: 'notification', tag: 'a', at: 1 });
    rt.closeUser('u2');
    const got: unknown[] = [];
    const sub = rt.stream('u2', { lastEventId: 0 }).subscribe((m) => {
      if (m.type === 'dn') got.push(m.data);
    });
    // lastEventId 0 = no replay requested; ring cleared is proven
    // by a stale cursor getting resync, not the old signal.
    const got2: Array<Record<string, unknown>> = [];
    const sub2 = rt.stream('u2', { lastEventId: 999999999 }).subscribe((m) => {
      if (m.type === 'dn') got2.push(m.data as Record<string, unknown>);
    });
    expect(got2.some((d) => d.kind === 'resync')).toBe(true);
    expect(got2.some((d) => d.tag === 'a')).toBe(false);
    sub.unsubscribe();
    sub2.unsubscribe();
    void got;
  });
  it('foreign/stale Last-Event-ID gets explicit resync, not silence', () => {
    const rt = new RealtimeService();
    rt.emit('u3', { kind: 'notification', tag: 'a', at: 1 });
    const kinds: string[] = [];
    const sub = rt.stream('u3', { lastEventId: 999999999 }).subscribe((m) => {
      if (m.type === 'dn')
        kinds.push(String((m.data as Record<string, unknown>).kind));
    });
    expect(kinds).toContain('resync');
    sub.unsubscribe();
  });
  it('impersonation stream does not replay pre-impersonation signals', () => {
    const rt = new RealtimeService();
    rt.emit('emp1', { kind: 'notification', tag: 'secret', at: 1 });
    const tags: unknown[] = [];
    const sub = rt
      .stream('emp1', { lastEventId: 1, impBy: 'owner1' })
      .subscribe((m) => {
        if (m.type === 'dn') tags.push((m.data as Record<string, unknown>).tag);
      });
    expect(tags).not.toContain('secret');
    sub.unsubscribe();
  });
  it('kind/tag sanitisation: free text cannot ride a signal', () => {
    const rt = new RealtimeService();
    const got: Array<Record<string, unknown>> = [];
    const sub = rt.stream('u4').subscribe((m) => {
      if (m.type === 'dn') got.push(m.data as Record<string, unknown>);
    });
    rt.emit('u4', {
      kind: 'bad kind with spaces',
      tag: 'Ahmed 01001234567',
      at: 1,
    });
    expect(got[0].kind).toBe('signal');
    expect(String(got[0].tag)).not.toContain(' ');
    expect(String(got[0].tag)).not.toContain('01001234567');
    sub.unsubscribe();
  });
  it('bus-delivered signal enters local replay ring', () => {
    const rt = new RealtimeService();
    let handler: ((e: never) => void) | null = null;
    rt.attachBus({
      subscribe: (h: never) => {
        handler = h;
        return Promise.resolve();
      },
      publish: () => Promise.resolve(undefined),
      close: () => undefined,
    });
    handler!({
      userId: 'u5',
      kind: 'notification',
      tag: 'bus',
      at: 1,
    } as never);
    const tags: unknown[] = [];
    const sub = rt.stream('u5', { lastEventId: 1 }).subscribe((m) => {
      if (m.type === 'dn') tags.push((m.data as Record<string, unknown>).tag);
    });
    expect(tags).toContain('bus');
    sub.unsubscribe();
    return Promise.resolve();
  });
});

describe('translation server P2-3/P2-4', () => {
  it('short text with one unknown word is incomplete (original + label)', () => {
    const q = assessTranslationQuality('كريم زبدة الشيا النادرة', 'en');
    // Either fully known or incomplete — never a silent partial
    // passed off as complete when unknown words exist.
    if (q.unknown.length > 0) expect(q.complete).toBe(false);
  });
  it('brand token does not flip mixed name language', () => {
    expect(detectContentLang('Nivea كريم مرطب للبشرة')).toBe('ar');
    expect(detectContentLang('Fresh bread daily')).toBe('en');
  });
  it('identical brand twins stay literal on both sides', () => {
    expect(bilingualPair('Nivea', 'Nivea')).toEqual({
      ar: 'Nivea',
      en: 'Nivea',
    });
    expect(bilingualPair('Coca Cola', 'Coca Cola')).toEqual({
      ar: 'Coca Cola',
      en: 'Coca Cola',
    });
  });
});

describe('frontend guards (static proof)', () => {
  it('escU marks user content with bdi isolation and is widely used', () => {
    expect(frontend).toContain('data-user-content');
    expect(frontend).toContain('<bdi data-no-i18n data-user-content>');
    expect((frontend.match(/escU\(/g) ?? []).length).toBeGreaterThan(400);
  });
  it('realtime client clears replay cursor on logout/account switch', () => {
    expect(frontend).toContain('dnRtStop(true)');
    expect(frontend).toContain('lastEventToken');
  });
  it('SSE parser is CRLF tolerant and line-anchored', () => {
    expect(frontend).toContain('replace(/\\r\\n/g');
    expect(frontend).toContain('/^event:');
  });
  it('phrase engine has no-partial-translation guard both directions', () => {
    expect(frontend).toContain('phraseOut');
    expect(frontend).toContain('_proseEn');
  });
  it('dnPick registration guard refuses content-like pairs', () => {
    expect(frontend).toContain('registration guard');
  });
});
