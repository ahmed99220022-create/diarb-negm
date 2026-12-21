// Shared status engine (ChatGPT plan, Ahmed-approved 2026-12-15).
//
// Every domain keeps its OWN stored vocabulary and its OWN server
// transition map (order-workflow.ts, SERVICE_REQUEST_TRANSITIONS,
// courier stages accept→received→on_way→delivered, booking rules) —
// those are settled product rules and are NOT replaced here. This
// module is the one shared translation layer on top: each domain
// status maps to exactly one canonical state so reports, timelines,
// notifications and future global clients read one vocabulary:
//
//   Draft → Pending → Confirmed → Assigned → In progress → On hold
//   → Awaiting review → Completed / Cancelled / Rejected / Disputed
//
// Pure helpers, no imports (unit suite cannot import Nest/TypeORM).
// Coverage P2-7 honesty: this is a translation layer + a legality
// FLOOR (domainTransitionPlausible, wired into jobs application
// status and ops ticket status) — it does NOT replace any domain
// transition map, and no report reads it yet. Seeker profiles and
// news items carry no stored status column, so they have no domain
// map here rather than an invented vocabulary.
// An unknown status maps to null — never guessed into a state that
// could hide a real row from a report.

export type CanonicalStatus =
  | 'draft'
  | 'pending'
  | 'confirmed'
  | 'assigned'
  | 'in_progress'
  | 'on_hold'
  | 'awaiting_review'
  | 'completed'
  | 'cancelled'
  | 'rejected'
  | 'disputed'
  | 'no_show'
  | 'terminated';

export const CANONICAL_STATUSES: readonly CanonicalStatus[] = [
  'draft',
  'pending',
  'confirmed',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_review',
  'completed',
  'cancelled',
  'rejected',
  'disputed',
  'no_show',
  'terminated',
];

export const CANONICAL_LABEL_AR: Readonly<Record<CanonicalStatus, string>> = {
  draft: 'مسودة',
  pending: 'قيد الانتظار',
  confirmed: 'مؤكد',
  assigned: 'مُسند',
  in_progress: 'قيد التنفيذ',
  on_hold: 'موقوف مؤقتًا',
  awaiting_review: 'بانتظار المراجعة',
  completed: 'مكتمل',
  cancelled: 'ملغي',
  rejected: 'مرفوض',
  disputed: 'متنازع عليه',
  no_show: 'لم يحضر',
  terminated: 'منتهية خدمته',
};

/** Canonical forward moves. Terminal: completed/cancelled/rejected.
 *  Disputed is reachable from any live money-bearing state and
 *  resolves to completed (settled for the claimant side that keeps
 *  the operation) or cancelled (undone) — the DOMAIN map still
 *  decides whether the concrete move is legal; this only stops
 *  nonsense like completed→pending at the shared layer. */
export const CANONICAL_TRANSITIONS: Readonly<
  Record<CanonicalStatus, readonly CanonicalStatus[]>
> = {
  draft: ['draft', 'pending', 'cancelled'],
  pending: [
    'pending',
    'confirmed',
    'assigned',
    'in_progress',
    'awaiting_review',
    'on_hold',
    'cancelled',
    'rejected',
    'disputed',
  ],
  confirmed: [
    'confirmed',
    'assigned',
    'in_progress',
    'on_hold',
    'awaiting_review',
    'completed',
    'cancelled',
    'disputed',
    'no_show',
  ],
  assigned: [
    'assigned',
    'in_progress',
    'on_hold',
    'awaiting_review',
    'completed',
    'cancelled',
    'disputed',
  ],
  in_progress: [
    'in_progress',
    'assigned',
    'on_hold',
    'awaiting_review',
    'completed',
    'cancelled',
    'disputed',
  ],
  on_hold: [
    'on_hold',
    'pending',
    'confirmed',
    'in_progress',
    'awaiting_review',
    'cancelled',
    'rejected',
    'disputed',
  ],
  awaiting_review: [
    'awaiting_review',
    'confirmed',
    'in_progress',
    'completed',
    'cancelled',
    'rejected',
    'disputed',
  ],
  completed: ['completed', 'disputed'],
  cancelled: ['cancelled'],
  rejected: ['rejected'],
  no_show: ['no_show', 'disputed'],
  terminated: ['terminated'],
  disputed: ['disputed', 'awaiting_review', 'completed', 'cancelled'],
};

export function canonicalTransitionAllowed(
  from: CanonicalStatus,
  to: CanonicalStatus,
): boolean {
  return (CANONICAL_TRANSITIONS[from] ?? []).includes(to);
}
export function isCanonicalTerminal(s: CanonicalStatus): boolean {
  return (
    s === 'cancelled' ||
    s === 'rejected' ||
    s === 'no_show' ||
    s === 'terminated'
  );
}
/** Completed is final for work but a dispute may still open on it. */
export function isCanonicalFinal(s: CanonicalStatus): boolean {
  return isCanonicalTerminal(s) || s === 'completed';
}

export type StatusDomain =
  | 'order'
  | 'booking'
  | 'delivery'
  | 'service_request'
  | 'refund'
  | 'ticket'
  | 'task'
  | 'viewing'
  | 'vendor'
  | 'courier'
  | 'ad'
  | 'invitation'
  | 'team_member'
  | 'employee'
  | 'subscription'
  | 'verification_document'
  | 'quote'
  | 'job_application'
  | 'payment';

/** Domain status → canonical. Vocabularies copied from entities.ts
 *  types; a spec pins every listed value so a new domain status
 *  added without a mapping fails loudly instead of vanishing. */
export const DOMAIN_STATUS_MAP: Readonly<
  Record<StatusDomain, Readonly<Record<string, CanonicalStatus>>>
> = {
  order: {
    awaiting_payment_confirmation: 'awaiting_review',
    new: 'pending',
    confirmed: 'confirmed',
    preparing: 'in_progress',
    with_courier: 'assigned',
    on_way: 'in_progress',
    delivered: 'completed',
    cancelled: 'cancelled',
  },
  booking: {
    awaiting_payment_confirmation: 'awaiting_review',
    confirmed: 'confirmed',
    completed: 'completed',
    no_show: 'no_show',
    cancelled: 'cancelled',
  },
  // Courier stages are settled: accept → received(picked_up) →
  // on_way → delivered. Mapping only; order never changes here.
  delivery: {
    pending: 'pending',
    accepted: 'assigned',
    picked_up: 'in_progress',
    on_way: 'in_progress',
    delivered: 'completed',
    cancelled: 'cancelled',
  },
  service_request: {
    open: 'pending',
    accepted: 'confirmed',
    assigned: 'assigned',
    confirmed: 'confirmed',
    done: 'completed',
    cancelled: 'cancelled',
  },
  refund: {
    pending: 'pending',
    approved: 'confirmed',
    rejected: 'rejected',
    cash_pending_admin: 'awaiting_review',
    settled_cash: 'completed',
    settled_wallet: 'completed',
    settled_customer: 'completed',
    disputed: 'disputed',
  },
  ticket: {
    new: 'pending',
    under_review: 'awaiting_review',
    in_progress: 'in_progress',
    waiting_customer: 'on_hold',
    resolved: 'completed',
    closed: 'cancelled',
  },
  task: {
    open: 'pending',
    in_progress: 'in_progress',
    blocked: 'on_hold',
    done: 'completed',
    cancelled: 'cancelled',
  },
  viewing: {
    pending: 'pending',
    confirmed: 'confirmed',
    cancelled: 'cancelled',
    rejected: 'rejected',
  },
  vendor: {
    pending: 'awaiting_review',
    approved: 'confirmed',
    rejected: 'rejected',
    suspended: 'on_hold',
  },
  courier: {
    pending_approval: 'awaiting_review',
    approved: 'confirmed',
    rejected: 'rejected',
    suspended: 'on_hold',
  },
  ad: {
    pending: 'awaiting_review',
    approved: 'confirmed',
    rejected: 'rejected',
    stopped: 'on_hold',
    banned: 'rejected',
  },
  invitation: {
    pending: 'pending',
    accepted: 'confirmed',
    rejected: 'rejected',
    cancelled: 'cancelled',
  },
  team_member: {
    active: 'confirmed',
    inactive: 'on_hold',
  },
  employee: {
    active: 'confirmed',
    suspended: 'on_hold',
    on_leave: 'on_hold',
    terminated: 'terminated',
  },
  subscription: {
    active: 'confirmed',
    grace: 'on_hold',
    past_due: 'awaiting_review',
    suspended: 'on_hold',
    cancelled: 'cancelled',
  },
  verification_document: {
    pending: 'awaiting_review',
    approved: 'confirmed',
    rejected: 'rejected',
  },
  quote: {
    open: 'pending',
    chosen: 'confirmed',
    withdrawn: 'cancelled',
  },
  job_application: {
    review: 'awaiting_review',
    accepted: 'confirmed',
    rejected: 'rejected',
  },
  payment: {
    awaiting_payment_confirmation: 'awaiting_review',
    receipt_submitted: 'awaiting_review',
    paid: 'completed',
    partially_paid: 'in_progress',
    pending_cod: 'pending',
    refunded: 'cancelled',
    unpaid: 'pending',
    verified: 'completed',
  },
};

export function canonicalStatus(
  domain: StatusDomain,
  status: string | null | undefined,
): CanonicalStatus | null {
  if (!status) return null;
  return DOMAIN_STATUS_MAP[domain]?.[status] ?? null;
}

/** Shared-layer legality of a concrete domain move: both ends must
 *  be known AND the canonical move must be legal. This is a floor,
 *  never a substitute for the domain's own transition map (the
 *  order map, for example, is stricter). */
export function domainTransitionPlausible(
  domain: StatusDomain,
  from: string,
  to: string,
): { ok: boolean; reasonAr?: string } {
  const cf = canonicalStatus(domain, from);
  const ct = canonicalStatus(domain, to);
  if (!cf || !ct)
    return {
      ok: false,
      reasonAr: 'حالة غير معروفة — ماينفعش ننقل منها أو ليها',
    };
  if (!canonicalTransitionAllowed(cf, ct)) {
    return {
      ok: false,
      reasonAr: `ماينفعش ننقل من «${CANONICAL_LABEL_AR[cf]}» إلى «${CANONICAL_LABEL_AR[ct]}»`,
    };
  }
  return { ok: true };
}

// ----------------------------------------------------------------
// Employee lifecycle (ChatGPT plan):
//   Invited → Pending verification → Active
//     → Suspended / On leave / Terminated
// Stored today across three rows: VendorTeamInvitation (invited),
// VendorTeamMember active/inactive, Employee.accountStatus
// active/suspended/on_leave/terminated. Terminated is TERMINAL:
// a re-hire is a new invitation/record with explicit role
// assignment, never a silent flip back to active (the terminate
// path already revokes the custom role on that understanding).
// ----------------------------------------------------------------

export type EmployeeLifecycle =
  | 'invited'
  | 'pending_verification'
  | 'active'
  | 'suspended'
  | 'on_leave'
  | 'terminated';

export const EMPLOYEE_LIFECYCLE_LABEL_AR: Readonly<
  Record<EmployeeLifecycle, string>
> = {
  invited: 'مدعو',
  pending_verification: 'بانتظار التحقق',
  active: 'نشط',
  suspended: 'موقوف',
  on_leave: 'إجازة',
  terminated: 'منتهية خدمته',
};

export const EMPLOYEE_LIFECYCLE_TRANSITIONS: Readonly<
  Record<EmployeeLifecycle, readonly EmployeeLifecycle[]>
> = {
  invited: ['invited', 'pending_verification', 'terminated'],
  pending_verification: ['pending_verification', 'active', 'terminated'],
  active: ['active', 'suspended', 'on_leave', 'terminated'],
  suspended: ['suspended', 'active', 'terminated'],
  on_leave: ['on_leave', 'active', 'suspended', 'terminated'],
  terminated: ['terminated'],
};

export function employeeLifecycleTransitionAllowed(
  from: string,
  to: string,
): boolean {
  const map = EMPLOYEE_LIFECYCLE_TRANSITIONS as Record<
    string,
    readonly string[]
  >;
  return (map[from] ?? []).includes(to);
}

/** Derive the one lifecycle state from whichever stored rows exist.
 *  Precedence is safety-first: terminated beats everything, then
 *  suspended/on_leave (no powers), then an unanswered invitation,
 *  then active. Accepted invitation with no member/employee row
 *  yet = pending_verification (accepted, not yet provisioned). */
export function deriveEmployeeLifecycle(input: {
  invitationStatus?: string | null;
  teamMemberStatus?: string | null;
  accountStatus?: string | null;
}): EmployeeLifecycle | null {
  const acc = input.accountStatus ?? null;
  if (acc === 'terminated') return 'terminated';
  if (acc === 'suspended') return 'suspended';
  if (acc === 'on_leave') return 'on_leave';
  // Coverage P2-7: an inactive team row or a still-pending
  // invitation beats a stale accountStatus='active' (no powers
  // until both the account AND the membership are active), and
  // an unknown accountStatus never falls through to active.
  if (input.teamMemberStatus === 'inactive') return 'suspended';
  if (input.invitationStatus === 'pending') return 'invited';
  if (acc === 'active') return 'active';
  if (acc !== null) return null; // unknown stored value: fail closed
  if (input.teamMemberStatus === 'active') return 'active';
  if (input.invitationStatus === 'accepted') return 'pending_verification';
  if (
    input.invitationStatus === 'rejected' ||
    input.invitationStatus === 'cancelled'
  )
    return null; // declined invitation is not a terminated employee
  return null;
}

/** Only Active carries powers — every existing gate already checks
 *  accountStatus === 'active', so suspended/on_leave/invited all
 *  fail closed. Pinned here so a new status can't widen access. */
export function employeeLifecycleHasPowers(
  s: EmployeeLifecycle | null | undefined,
): boolean {
  return s === 'active';
}
