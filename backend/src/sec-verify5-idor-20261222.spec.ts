// Independent security verification team 5 (2026-12-22) on
// 0bd398d7: server-side IDOR negatives with synthetic rows only.
// A stranger who guesses another user's ids must get 404/403 and
// the victim row must stay byte-identical; owner positive controls
// prove the same paths still work for the rightful owner.
import { PeopleService } from './people/people.module';
import { CommerceService } from './commerce/commerce.module';

type Row = Record<string, unknown> & { id?: string };

function fakeRepo(rows: Row[] = []) {
  const match = (r: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => r[k] === v);
  return {
    rows,
    findOne: (o: { where?: Row } = {}) =>
      Promise.resolve(rows.find((r) => match(r, o.where)) ?? null),
    find: (o: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, o.where))),
    count: (o: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, o.where)).length),
    create: (x: Row) => ({ ...x }),
    save: (x: Row) => {
      const i = rows.findIndex((y) => y.id === x.id);
      if (i >= 0) rows[i] = x;
      else rows.push(x);
      return Promise.resolve(x);
    },
    update: (where: Row, patch: Row) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, where)) {
          Object.assign(r, patch);
          affected++;
        }
      return Promise.resolve({ affected });
    },
    delete: (where: Row) => {
      const kept = rows.filter((r) => !match(r, where));
      const affected = rows.length - kept.length;
      rows.length = 0;
      rows.push(...kept);
      return Promise.resolve({ affected });
    },
    remove: (x: Row) => {
      const i = rows.findIndex((y) => y.id === x.id);
      if (i >= 0) rows.splice(i, 1);
      return Promise.resolve(x);
    },
  };
}

const VICTIM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STRANGER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOTIF_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ADDR_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORDER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VENDOR_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

function peopleSvc() {
  const notifications = fakeRepo([
    { id: NOTIF_ID, userId: VICTIM, isRead: false, title: 'secret' },
  ]);
  const addresses = fakeRepo([
    { id: ADDR_ID, userId: VICTIM, street: 'victim street', isDefault: true },
  ]);
  const users = fakeRepo([
    { id: VICTIM, role: 'customer' },
    { id: STRANGER, role: 'customer' },
  ]);
  const svc = Object.assign(Object.create(PeopleService.prototype), {
    notifications,
    addresses,
    users,
  }) as PeopleService;
  return { svc, notifications, addresses };
}

describe('sec-verify5 IDOR negatives', () => {
  it('stranger cannot mark-read or delete another user notification', async () => {
    const { svc, notifications } = peopleSvc();
    await expect(svc.markRead(STRANGER, NOTIF_ID)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      svc.deleteNotification(STRANGER, NOTIF_ID),
    ).rejects.toMatchObject({ status: 404 });
    expect(notifications.rows).toEqual([
      { id: NOTIF_ID, userId: VICTIM, isRead: false, title: 'secret' },
    ]);
    // owner positive control
    const own = await svc.markRead(VICTIM, NOTIF_ID);
    expect(own.isRead).toBe(true);
  });

  it('stranger cannot delete another user address (404, row intact)', async () => {
    const { svc, addresses } = peopleSvc();
    await expect(
      svc.deleteAddress({ id: STRANGER, role: 'customer' } as never, ADDR_ID),
    ).rejects.toMatchObject({ status: 404 });
    expect(addresses.rows).toHaveLength(1);
    expect(addresses.rows[0].street).toBe('victim street');
  });

  it('stranger customer cannot read another customer order', async () => {
    const orders = fakeRepo([
      {
        id: ORDER_ID,
        userId: VICTIM,
        vendorId: VENDOR_ID,
        status: 'pending',
        items: [],
        history: [],
      },
    ]);
    const empty = fakeRepo([]);
    const svc = Object.assign(Object.create(CommerceService.prototype), {
      orders,
      vendors: fakeRepo([{ id: VENDOR_ID, ownerId: 'vendor-owner' }]),
      ds: { getRepository: () => empty },
    }) as CommerceService;
    await expect(
      svc.getOrder(ORDER_ID, { id: STRANGER, role: 'customer' } as never),
    ).rejects.toMatchObject({ status: 403 });
    // non-UUID id is a clean 404, never a 500
    await expect(
      svc.getOrder('not-a-uuid', { id: STRANGER, role: 'customer' } as never),
    ).rejects.toMatchObject({ status: 404 });
  });
});
