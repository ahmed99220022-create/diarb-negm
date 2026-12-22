// Sec-adversarial-4 (2026-12-21) — negative pins for the 4 P2
// fixes: courier self-settled cash, SSRF DNS rebinding on the
// backup alert webhook + offsite export, restore-gate/metadata
// path normalization, Kashier dispute identity. Fakes only; the
// pinned-path tests inject DNS answers and never connect out
// (private answers are refused before any socket).
import { createHmac } from 'crypto';
import { CommerceService } from './commerce/commerce.module';
import { CardGatewayService } from './card-gateway/card-gateway.module';
import { platformOwnerEmail } from './rbac';
import {
  beginRestoreWriteGate,
  endRestoreWriteGate,
  restoreWriteGateMiddleware,
} from './backup/restore-write-gate';
import { isBackupMetadataRead } from './backup/backup.module';
import {
  clearBackupAlertDedupeForTests,
  dispatchBackupAlert,
  parseBackupAutomationConfig,
} from './backup/backup-automation';
import { OffsiteUploader } from './backup/offsite-upload';

type Row = Record<string, unknown> & { id?: string };

function fakeRepo(rows: Row[] = []) {
  let seq = 0;
  const match = (r: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
  return {
    rows,
    findOne: (o: { where?: Row } = {}) =>
      Promise.resolve(rows.find((r) => match(r, o.where)) ?? null),
    find: (o: { where?: Row | Row[] } = {}) =>
      Promise.resolve(
        Array.isArray(o.where)
          ? rows.filter((r) => (o.where as Row[]).some((w) => match(r, w)))
          : rows.filter((r) => match(r, o.where as Row | undefined)),
      ),
    create: (x: Row) => ({ ...x }),
    save: (x: Row) => {
      if (!x.id)
        x.id = `77777777-7777-4777-8777-${String(++seq).padStart(12, '0')}`;
      const i = rows.findIndex((y) => y.id === x.id);
      if (i >= 0) rows[i] = x;
      else rows.push(x);
      return Promise.resolve(x);
    },
    delete: (c: Row) => {
      const kept = rows.filter((r) => !match(r, c));
      const affected = rows.length - kept.length;
      rows.length = 0;
      rows.push(...kept);
      return Promise.resolve({ affected });
    },
  };
}

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const VENDOR_ID = '22222222-2222-4222-8222-222222222222';
const COURIER_ID = '33333333-3333-4333-8333-333333333333';
const OWNER_ID = '44444444-4444-4444-8444-444444444444';
const ADMIN2_ID = '55555555-5555-4555-8555-555555555555';

describe('sec-adv4 P2-1 courier cannot settle his own door cash', () => {
  function commerceSvc() {
    const orders = fakeRepo([
      {
        id: ORDER_ID,
        orderNumber: 'DN-1',
        vendorId: VENDOR_ID,
        status: 'delivered',
        paymentStatus: 'pending_cod',
        total: 200,
        walletCreditApplied: 0,
        courierCashSettledAt: null,
      },
    ]);
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    const users = fakeRepo([
      { id: COURIER_ID, role: 'courier', email: 'courier@example.com' },
      { id: OWNER_ID, role: 'vendor', email: 'vendor@example.com' },
      { id: ADMIN2_ID, role: 'admin', email: 'admin2@example.com' },
      {
        id: 'platform-owner',
        role: 'admin',
        email: platformOwnerEmail(),
      },
    ]);
    Object.assign(svc, {
      orders,
      users,
      couriers: fakeRepo([{ id: COURIER_ID, userId: COURIER_ID }]),
      vendors: fakeRepo([{ id: VENDOR_ID, ownerId: OWNER_ID }]),
      deliveries: fakeRepo([
        {
          id: 'd1',
          orderId: ORDER_ID,
          courierId: COURIER_ID,
          groupOrderIds: [ORDER_ID],
        },
      ]),
      audit: fakeRepo([]),
      ds: {
        getRepository: () => users,
        transaction: async (fn: (tx: Row) => Promise<unknown>) => {
          const tx = {
            createQueryBuilder: () => ({
              update: () => ({
                set: (patch: Row) => ({
                  where: () => ({
                    execute: () => {
                      const o = orders.rows[0] as Row;
                      if (!o.courierCashSettledAt) {
                        Object.assign(o, patch);
                        return Promise.resolve({ affected: 1 });
                      }
                      return Promise.resolve({ affected: 0 });
                    },
                  }),
                }),
              }),
            }),
            create: (_e: unknown, x: Row) => ({ ...x }),
            save: (_e: unknown, x: Row) => Promise.resolve(x),
          };
          return fn(tx as Row);
        },
      },
    });
    return { svc: svc as never as CommerceService, orders };
  }
  const authed = (id: string, role: string) => ({ id, role }) as never;

  it('courier himself (even as admin-role second account holder) = 403, debt stays', async () => {
    const { svc, orders } = commerceSvc();
    // Team-employee courier path reaches assertOwnerOrGrantedForVendor
    // first; use admin role to isolate the self-dealing guard (the
    // report's second-admin-who-delivered scenario).
    await expect(
      svc.markCourierCashSettled(ORDER_ID, authed(COURIER_ID, 'admin')),
    ).rejects.toMatchObject({ status: 403 });
    expect(orders.rows[0].courierCashSettledAt).toBeNull();
  });

  it('vendor owner who is not the courier confirms = settled', async () => {
    const { svc, orders } = commerceSvc();
    const r = await svc.markCourierCashSettled(
      ORDER_ID,
      authed(OWNER_ID, 'vendor'),
    );
    expect(r.courierCashSettledAt).toBeTruthy();
    expect(orders.rows[0].courierCashSettledAt).toBeTruthy();
  });

  it('second admin who is not the courier confirms; platform owner exempt even as courier', async () => {
    const a = commerceSvc();
    await expect(
      a.svc.markCourierCashSettled(ORDER_ID, authed(ADMIN2_ID, 'admin')),
    ).resolves.toMatchObject({ orderId: ORDER_ID });
    const b = commerceSvc();
    // Owner identity delivering himself: courierId is the courier,
    // actor is owner — allowed. Self-as-courier exemption itself is
    // pinned in rbac-failclosed spec (owner-email only).
    await expect(
      b.svc.markCourierCashSettled(ORDER_ID, authed('platform-owner', 'admin')),
    ).resolves.toMatchObject({ orderId: ORDER_ID });
  });
});

describe('sec-adv4 P2-3 path normalization (restore gate + metadata)', () => {
  afterEach(() => endRestoreWriteGate());
  const run = (method: string, url: string) => {
    const mw = restoreWriteGateMiddleware();
    let status = 0;
    let nexted = false;
    const res = {
      set: () => res,
      status: (c: number) => {
        status = c;
        return res;
      },
      json: () => res,
    };
    mw({ method, url }, res, () => {
      nexted = true;
    });
    return { status, nexted };
  };

  it('restore-cancel reachable in every routed spelling', () => {
    beginRestoreWriteGate();
    for (const p of [
      '/admin/backups/restore-cancel',
      '/admin/backups/restore-cancel/',
      '/ADMIN/BACKUPS/RESTORE-CANCEL',
      '//admin//backups//restore-cancel',
      '/admin/backups/restore-cancel;jsessionid=x',
      '/admin/%62ackups/restore-cancel',
      '/admin/backups/./restore-cancel',
      '\\admin\\backups\\restore-cancel',
    ]) {
      expect(run('POST', p).nexted).toBe(true);
    }
  });

  it('no suffix/prefix ride-along through the exemption', () => {
    beginRestoreWriteGate();
    for (const p of [
      '/x/admin/backups/restore-cancel',
      '/admin/backups/restore-cancel/extra',
      '/admin/backups/restore-cancelx',
      '/orders',
    ]) {
      expect(run('POST', p).status).toBe(503);
    }
    expect(run('GET', '/orders').nexted).toBe(true);
  });

  it('metadata classification normalized, download stays full', () => {
    for (const p of [
      '/admin/backups',
      '/admin/backups/',
      '/ADMIN/BACKUPS/STATUS',
      '/admin/backups/restore-history/',
      '//admin/backups/status',
      '/admin/%62ackups/status',
    ]) {
      expect(isBackupMetadataRead('GET', p)).toBe(true);
    }
    for (const [m, p] of [
      ['GET', '/admin/backups/abc/download'],
      ['GET', '/ADMIN/BACKUPS/ABC/DOWNLOAD'],
      ['POST', '/admin/backups/status'],
      ['DELETE', '/admin/backups/abc'],
      ['GET', '/admin/backups/status/extra'],
      ['GET', '/x/admin/backups/status'],
    ] as const) {
      expect(isBackupMetadataRead(m, p)).toBe(false);
    }
  });
});

describe('sec-adv4 P2-2 SSRF rebinding (webhook + offsite pinned)', () => {
  const privateLookup = () =>
    Promise.resolve([{ address: '10.0.0.9', family: 4 }]);
  const mixedLookup = () =>
    Promise.resolve([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);

  it('alert webhook: public-shaped host resolving private = failed, never sent', async () => {
    clearBackupAlertDedupeForTests();
    const cfg = parseBackupAutomationConfig({
      BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
      BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.com/x',
    });
    const r = await dispatchBackupAlert(
      { type: 'backup_failed', dedupeKey: 'adv4-webhook' },
      cfg,
      {
        ownerNotify: () => Promise.resolve(),
        webhookUrl: 'https://hooks.example.com/x',
        lookupFn: privateLookup,
      },
    );
    expect(r.webhook).toBe('failed');
    clearBackupAlertDedupeForTests();
  });

  it('offsite virtual-host bucket subdomain rebinding = destination-invalid', async () => {
    const up = new OffsiteUploader(
      {
        endpoint: 'https://s3.example.com',
        bucket: 'my-bucket',
        region: 'eu',
        accessKeyId: 'k',
        secretAccessKey: 's',
        forcePathStyle: false, // real host = my-bucket.s3.example.com
      },
      fetch,
      () => new Date(),
      { lookupFn: privateLookup },
    );
    await expect(up.deleteObject('a/b.enc')).rejects.toThrow(
      'offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT',
    );
  });

  it('offsite path-style mixed DNS answers (one metadata IP) refused per request', async () => {
    const up = new OffsiteUploader(
      {
        endpoint: 'https://s3.example.com',
        bucket: 'my-bucket',
        region: 'eu',
        accessKeyId: 'k',
        secretAccessKey: 's',
        forcePathStyle: true,
      },
      fetch,
      () => new Date(),
      { lookupFn: mixedLookup },
    );
    await expect(up.listKeys('p/')).rejects.toThrow(
      'offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT',
    );
    // No dnsChecked caching: a second call re-resolves and refuses too.
    await expect(up.deleteObject('a/b.enc')).rejects.toThrow(
      'offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT',
    );
  });
});

// ---- Kashier dispute identity harness (money-adv3 pattern) ----
function cardSvc(seed: Record<string, Row[]> = {}) {
  const repos: Record<string, ReturnType<typeof fakeRepo>> = {
    Order: fakeRepo([]),
    Booking: fakeRepo([]),
    Vendor: fakeRepo([]),
    AdCampaign: fakeRepo(seed.AdCampaign ?? []),
    AdPayment: fakeRepo([]),
    SubscriptionPayment: fakeRepo([]),
    SubscriptionPaymentReceipt: fakeRepo([]),
    CardGatewayRefund: fakeRepo([]),
    CardGatewayDispute: fakeRepo(seed.CardGatewayDispute ?? []),
    RefundRequest: fakeRepo([]),
  };
  const svc = Object.create(CardGatewayService.prototype) as Record<
    string,
    unknown
  >;
  const sessions = fakeRepo(seed.sessions ?? []);
  Object.assign(svc, {
    sessions,
    events: fakeRepo([]),
    audit: fakeRepo([]),
    users: fakeRepo([{ id: 'cust-1', fullName: 'عميل' }]),
    config: fakeRepo([]),
    ds: {
      getRepository: (e: { name: string }) => repos[e.name] ?? fakeRepo([]),
      query: () => Promise.resolve([]),
    },
    people: undefined,
    readSettings: () =>
      Promise.resolve({ enabled: true, provider: 'kashier', mode: 'live' }),
    effectivelyEnabled: () => true,
    storedCredentials: () => ({
      provider: 'kashier',
      apiKey: 'kashier-secret',
    }),
    providerFromEnv: () => 'kashier',
    assertOwner: () => Promise.resolve(undefined),
  });
  return { svc: svc as never as CardGatewayService, repos, sessions };
}
const kashierSign = (data: Record<string, unknown>) => {
  const keys = [
    'amount',
    'currency',
    'merchantOrderId',
    'status',
    'transactionId',
  ];
  return createHmac('sha256', 'kashier-secret')
    .update(
      keys.map((k) => `${k}=${encodeURIComponent(String(data[k]))}`).join('&'),
    )
    .digest('hex');
};
const kashierBody = (data: Row) => ({
  data: {
    ...data,
    signatureKeys: [
      'merchantOrderId',
      'amount',
      'status',
      'transactionId',
      'currency',
    ],
  },
});
const paidSession: Row = {
  id: 'sess-1',
  userId: 'cust-1',
  purpose: 'advertisement',
  referenceId: 'ad-1',
  amountMinor: 10000,
  currency: 'EGP',
  status: 'paid',
  provider: 'kashier',
  providerSessionId: 'sess-1',
  refundedMinor: 0,
  disputedMinor: 0,
  settlementStatus: 'settled',
  metadata: { vendorId: 'v1' },
};

describe('sec-adv4 P2-4 Kashier dispute identity stable across statuses', () => {
  const send = (svc: CardGatewayService, status: string, amount = '100.00') => {
    const data = {
      merchantOrderId: 'sess-1',
      amount,
      status,
      transactionId: 'tx-d1',
      currency: 'EGP',
    };
    return svc.receiveWebhook(kashierBody(data), undefined, kashierSign(data));
  };

  it('CHARGEBACK then CHARGEBACK_LOST = ONE row, closed, reserve released once', async () => {
    const { svc, repos, sessions } = cardSvc({
      sessions: [{ ...paidSession }],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    await send(svc, 'CHARGEBACK');
    expect(repos.CardGatewayDispute.rows).toHaveLength(1);
    expect(repos.CardGatewayDispute.rows[0].status).toBe('open');
    expect(sessions.rows[0].disputedMinor).toBe(10000);
    await send(svc, 'CHARGEBACK_LOST');
    expect(repos.CardGatewayDispute.rows).toHaveLength(1);
    expect(repos.CardGatewayDispute.rows[0].status).toBe('lost');
    expect(sessions.rows[0].disputedMinor).toBe(0);
    expect(sessions.rows[0].refundedMinor).toBe(10000);
  });

  it('CHARGEBACK then CHARGEBACK_WON closes the same row, no refund', async () => {
    const { svc, repos, sessions } = cardSvc({
      sessions: [{ ...paidSession }],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    await send(svc, 'CHARGEBACK');
    await send(svc, 'CHARGEBACK_WON');
    expect(repos.CardGatewayDispute.rows).toHaveLength(1);
    expect(repos.CardGatewayDispute.rows[0].status).toBe('won');
    expect(sessions.rows[0].disputedMinor).toBe(0);
    expect(sessions.rows[0].refundedMinor).toBe(0);
    expect(sessions.rows[0].status).toBe('paid');
  });

  it('legacy per-status open row is adopted and closed, not duplicated', async () => {
    const { svc, repos, sessions } = cardSvc({
      sessions: [{ ...paidSession, status: 'disputed', disputedMinor: 10000 }],
      CardGatewayDispute: [
        {
          id: 'legacy-1',
          checkoutSessionId: 'sess-1',
          provider: 'kashier',
          providerDisputeId: 'tx-d1:CHARGEBACK:10000',
          amountMinor: 10000,
          currency: 'EGP',
          status: 'open',
        },
      ],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    await send(svc, 'CHARGEBACK_WON');
    expect(repos.CardGatewayDispute.rows).toHaveLength(1);
    expect(repos.CardGatewayDispute.rows[0].status).toBe('won');
    expect(sessions.rows[0].disputedMinor).toBe(0);
  });
});
