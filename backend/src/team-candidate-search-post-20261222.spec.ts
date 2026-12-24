// Team-candidate search transport (2026-12-22) — synthetic only.
// The name+phone lookup moved from GET query params (visible to
// intermediary logs and browser-cache keys) to a POST body. Ahmed's
// rule is untouched and stays in the service: both fields together,
// phone 100%, name similarity >=70%, no blind invite. This spec pins
// only the transport: both search routes are POST-with-body, the
// legacy GET answers 426 CLIENT_UPDATE_REQUIRED without touching the
// service (no lookup, no enumeration-budget burn), the DTO requires
// both fields, the frontend callers send a body with __dnNoQueue
// (a read-only search must never enter the offline mutation queue or
// toast "not saved"), and a successful search POST does not evict
// the public cache.
import { readFileSync } from 'fs';
import { join } from 'path';
import { HttpException, RequestMethod } from '@nestjs/common';
import { validate } from 'class-validator';
import {
  TeamCandidateSearchDto,
  VendorDeliveryCompanyController,
  VendorTeamInvitationsController,
} from './people/people.module';
import { isReadOnlyCandidateSearchPost } from './http-cache';

// Exact handler function Nest decorated, without an unbound method
// reference (metadata lives on the function object itself).
const handlerOf = (proto: object, name: string): object => {
  const d = Object.getOwnPropertyDescriptor(proto, name);
  if (!d) throw new Error(`missing handler ${name}`);
  return d.value as object;
};

const NAME = 'محمد أحمد علي حسن';
const PHONE = '01000000001';
const VENDOR = '11111111-1111-4111-8111-111111111111';
const USER = { id: '22222222-2222-4222-8222-222222222222' };

function fakeSvc() {
  const calls: unknown[][] = [];
  return {
    calls,
    searchTeamCandidate: (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve({ found: true, name: 'محمد أ…' });
    },
  };
}

describe('team-candidate search POST transport (synthetic)', () => {
  it('both search handlers are POST search and pass body name+phone to the service', async () => {
    for (const Ctl of [
      VendorTeamInvitationsController,
      VendorDeliveryCompanyController,
    ]) {
      expect(
        Reflect.getMetadata('path', handlerOf(Ctl.prototype, 'search')),
      ).toBe('search');
      expect(
        Reflect.getMetadata('method', handlerOf(Ctl.prototype, 'search')),
      ).toBe(RequestMethod.POST);
      const svc = fakeSvc();
      const ctl = new Ctl(svc as never);
      const dto = Object.assign(new TeamCandidateSearchDto(), {
        name: NAME,
        phone: PHONE,
      });
      await expect(ctl.search(VENDOR, USER as never, dto)).resolves.toEqual({
        found: true,
        name: 'محمد أ…',
      });
      expect(svc.calls).toEqual([[VENDOR, USER, NAME, PHONE]]);
    }
  });

  it('legacy GET search is 426 update-required and never reaches the service', () => {
    for (const Ctl of [
      VendorTeamInvitationsController,
      VendorDeliveryCompanyController,
    ]) {
      expect(
        Reflect.getMetadata(
          'method',
          handlerOf(Ctl.prototype, 'searchLegacyGet'),
        ),
      ).toBe(RequestMethod.GET);
      const svc = fakeSvc();
      const ctl = new Ctl(svc as never);
      let thrown: unknown;
      try {
        ctl.searchLegacyGet();
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(HttpException);
      const ex = thrown as HttpException;
      expect(ex.getStatus()).toBe(426);
      expect(ex.getResponse()).toMatchObject({
        statusCode: 426,
        code: 'CLIENT_UPDATE_REQUIRED',
      });
      // No lookup and no enumeration-budget burn on the legacy path.
      expect(svc.calls).toEqual([]);
    }
  });

  it('DTO requires name AND phone together (one datum alone is invalid)', async () => {
    const both = Object.assign(new TeamCandidateSearchDto(), {
      name: NAME,
      phone: PHONE,
    });
    expect(await validate(both)).toEqual([]);
    for (const partial of [{ name: NAME }, { phone: PHONE }, {}]) {
      const dto = Object.assign(new TeamCandidateSearchDto(), partial);
      expect((await validate(dto)).length).toBeGreaterThan(0);
    }
    const overlong = Object.assign(new TeamCandidateSearchDto(), {
      name: NAME,
      phone: '0'.repeat(33),
    });
    expect((await validate(overlong)).length).toBeGreaterThan(0);
  });

  it('frontend sends both searches as POST bodies, never query params', () => {
    const fe = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(fe).not.toContain('/search?name=');
    expect(fe).not.toContain('/search?phone=');
    expect(fe).toContain(
      "apiPost('/vendors/' + bizId + '/team-invitations/search', {name: name, phone: phone}, {__dnNoQueue: true})",
    );
    expect(fe).toContain(
      "apiPost('/vendors/' + bizId + '/delivery-company/search', {name: name, phone: phone}, {__dnNoQueue: true})",
    );
  });

  it('search POST is exempt from public-cache invalidation, invites are not', () => {
    expect(
      isReadOnlyCandidateSearchPost(
        `/vendors/${VENDOR}/team-invitations/search`,
      ),
    ).toBe(true);
    expect(
      isReadOnlyCandidateSearchPost(
        `/vendors/${VENDOR}/delivery-company/search`,
      ),
    ).toBe(true);
    expect(
      isReadOnlyCandidateSearchPost(`/vendors/${VENDOR}/team-invitations`),
    ).toBe(false);
    expect(
      isReadOnlyCandidateSearchPost(
        `/vendors/${VENDOR}/delivery-company/couriers`,
      ),
    ).toBe(false);
    expect(isReadOnlyCandidateSearchPost('/vendors/search')).toBe(false);
  });
});
