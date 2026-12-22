// Part-B D6 — a manually picked zone must survive filling the rest
// of the address form, whatever order the fields are filled in.
//
// Root cause: the district input's inline onchange unconditionally
// overwrote the zone <select> with the zone derived from the typed
// district (w3AddressZoneForDistrict). Pick the zone FIRST, then type
// a district that maps to a different zone (e.g. «وسط البلد» →
// z-city), and the pick was silently replaced by the city-default
// zone — the address was then saved with the wrong zone/fee (live:
// 20 EGP instead of the chosen 28 EGP zone). Pick the zone AFTER
// filling the fields and nothing overwrote it afterwards, so it
// worked — hence the order dependence.
//
// Fix: openAddressForm records an explicit choice — a manual pick on
// #af-zone sets window.__afZoneManual, and opening in edit mode
// presets it (the stored zone IS the explicit choice) — and the
// district auto-pick skips the overwrite while the flag is set. The
// convenience auto-pick is unchanged for users who never touch the
// zone select. No backend change: the server stores what the client
// sends (resolveAddressPlace never re-derives from the district).
//
// The behaviour is pinned here with the vm harness (same pattern as
// fix-temppass-frontend.spec.ts): the real openAddressForm +
// w3AddressZoneForDistrict run against a stubbed document, and the
// inline onchange handlers are extracted from the generated modal
// HTML and executed in both fill orders.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

// Zone options now label via the real dnPlaceName (EN placeNameEn) — extract
// dnIsEn + dnPlaceName with the address block, as executed in the page.
const ADDR_SRC =
  slice('function dnIsEn(){', 'function zoneName(id){') +
  slice('function dnPlaceName(f){', '/* R14:') +
  slice(
    'function w3AddressZoneOptionsHTML(selectedPlace){',
    'function srvAddressToLocal(a){',
  );

// Live-check fee table (fees are owner-configurable; the mechanism
// is fee-agnostic, the values just make the two zones distinct).
const FEES = [
  { placeName: 'داخل مدينة ديرب نجم', zoneId: 'z-city', fee: 20 },
  { placeName: 'صفط زريق', zoneId: 'z-near', fee: 25 },
  { placeName: 'اختبار منطقة جديدة', zoneId: 'z-far', fee: 28 },
];

function makeCtx() {
  const modal: { html: string } = { html: '' };
  const zoneEl: { value: string } = { value: '' };
  const sandbox: Record<string, unknown> = {
    console,
    escJs: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    esc: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    egp: (n: unknown) => `${Number(n || 0)} ج.م`,
    w3NormPlaceName: (s: string | number | null | undefined) =>
      String(s || '').trim(),
    defaultDeliveryFee: () => 15,
    w3FeeRowForPlace: (place: string) =>
      FEES.find((f) => f.placeName === place) ?? null,
    bizZoneId: ({ area }: { area?: string }) => {
      if (area === 'وسط البلد') return 'z-city';
      if (area === 'صفط زريق') return 'z-near';
      if (area === 'اختبار منطقة جديدة') return 'z-far';
      return null;
    },
    zoneName: () => '',
    cityGov: () => 'الشرقية',
    cityName: () => 'ديرب نجم',
    addressById: (id: string) =>
      id === 'a1'
        ? {
            id: 'a1',
            placeName: 'صفط زريق',
            zoneId: 'z-near',
            district: 'صفط زريق',
            label: 'البيت',
          }
        : null,
    openModal: (html: string) => {
      modal.html = html;
    },
    w3LoadFees: () => Promise.resolve(),
    S: {
      zones: FEES.map((f) => ({ id: f.zoneId, name: f.placeName, fee: f.fee })),
      addresses: [],
    },
    W3: { feesLoaded: true, fees: FEES },
    document: {
      getElementById: (id: string) => (id === 'af-zone' ? zoneEl : null),
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(ADDR_SRC, ctx);
  return { ctx, modal, zoneEl, sandbox };
}

function extractOnchange(html: string, id: string): string {
  const re = new RegExp(`<[^>]*id="${id}"[^>]*onchange="([^"]*)"`);
  const m = html.match(re);
  expect(m).not.toBeNull();
  return m![1];
}

function runHandler(ctx: vm.Context, code: string, thisArg: unknown) {
  (ctx as unknown as Record<string, unknown>).__thisArg = thisArg;
  vm.runInContext('(function(){' + code + '}).call(__thisArg)', ctx);
}

describe('Part-B D6 — manual zone pick survives the district auto-pick', () => {
  it('source pin: the zone select records a manual pick; the district handler respects it', () => {
    expect(ADDR_SRC).toContain('onchange="window.__afZoneManual=true;"');
    expect(ADDR_SRC).toContain('if(pn && !window.__afZoneManual)');
    expect(ADDR_SRC).toContain('window.__afZoneManual = !!a;');
  });

  it('zone picked FIRST, then district typed: the pick survives', () => {
    const { ctx, modal, zoneEl } = makeCtx();
    const api = ctx as unknown as {
      openAddressForm: (id?: string | null) => void;
    };
    api.openAddressForm(null);
    const zoneHandler = extractOnchange(modal.html, 'af-zone');
    const districtHandler = extractOnchange(modal.html, 'af-district');
    // User picks the 28 EGP zone first.
    zoneEl.value = 'اختبار منطقة جديدة';
    runHandler(ctx, zoneHandler, { value: 'اختبار منطقة جديدة' });
    // Then types a district that maps to the city zone.
    runHandler(ctx, districtHandler, { value: 'وسط البلد' });
    expect(zoneEl.value).toBe('اختبار منطقة جديدة');
  });

  it('district typed FIRST, then zone picked: the pick survives', () => {
    const { ctx, modal, zoneEl } = makeCtx();
    const api = ctx as unknown as {
      openAddressForm: (id?: string | null) => void;
    };
    api.openAddressForm(null);
    const zoneHandler = extractOnchange(modal.html, 'af-zone');
    const districtHandler = extractOnchange(modal.html, 'af-district');
    // District first: auto-pick derives the city zone.
    runHandler(ctx, districtHandler, { value: 'وسط البلد' });
    expect(zoneEl.value).toBe('داخل مدينة ديرب نجم');
    // Then the user picks the 28 EGP zone.
    zoneEl.value = 'اختبار منطقة جديدة';
    runHandler(ctx, zoneHandler, { value: 'اختبار منطقة جديدة' });
    // And edits the district again — the pick must still survive.
    runHandler(ctx, districtHandler, { value: 'وسط البلد' });
    expect(zoneEl.value).toBe('اختبار منطقة جديدة');
  });

  it('no manual pick: the district auto-pick still works (regression)', () => {
    const { ctx, modal, zoneEl } = makeCtx();
    const api = ctx as unknown as {
      openAddressForm: (id?: string | null) => void;
    };
    api.openAddressForm(null);
    const districtHandler = extractOnchange(modal.html, 'af-district');
    runHandler(ctx, districtHandler, { value: 'وسط البلد' });
    expect(zoneEl.value).toBe('داخل مدينة ديرب نجم');
  });

  it('edit mode: the stored zone is an explicit choice and is not overwritten', () => {
    const { ctx, modal, zoneEl } = makeCtx();
    const api = ctx as unknown as {
      openAddressForm: (id?: string | null) => void;
    };
    api.openAddressForm('a1');
    const districtHandler = extractOnchange(modal.html, 'af-district');
    // The stored place is pre-selected in the form.
    expect(modal.html).toContain('value="صفط زريق" selected');
    zoneEl.value = 'صفط زريق';
    runHandler(ctx, districtHandler, { value: 'وسط البلد' });
    expect(zoneEl.value).toBe('صفط زريق');
  });
});
