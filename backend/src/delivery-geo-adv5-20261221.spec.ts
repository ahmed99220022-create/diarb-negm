// ADV5 delivery/notify + search/maps/GPS fixes (2026-12-21):
// pure-helper proofs + source pins for the DB/HTTP gates, so a
// refactor cannot silently drop them. Behaviour over HTTP belongs
// to the e2e suites; this file is the unit gate for this fix set.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  apologizeBecomesDecline,
  courierCoverageMatches,
  courierGpsJumpRejected,
  isDeliveryOfferExpired,
  redactPhonesInText,
  SERVICE_CITY_CENTER,
} from './delivery-math';
import { isUncacheablePublicQuery } from './http-cache';
import { courierCashHeldForOrder } from './people/courier-statement';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
const C = () => src('commerce/commerce.module.ts');
const P = () => src('people/people.module.ts');

describe('adv5 geo P1-2 GPS plausibility', () => {
  const t0 = 1_700_000_000_000;
  it('small fast hops are refused (1.99km in 5s)', () => {
    // ~1.99 km north of the city centre.
    expect(
      courierGpsJumpRejected(
        SERVICE_CITY_CENTER.lat,
        SERVICE_CITY_CENTER.lng,
        t0,
        SERVICE_CITY_CENTER.lat + 0.0179,
        SERVICE_CITY_CENTER.lng,
        t0 + 5000,
      ),
    ).toBe(true);
  });
  it('waiting does not make a teleport free (30km in 11min)', () => {
    expect(
      courierGpsJumpRejected(
        SERVICE_CITY_CENTER.lat,
        SERVICE_CITY_CENTER.lng,
        t0,
        SERVICE_CITY_CENTER.lat + 0.27,
        SERVICE_CITY_CENTER.lng,
        t0 + 11 * 60 * 1000,
      ),
    ).toBe(true);
  });
  it('normal riding and GPS drift pass', () => {
    // 300m in 20s = 54 km/h.
    expect(
      courierGpsJumpRejected(
        SERVICE_CITY_CENTER.lat,
        SERVICE_CITY_CENTER.lng,
        t0,
        SERVICE_CITY_CENTER.lat + 0.0027,
        SERVICE_CITY_CENTER.lng,
        t0 + 20000,
      ),
    ).toBe(false);
    // 400m drift allowance.
    expect(
      courierGpsJumpRejected(
        SERVICE_CITY_CENTER.lat,
        SERVICE_CITY_CENTER.lng,
        t0,
        SERVICE_CITY_CENTER.lat + 0.0036,
        SERVICE_CITY_CENTER.lng,
        t0 + 5000,
      ),
    ).toBe(false);
    // First fix: no predecessor (service-area gate is the caller's).
    expect(courierGpsJumpRejected(null, null, null, 30.75, 31.45, t0)).toBe(
      false,
    );
  });
});

describe('adv5 delivery helpers', () => {
  it('P2-5 offer expiry runs from courierAssignedAt', () => {
    const now = Date.now();
    expect(
      isDeliveryOfferExpired('pending', 'c1', new Date(now - 31 * 60000), now),
    ).toBe(true);
    expect(
      isDeliveryOfferExpired('pending', 'c1', new Date(now - 10 * 60000), now),
    ).toBe(false);
    expect(isDeliveryOfferExpired('pending', 'c1', null, now)).toBe(false);
  });
  it('P1-2 coverage matching by zone / name, unknown target passes', () => {
    expect(courierCoverageMatches(['ديرب نجم'], ['وسط البلد'])).toBe(true);
    expect(courierCoverageMatches(['بهنيا'], ['ديرب نجم'])).toBe(false);
    expect(courierCoverageMatches(['صفط زريق'], [null, undefined])).toBe(true);
    expect(courierCoverageMatches([], ['ديرب نجم'])).toBe(false);
  });
  it('P2-9 phone redaction in free text', () => {
    expect(redactPhonesInText('كلمني 01012345678 عند الباب')).not.toContain(
      '01012345678',
    );
    expect(redactPhonesInText('لبن وبيض')).toBe('لبن وبيض');
    expect(redactPhonesInText(null)).toBeNull();
  });
  it('P1-5 apologize loop cap', () => {
    expect(apologizeBecomesDecline(0, 0)).toBe(false);
    expect(apologizeBecomesDecline(2, 2)).toBe(true);
    expect(apologizeBecomesDecline(0, 10)).toBe(true);
  });
  it('P2-6 open-request purchase is not courier cash debt', () => {
    expect(
      courierCashHeldForOrder({
        status: 'delivered',
        paymentStatus: 'pending_cod',
        total: 900,
        isOpenRequest: true,
      }),
    ).toBe(0);
    expect(
      courierCashHeldForOrder({
        status: 'delivered',
        paymentStatus: 'pending_cod',
        total: 900,
      }),
    ).toBe(900);
  });
  it('geo P2-6 unknown cache params are uncacheable', () => {
    expect(isUncacheablePublicQuery('x=1')).toBe(true);
    expect(isUncacheablePublicQuery('nameAr=abc')).toBe(true);
    expect(isUncacheablePublicQuery('limit=20&offset=0')).toBe(false);
    expect(isUncacheablePublicQuery('status=approved')).toBe(false);
  });
});

describe('adv5 source pins (gates must not silently drop)', () => {
  it('delivery P1-1 vendor delivered blocked for any live courier tenure', () => {
    expect(C()).toContain(
      "['accepted', 'picked_up', 'on_way'].includes(dj.status)",
    );
  });
  it('delivery P1-2 fan-out: coverage, cap, no customer identity', () => {
    const s = C();
    const seg = s.slice(s.indexOf('ADV5 P1-2: the fan-out'));
    const body = seg.slice(0, seg.indexOf('return _r16delivery'));
    expect(body).toContain('courierCoverageMatches');
    expect(body).toContain('.slice(0, 50)');
    expect(body).not.toContain('customerName');
    expect(body).not.toContain('customerId');
  });
  it('delivery P1-3 recordPurchase locks delivery+order and rechecks', () => {
    const s = C();
    const seg = s.slice(s.indexOf('ADV5 P1-3: the claim'));
    expect(seg.slice(0, 2500)).toContain("lock: { mode: 'pessimistic_write' }");
    expect(seg.slice(0, 2500)).toContain('lockedD.courierId !== c.id');
  });
  it('delivery P1-4/P1-6 lists capped, SQL-filtered, terminal-masked', () => {
    const s = C();
    expect(s).toContain("maskTerminalPersonal === 'courier'");
    expect(s).toContain("maskTerminalPersonal === 'customer'");
    expect(s).not.toContain(
      "const all = await this.deliveries.find({ order: { createdAt: 'DESC' } });",
    );
    expect(s).toContain("groupOrderIds\", '[]'::jsonb");
  });
  it('delivery P1-7 open-order flips are conditional updates', () => {
    const s = C();
    expect(s).toContain(
      "{ id: _oaOrder.id, status: 'new', isOpenRequest: true }",
    );
    expect(s).not.toContain("_oaOrder.status = 'with_courier';");
    expect(s).not.toContain("_oaOrder.status = 'on_way';");
  });
  it('delivery P2-10 code value not in bell text; chat claim-first', () => {
    const s = C();
    expect(s).not.toContain('هو ${code}');
    expect(s).toContain('claim the in-process slot FIRST');
  });
  it('geo P1-2/P2-1/P2-2 courier GPS + view allowlist', () => {
    const s = P();
    expect(s).toContain('courierGpsJumpRejected(c.lat, c.lng, prevAt');
    expect(s).toContain('isWithinServiceArea(lat, lng)');
    const view = s.slice(s.indexOf('private courierView'));
    expect(view.slice(0, 2000)).not.toContain('...c,');
    expect(s).toContain('ماينفعش توقف بث الموقع');
  });
  it('geo P1-3 vendor pin service-area at creation', () => {
    const s = src('catalog/catalog.module.ts');
    expect(s).toContain('assertVendorPinMatchesArea');
    expect(
      (s.match(/isWithinServiceArea\(Number\(dto\.lat\)/g) ?? []).length,
    ).toBe(2);
  });
  it('geo P1-4 address pin reaches the order', () => {
    expect(C()).toContain('inherit\n    // the saved address pin');
    const fe = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(fe).toContain('deliveryLat:');
    expect(fe).toContain('w3CaptureAddressPin');
  });
  it('geo P2-14 trigram indexes are in the migration chain', () => {
    const runAll = readFileSync(
      join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('capacity-extra-indexes.sql');
    expect(runAll).toContain('delivery-geo-adv5-20261221.sql');
  });
});
