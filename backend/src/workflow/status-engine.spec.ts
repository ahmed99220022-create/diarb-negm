// Shared status engine + employee lifecycle (2026-12-15).
import {
  CANONICAL_STATUSES,
  DOMAIN_STATUS_MAP,
  canonicalStatus,
  canonicalTransitionAllowed,
  domainTransitionPlausible,
  deriveEmployeeLifecycle,
  employeeLifecycleTransitionAllowed,
  employeeLifecycleHasPowers,
} from './status-engine';
import { ORDER_TRANSITIONS } from '../order-workflow';

describe('canonical status engine', () => {
  it('every domain status maps to a known canonical state', () => {
    for (const [domain, map] of Object.entries(DOMAIN_STATUS_MAP)) {
      for (const [status, canonical] of Object.entries(map)) {
        expect(CANONICAL_STATUSES).toContain(canonical);
        expect(canonicalStatus(domain as never, status)).toBe(canonical);
      }
    }
  });
  it('unknown status maps to null, never a guessed state', () => {
    expect(canonicalStatus('order', 'shipped_maybe')).toBeNull();
    expect(canonicalStatus('order', '')).toBeNull();
    expect(canonicalStatus('order', null)).toBeNull();
  });
  it('settled courier stages keep their order in canonical terms', () => {
    expect(canonicalStatus('delivery', 'accepted')).toBe('assigned');
    expect(canonicalStatus('delivery', 'picked_up')).toBe('in_progress');
    expect(canonicalStatus('delivery', 'on_way')).toBe('in_progress');
    expect(canonicalStatus('delivery', 'delivered')).toBe('completed');
  });
  it('every legal order move is canonically plausible (domain map is stricter)', () => {
    for (const [from, tos] of Object.entries(ORDER_TRANSITIONS)) {
      for (const to of tos) {
        expect(domainTransitionPlausible('order', from, to).ok).toBe(true);
      }
    }
  });
  it('backwards nonsense is refused at the shared layer', () => {
    expect(domainTransitionPlausible('order', 'delivered', 'new').ok).toBe(
      false,
    );
    expect(
      domainTransitionPlausible('order', 'cancelled', 'confirmed').ok,
    ).toBe(false);
    expect(
      domainTransitionPlausible('refund', 'settled_wallet', 'pending').ok,
    ).toBe(false);
    expect(domainTransitionPlausible('order', 'new', 'bogus').ok).toBe(false);
    expect(canonicalTransitionAllowed('completed', 'disputed')).toBe(true);
    expect(canonicalTransitionAllowed('cancelled', 'disputed')).toBe(false);
  });
});

describe('employee lifecycle', () => {
  it('forward sequence invited → pending_verification → active', () => {
    expect(
      employeeLifecycleTransitionAllowed('invited', 'pending_verification'),
    ).toBe(true);
    expect(
      employeeLifecycleTransitionAllowed('pending_verification', 'active'),
    ).toBe(true);
    expect(employeeLifecycleTransitionAllowed('invited', 'active')).toBe(false);
  });
  it('active ↔ suspended/on_leave, all can terminate', () => {
    for (const to of ['suspended', 'on_leave', 'terminated']) {
      expect(employeeLifecycleTransitionAllowed('active', to)).toBe(true);
    }
    expect(employeeLifecycleTransitionAllowed('suspended', 'active')).toBe(
      true,
    );
    expect(employeeLifecycleTransitionAllowed('on_leave', 'active')).toBe(true);
  });
  it('terminated is terminal — re-hire is a new invitation', () => {
    expect(employeeLifecycleTransitionAllowed('terminated', 'active')).toBe(
      false,
    );
    expect(employeeLifecycleTransitionAllowed('terminated', 'terminated')).toBe(
      true,
    );
  });
  it('derivation precedence is safety-first', () => {
    expect(
      deriveEmployeeLifecycle({
        accountStatus: 'terminated',
        teamMemberStatus: 'active',
      }),
    ).toBe('terminated');
    expect(deriveEmployeeLifecycle({ accountStatus: 'on_leave' })).toBe(
      'on_leave',
    );
    expect(
      deriveEmployeeLifecycle({
        accountStatus: 'suspended',
        invitationStatus: 'pending',
      }),
    ).toBe('suspended');
    expect(deriveEmployeeLifecycle({ invitationStatus: 'pending' })).toBe(
      'invited',
    );
    expect(deriveEmployeeLifecycle({ invitationStatus: 'accepted' })).toBe(
      'pending_verification',
    );
    expect(deriveEmployeeLifecycle({ teamMemberStatus: 'inactive' })).toBe(
      'suspended',
    );
    expect(deriveEmployeeLifecycle({})).toBeNull();
  });
  it('only active carries powers', () => {
    expect(employeeLifecycleHasPowers('active')).toBe(true);
    for (const s of [
      'invited',
      'pending_verification',
      'suspended',
      'on_leave',
      'terminated',
    ] as const) {
      expect(employeeLifecycleHasPowers(s)).toBe(false);
    }
    expect(employeeLifecycleHasPowers(null)).toBe(false);
  });
});
