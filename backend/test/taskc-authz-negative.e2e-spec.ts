// Task C (2026-12-14, candidate 872c6a3): authorization NEGATIVE tests
// for every role — guest / customer / vendor / vendor employee /
// courier / delivery-company / platform employee / owner.
// Cross-tenant access+modify denial, especially salaries (company
// expenses, category «رواتب الموظفين»), budgets, refunds, reports and
// permissions; an employee can never grant permissions; owner-only
// controls stay owner-only even for a broadly-granted platform
// employee; and a delegated employee can never decide his OWN money
// (commission rate / mark-paid / recruiter / escalation delegate /
// own refund / report on his own activity / own vendor terms / own
// courier status / own password via the admin reset path).
// Real HTTP against $API_BASE with a fresh seeded synthetic DB.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  couriers: ApiRow[];
  customer: ApiRow;
  doctor: ApiRow;
  employee: ApiRow;
  employeeId: string;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  length: number;
  name: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  phone: string;
  product: ApiRow;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  tempPassword: string;
  token: string;
  total: number;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const text = await res.text();
  let body: ApiRow | string;
  try {
    body = JSON.parse(text) as ApiRow;
  } catch {
    body = text;
  }
  return { status: res.status, body: body as ApiRow };
}
const freshPhone = () =>
  `015${String(20000000 + Math.floor(Math.random() * 70000000))}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshCustomer(name: string): Promise<ApiRow> {
  name = lettersOnlyName(name);
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: r.body.id,
    phone,
    token: v.body.token,
    name,
  } as ApiRow;
}
const ALL_TEAM_PERMS = [
  'vendors.create',
  'resources.create',
  'orders.create',
  'orders.view',
  'orders.confirm_payment',
  'orders.update_status',
  'orders.cancel',
  'bookings.create',
  'bookings.view',
  'bookings.confirm_payment',
  'bookings.cancel',
  'bookings.reschedule',
  'payments.view',
  'products.view',
  'products.create',
  'products.update',
  'products.delete',
  'vendors.view',
  'vendors.update_own',
  'categories.view',
  'addresses.manage',
  'notifications.view',
  'deliveries.view',
  'deliveries.assign',
  'deliveries.accept',
  'deliveries.update_status',
  'subscriptions.view',
  'badges.view',
  'tickets.create',
  'tickets.view',
  'vendor_team.manage',
  'ads.create',
  'ads.view',
  'myorders.view',
  'service_requests.create',
  'service_requests.view',
  'service_requests.manage',
  'hall-pricing.view',
  'hall-pricing.manage',
  'viewing.create',
  'viewing.view',
  'viewing.manage',
  'jobs.create',
  'jobs.apply',
  'seekers.create',
  'refunds.view',
  'refunds.cash_proof',
  'wallet.view',
];

describe('taskc-authz-negative (all roles, cross-tenant)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  const tag = `${Date.now()}`;
  let vAuser: ApiRow, vA: ApiRow, vBuser: ApiRow, vB: ApiRow, empA: ApiRow;
  let compUser: ApiRow,
    comp: ApiRow,
    courier: ApiRow,
    customer: ApiRow,
    customer2: ApiRow;
  let platEmp: ApiRow,
    salaryCatId = '',
    expenseId = '',
    budgetId = '';
  let order: ApiRow, refund: ApiRow, product: ApiRow, courierRow: ApiRow;
  const actors = () =>
    ({
      guest: undefined,
      customer: customer.token,
      customer2: customer2.token,
      vendorA: vAuser.token,
      vendorB: vBuser.token,
      empA: empA.token,
      company: compUser.token,
      courier: courier.token,
    }) as Record<string, string | undefined>;
  const denied = async (
    method: string,
    path: string,
    payload?: unknown,
    names = Object.keys(actors()),
  ) => {
    for (const name of names) {
      const r = await req(method, path, String(actors()[name]), payload);
      expect([401, 403]).toContain(r.status);
    }
  };

  async function makeVendor(owner: ApiRow, slug: string, name: string) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    return join.body;
  }
  async function inviteAccept(
    owner: ApiRow,
    vendorId: string,
    emp: ApiRow,
    permissions: string[],
    role = 'staff',
  ) {
    const inv = await req(
      'POST',
      `/vendors/${vendorId}/team-invitations`,
      owner.token,
      { name: emp.name, phone: emp.phone, role, permissions },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    return inv.body;
  }
  let seq = 0;
  async function makeStaff(perms: string[]): Promise<ApiRow> {
    const phone = freshPhone();
    const created = await req('POST', '/admin/employees/with-user', admin, {
      phone,
      fullName: 'موظف منصة اختبار صلاحيات',
      jobTitle: 'موظف اختبار',
    });
    expect(created.status).toBe(201);
    const userId = created.body.employee.userId ?? created.body.userId;
    const role = await req('POST', '/admin/roles', admin, {
      name: `taskc-${Date.now()}-${seq++}`,
      description: 'taskc probe',
      permissions: perms,
    });
    expect([200, 201]).toContain(role.status);
    expect([200, 201]).toContain(
      (
        await req('POST', `/admin/users/${userId}/assign-role`, admin, {
          customRoleId: role.body.id,
        })
      ).status,
    );
    const login = await req('POST', '/auth/login', undefined, {
      phone,
      password: created.body.tempPassword,
    });
    expect([200, 201]).toContain(login.status);
    await req('POST', '/auth/change-password', login.body.token, {
      currentPassword: created.body.tempPassword,
      newPassword: 'TestPass2026!',
    });
    const re = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(re.status);
    return {
      id: userId,
      employeeId: created.body.employee.id,
      phone,
      token: re.body.token,
    } as ApiRow;
  }
  async function grantRole(userId: string, perms: string[]) {
    const role = await req('POST', '/admin/roles', admin, {
      name: `taskc-g-${Date.now()}-${seq++}`,
      description: 'taskc grant',
      permissions: perms,
    });
    expect([200, 201]).toContain(role.status);
    expect([200, 201]).toContain(
      (
        await req('POST', `/admin/users/${userId}/assign-role`, admin, {
          customRoleId: role.body.id,
        })
      ).status,
    );
  }

  beforeAll(async () => {
    admin = await ownerToken();
    for (const c of asRows((await req('GET', '/categories', admin)).body))
      cats[c.slug] = c.id;
    vAuser = await freshCustomer('صاحب نشاط ألف صلاحيات');
    vA = await makeVendor(vAuser, 'pharmacies', `صيدلية ألف ${tag}`);
    vBuser = await freshCustomer('صاحب نشاط باء صلاحيات');
    vB = await makeVendor(vBuser, 'pharmacies', `صيدلية باء ${tag}`);
    empA = await freshCustomer('موظف نشاط ألف صلاحيات');
    await inviteAccept(vAuser, vA.id, empA, ALL_TEAM_PERMS);
    compUser = await freshCustomer('صاحب شركة توصيل صلاحيات');
    comp = await makeVendor(compUser, 'transport', `شركة توصيل ${tag}`);
    courier = await freshCustomer('مندوب شركة توصيل صلاحيات');
    await inviteAccept(compUser, comp.id, courier, ALL_TEAM_PERMS, 'courier');
    customer = await freshCustomer('عميل عادي صلاحيات');
    customer2 = await freshCustomer('عميل ثان صلاحيات');
    platEmp = await makeStaff([
      'admin.users',
      'admin.roles',
      'admin.reports',
      'admin.config',
      'admin.audit',
      'employees.manage',
      'vendors.manage',
      'vendors.approve',
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
      'employee_commissions.view',
      'employee_commissions.manage',
      'refunds.view',
      'refunds.execute',
      'subscriptions.manage',
      'user_reports.view',
      'user_reports.manage',
      'orders.view',
      'deliveries.view',
      'couriers.approve',
      'couriers.manage',
    ]);
    // Salary expense + salary budget (owner-seeded sensitive objects).
    const expCats = await req('GET', '/finance/expense-categories', admin);
    salaryCatId = mustRow(
      asRows(asRows(expCats.body)).find((c) =>
        String(c.name).includes('رواتب'),
      ),
    ).id;
    expect(salaryCatId).toBeTruthy();
    const today = new Date().toISOString().slice(0, 10);
    const exp = await req('POST', '/finance/expenses', admin, {
      date: today,
      label: 'راتب سري اختبار',
      amount: 7777,
      categoryId: salaryCatId,
    });
    expect(exp.status).toBe(201);
    expenseId = exp.body.id;
    const budMonth = `${2030 + Math.floor(Math.random() * 60)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, '0')}`;
    const bud = await req('POST', '/finance/budgets', admin, {
      categoryId: salaryCatId,
      month: budMonth,
      amount: 9999,
    });
    expect([200, 201]).toContain(bud.status);
    budgetId = bud.body.id;
    // Real paid order on vendor B + approved refund (vendor cancels).
    const pay = await req(
      'PATCH',
      `/vendors/${vB.id}/payment-details`,
      vBuser.token,
      {
        paymentDetails: {
          instapay: 'taskc@instapay',
          instapayName: 'محمد أحمد علي حسن',
        },
        enabledPaymentMethods: ['instapay'],
      },
    );
    expect(pay.status).toBe(200);
    const prod = await req('POST', `/vendors/${vB.id}/products`, vBuser.token, {
      nameAr: 'منتج سري باء',
      description: 'وصف منتج سري',
      categoryId: cats['pharmacies'],
      price: 123,
      stock: 10,
    });
    expect(prod.status).toBe(201);
    product = prod.body;
    const ord = await req('POST', '/orders', customer.token, {
      vendorId: vB.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(ord.status);
    order = ord.body;
    expect([200, 201]).toContain(
      (
        await req('POST', `/orders/${order.id}/receipt`, customer.token, {
          method: 'instapay',
          receiptNumber: `TC-${tag}`,
          amount: Number(order.onlinePayableTotal ?? order.total),
        })
      ).status,
    );
    expect([200, 201]).toContain(
      (
        await req(
          'POST',
          `/orders/${order.id}/confirm-receipt`,
          vBuser.token,
          {},
        )
      ).status,
    );
    expect([200, 201]).toContain(
      (
        await req('POST', `/orders/${order.id}/cancel`, vBuser.token, {
          reason: 'اختبار إلغاء',
        })
      ).status,
    );
    const mine = await req('GET', '/refunds/mine', customer.token);
    refund = mustRow(
      (Array.isArray(mine.body)
        ? asRows(mine.body)
        : mine.body.items || []
      ).find((r: ApiRow) => r.orderId === order.id),
    );
    expect(refund?.id).toBeTruthy();
    const compView = await req(
      'GET',
      `/vendors/${comp.id}/delivery-company`,
      compUser.token,
    );
    courierRow = mustRow(
      compView.body.couriers.find((c) => c.userId === courier.id),
    );
    expect(courierRow?.id).toBeTruthy();
  });

  it('salaries/budgets/company finance: every non-owner role denied, no salary leak', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await denied('GET', '/finance/expenses');
    await denied('POST', '/finance/expenses', {
      date: today,
      label: 'راتب اختراق',
      amount: 1,
      categoryId: salaryCatId,
    });
    await denied('PATCH', `/finance/expenses/${expenseId}`, { amount: 1 });
    await denied('DELETE', `/finance/expenses/${expenseId}`);
    await denied('GET', '/finance/expense-categories');
    await denied('GET', '/finance/budget-comparison');
    await denied('GET', '/finance/budget-alerts');
    await denied('POST', '/finance/budgets', {
      categoryId: salaryCatId,
      month: today.slice(0, 7),
      amount: 1,
    });
    await denied('PATCH', `/finance/budgets/${budgetId}`, { amount: 1 });
    await denied('DELETE', `/finance/budgets/${budgetId}`);
    await denied('POST', '/finance/budgets/copy', {
      fromMonth: today.slice(0, 7),
      toMonth: '2027-01',
    });
    await denied('GET', '/finance/costs');
    await denied('POST', '/finance/costs', {
      date: today,
      label: 'اختراق تكلفة',
      amount: 1,
    });
    await denied('GET', '/finance/compare');
    await denied('GET', '/finance/cashflow');
    await denied('GET', '/finance/export/costs.csv');
    await denied('POST', '/finance/receivables/check', {});
    await denied('POST', '/finance/budget-alerts/check', {});
    // Scoped finance reads must not contain the salary row or B's order
    // for anyone but B / the customer / owner / granted staff.
    for (const name of [
      'guest',
      'customer2',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]) {
      for (const p of [
        '/finance/report',
        '/finance/ledger',
        '/finance/receivables',
        '/finance/approvals',
        '/finance/export/report.csv',
        '/finance/export/ledger.csv',
      ]) {
        const r = await req('GET', String(p), String(actors()[name]));
        expect(JSON.stringify(r.body)).not.toContain('راتب سري');
        expect(JSON.stringify(r.body)).not.toContain(order.orderNumber);
      }
    }
    // Person-filter cross-tenant: vendor A / employee / company / courier
    // asking for vendor B's finance report or account is refused.
    await denied(
      'GET',
      `/finance/report?personType=vendor&personId=${vB.id}`,
      undefined,
      ['vendorA', 'empA', 'company', 'courier'],
    );
    await denied(
      'GET',
      `/finance/vendor-account?vendorId=${vB.id}`,
      undefined,
      ['customer', 'vendorA', 'empA', 'company', 'courier'],
    );
  });

  it('reports/admin surfaces denied to every non-staff role', async () => {
    await denied('GET', '/admin/reports/revenue');
    await denied('GET', '/admin/reports/dues');
    await denied('GET', '/admin/reports/bookings-counts');
    await denied('GET', '/admin/reports/bookings-counts.csv');
    await denied('GET', '/admin/reports/dashboard-counters');
    await denied('GET', '/admin/employees');
    await denied('GET', `/admin/employees/${platEmp.employeeId}`);
    await denied('GET', '/admin/employee-commissions');
    await denied('GET', '/admin/users');
    await denied('GET', '/admin/config');
    await denied('GET', '/admin/audit-log');
    await denied('GET', '/reports');
    await denied('GET', '/subscriptions/owner-wallet');
    await denied('GET', '/subscriptions/admin/payments');
    await denied('GET', '/subscriptions/admin/dues');
    await denied('GET', '/settlements');
    await denied('GET', '/admin/delivery-companies');
    await denied('GET', '/couriers');
    // Cross-tenant subscription of vendor B.
    await denied('GET', `/subscriptions/vendor/${vB.id}`, undefined, [
      'guest',
      'customer',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]);
    await denied(
      'GET',
      `/subscriptions/vendor/${vB.id}/commission`,
      undefined,
      ['guest', 'customer', 'vendorA', 'empA', 'company', 'courier'],
    );
    await denied('GET', `/subscriptions/vendor/${vB.id}/receipts`, undefined, [
      'guest',
      'customer',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]);
    const batch = await req(
      'GET',
      `/subscriptions/batch?vendorIds=${vB.id}`,
      vAuser.token,
    );
    expect(JSON.stringify(batch.body)).not.toContain(vB.id);
  });

  it('cross-tenant order/refund/product/vendor/courier access+modify denied', async () => {
    const cross = [
      'guest',
      'customer2',
      'vendorA',
      'empA',
      'company',
      'courier',
    ];
    await denied('GET', `/orders/${order.id}`, undefined, cross);
    await denied('GET', `/refunds/${refund.id}`, undefined, cross);
    await denied('POST', `/refunds/${refund.id}/confirm-received`, {}, cross);
    await denied(
      'POST',
      `/refunds/${refund.id}/dispute-not-received`,
      { reason: 'x' },
      cross,
    );
    // Refund execution is platform-delegated only: vendor/customer/employee cannot.
    await denied('POST', `/refunds/${refund.id}/approve`, {});
    await denied('POST', `/refunds/${refund.id}/reject`, { reason: 'x' });
    await denied('DELETE', `/refunds/${refund.id}`);
    await denied('GET', `/refunds/settlement/${vB.id}`, undefined, [
      'guest',
      'customer',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]);
    const listA = await req('GET', `/refunds?vendorId=${vB.id}`, vAuser.token);
    expect(JSON.stringify(listA.body)).not.toContain(refund.id);
    await denied('PATCH', `/products/${product.id}`, { price: 1 }, [
      'guest',
      'customer',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]);
    await denied('PATCH', `/vendors/${vB.id}`, { nameAr: 'اسم مخترق' }, [
      'guest',
      'customer',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]);
    await denied('PATCH', `/vendors/${vB.id}/terms`, {
      revenueModel: 'commission',
      commissionPercent: 99,
    });
    await denied('PATCH', `/vendors/${vB.id}/active`, { active: false });
    await denied('GET', `/vendors/${vB.id}/team`, undefined, [
      'guest',
      'customer',
      'vendorA',
      'empA',
      'company',
      'courier',
    ]);
    await denied('GET', `/vendors/${comp.id}/delivery-company`, undefined, [
      'guest',
      'customer',
      'vendorA',
      'vendorB',
      'empA',
      'courier',
    ]);
    await denied('GET', `/couriers/${courierRow.id}/statement`, undefined, [
      'guest',
      'customer',
      'vendorA',
      'vendorB',
      'empA',
    ]);
    await denied('PATCH', `/couriers/${courierRow.id}/suspend`, {});
    await denied('DELETE', `/couriers/${courierRow.id}`);
  });

  it('employee can never grant permissions (vendor, company, platform)', async () => {
    const candidate = await freshCustomer('مرشح منح صلاحيات');
    expect(
      (
        await req('POST', `/vendors/${vA.id}/team-invitations`, empA.token, {
          name: candidate.name,
          phone: candidate.phone,
          role: 'staff',
          permissions: ['orders.view'],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/vendors/${comp.id}/delivery-company/couriers`,
          courier.token,
          {
            name: candidate.name,
            phone: candidate.phone,
            permissions: ['orders.view'],
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${comp.id}/delivery-company/couriers/${courierRow.id}/permissions`,
          courier.token,
          { permissions: ALL_TEAM_PERMS },
        )
      ).status,
    ).toBe(403);
    // Broadly-granted platform employee still cannot create/assign roles.
    expect(
      (
        await req('POST', '/admin/roles', platEmp.token, {
          name: `evil-${tag}`,
          permissions: ['*'],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/admin/users/${customer.id}/assign-role`,
          platEmp.token,
          { customRoleId: platEmp.employeeId },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/vendors/${vA.id}/team-invitations`, platEmp.token, {
          name: candidate.name,
          phone: candidate.phone,
          role: 'staff',
          permissions: ['orders.view'],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/vendors/${vA.id}/team-invitations`, admin, {
          name: candidate.name,
          phone: candidate.phone,
          role: 'staff',
          permissions: ['orders.view'],
        })
      ).status,
    ).toBe(403);
  });

  it('owner-only controls stay owner-only for broadly-granted staff', async () => {
    expect(
      (await req('GET', '/admin/backups/status', platEmp.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', '/admin/reset-preview', platEmp.token)).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/refunds/${refund.id}`, platEmp.token)).status,
    ).toBe(403);
    const fake = '00000000-0000-4000-8000-000000000001';
    expect(
      (await req('DELETE', `/settlements/${fake}`, platEmp.token)).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/receipts/${fake}`, platEmp.token)).status,
    ).toBe(403);
    expect((await req('GET', '/admin/backups/status', admin)).status).toBe(200);
  });

  it('delegated employee cannot decide his OWN money/status (self-dealing)', async () => {
    // Commission rate / mark-paid / recruiter / escalation delegate: self.
    expect(
      (
        await req(
          'PATCH',
          `/admin/employees/${platEmp.employeeId}/commission-rate`,
          platEmp.token,
          { ratePercent: 99 },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/admin/employee-commissions/${platEmp.employeeId}/mark-paid`,
          platEmp.token,
          { from: '2027-03-01', to: '2027-03-31' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req('PATCH', `/admin/vendors/${vB.id}/recruiter`, platEmp.token, {
          employeeId: platEmp.employeeId,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          '/subscriptions/admin/commission-escalation-delegate',
          platEmp.token,
          { userId: platEmp.id },
        )
      ).status,
    ).toBe(403);
    // Admin password reset of SELF bypasses current-password: refused.
    expect(
      (
        await req(
          'POST',
          `/admin/users/${platEmp.id}/reset-password`,
          platEmp.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/admin/employees/${platEmp.employeeId}/temp-password`,
          platEmp.token,
          {},
        )
      ).status,
    ).toBe(403);
    // Delegation to OTHERS still works (owner sets platEmp rate; platEmp
    // reads his own rate).
    expect([200, 201]).toContain(
      (
        await req(
          'PATCH',
          `/admin/employees/${platEmp.employeeId}/commission-rate`,
          admin,
          { ratePercent: 2 },
        )
      ).status,
    );
    expect(
      (
        await req(
          'GET',
          `/admin/employees/${platEmp.employeeId}/commission-rate`,
          platEmp.token,
        )
      ).status,
    ).toBe(200);
  });

  it('vendor-owner granted staff role cannot decide own report/terms/refund', async () => {
    await grantRole(vAuser.id, [
      'user_reports.manage',
      'user_reports.view',
      'subscriptions.manage',
      'vendors.manage',
      'refunds.execute',
      'refunds.view',
      'refunds.create',
      'orders.create',
      'orders.view',
    ]);
    const rep = await req('POST', '/reports', customer.token, {
      kind: 'content',
      targetId: vA.id,
      reason: 'بلاغ اختبار ذاتي',
    });
    expect(rep.status).toBe(201);
    expect(
      (
        await req('POST', `/reports/${rep.body.id}/action`, vAuser.token, {
          action: 'dismiss',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('PATCH', `/vendors/${vA.id}/terms`, vAuser.token, {
          revenueModel: 'subscription',
          amountMonthly: 0,
        })
      ).status,
    ).toBe(403);
    // Own refund: vAuser buys from B, paid, then requests refund; he
    // must not approve it himself with refunds.execute.
    const prod2 = await req(
      'POST',
      `/vendors/${vB.id}/products`,
      vBuser.token,
      {
        nameAr: 'منتج ذاتي',
        description: 'وصف',
        categoryId: cats['pharmacies'],
        price: 50,
        stock: 5,
      },
    );
    expect(prod2.status).toBe(201);
    const o2 = await req('POST', '/orders', vAuser.token, {
      vendorId: vB.id,
      items: [{ productId: prod2.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o2.status);
    await req('POST', `/orders/${o2.body.id}/receipt`, vAuser.token, {
      method: 'instapay',
      receiptNumber: `SELF-${tag}`,
      amount: Number(o2.body.onlinePayableTotal ?? o2.body.total),
    });
    await req(
      'POST',
      `/orders/${o2.body.id}/confirm-receipt`,
      vBuser.token,
      {},
    );
    const rf = await req('POST', '/refunds', vAuser.token, {
      orderId: o2.body.id,
      reason: 'استرداد ذاتي',
    });
    if (![200, 201].includes(rf.status))
      throw new Error(`refund create ${rf.status} ${JSON.stringify(rf.body)}`);
    expect(
      (await req('POST', `/refunds/${rf.body.id}/approve`, vAuser.token, {}))
        .status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/refunds/${rf.body.id}/reject`, vAuser.token, {
          reason: 'x',
        })
      ).status,
    ).toBe(403);
  });

  it('courier granted approver role cannot change own courier status', async () => {
    await grantRole(courier.id, ['couriers.approve', 'couriers.manage']);
    expect(
      (
        await req(
          'PATCH',
          `/couriers/${courierRow.id}/suspend`,
          courier.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/couriers/${courierRow.id}/approve`,
          courier.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/couriers/${courierRow.id}`, courier.token)).status,
    ).toBe(403);
  });
});
