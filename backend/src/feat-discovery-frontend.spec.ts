// F32 DISCOVERY — static pins for the FRONTEND-only surface of this
// slice. The favorites star toggles, the nearest-first control and
// the notify-me button live in the single-file frontend, which the
// HTTP suites cannot exercise — so the guards are pinned here by
// source inspection (same precedent as
// fix-r2-courier-frontend.spec.ts). The behaviour itself is verified
// by the feat-discovery e2e spec (server contract) and the Python
// probe.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('F32 discovery — frontend pins', () => {
  it('favorites: same mechanism as favCats — S.favVendors / S.favProducts + star toggles + home sections', () => {
    expect(HTML).toContain('favVendors: [],');
    expect(HTML).toContain('favProducts: [],');
    expect(HTML).toContain('function toggleFavVendor(id)');
    expect(HTML).toContain('function toggleFavProduct(id)');
    expect(HTML).toContain('function favVendorsHTML()');
    expect(HTML).toContain('function favProductsHTML()');
    expect(HTML).toContain('أنشطتك المفضلة ★');
    expect(HTML).toContain('منتجاتك المفضلة ★');
    // Server-backed when signed in (same star, persisted).
    expect(HTML).toContain(
      "apiPost('/favorites', {targetType:'vendor', targetId:id})",
    );
    expect(HTML).toContain(
      "apiPost('/favorites', {targetType:'product', targetId:id})",
    );
    expect(HTML).toContain(
      "apiDelete('/favorites/vendor/'+encodeURIComponent(id))",
    );
    // The home view renders them next to the favorite categories.
    expect(HTML).toContain(
      "typeof favVendorsHTML==='function' ? favVendorsHTML() : ''",
    );
    expect(HTML).toContain(
      "typeof favProductsHTML==='function' ? favProductsHTML() : ''",
    );
  });

  it('favorites: star buttons on the vendor card, the product card and the vendor page', () => {
    // escJs hardening: ids are JS-escaped inside the inline handler.
    expect(HTML).toContain(
      "onclick=\"toggleFavVendor(\\''+escJs(b.id)+'\\')\"",
    );
    expect(HTML).toContain(
      "onclick=\"toggleFavProduct(\\''+escJs(p.id)+'\\')\"",
    );
    expect(HTML).toContain('ثبّت النشاط في مفضلتي');
  });

  it('favorites: «مفضلتي» tab in the customer account, refreshed from the server', () => {
    expect(HTML).toContain("mineTab==='favorites'");
    expect(HTML).toContain('function renderFavoritesTab()');
    expect(HTML).toContain('مفضلتي ★');
    expect(HTML).toContain("apiGet('/favorites')");
  });

  it('nearest-first: the «الأقرب ليك الأول» control + zone picker + GPS fallback wording', () => {
    expect(HTML).toContain('الأقرب ليك الأول');
    expect(HTML).toContain('function applyNearSortGPS()');
    expect(HTML).toContain('function applyNearZone(area)');
    expect(HTML).toContain('function clearNearSort()');
    expect(HTML).toContain('الموقع غير متاح — مرتّبة حسب منطقتك');
    expect(HTML).toContain('navigator.geolocation.getCurrentPosition');
    // The category page sorts favorites first, then the near-sort.
    expect(HTML).toContain("NEAR_SORT.mode==='gps'");
    expect(HTML).toContain("NEAR_SORT.mode==='zone'");
    // The refresh carries the sort to the server so the annotations arrive.
    // GEO-EXTRA: one nearest page, coordinates rounded to 3 decimals.
    expect(HTML).toContain("'/vendors?withSubs=1&sort=nearest&lat='");
    expect(HTML).toContain("'/vendors?withSubs=1&sort=nearest&area='");
    expect(HTML).toContain('Number(NEAR_SORT.lat).toFixed(3)');
  });

  it('nearest-first: distance / zone labels come only from the server annotations', () => {
    expect(HTML).toContain('function fmtDistance(km)');
    expect(HTML).toContain('function bizDistanceLabelHTML(b)');
    expect(HTML).toContain('على بُعد ~');
    expect(HTML).toContain('في منطقتك');
    expect(HTML).toContain('b.distanceKm');
    expect(HTML).toContain('b.inMyZone');
  });

  it('back-in-stock: notify-me button on out-of-stock products + bell toggle + boot refill', () => {
    expect(HTML).toContain('نبّهني عند التوفر');
    expect(HTML).toContain('سيصلك إشعار عند التوفر');
    expect(HTML).toContain('function toggleStockWatch(id)');
    expect(HTML).toContain(
      "apiPost('/products/'+encodeURIComponent(id)+'/notify-me'",
    );
    expect(HTML).toContain(
      "apiDelete('/products/'+encodeURIComponent(id)+'/notify-me')",
    );
    expect(HTML).toContain('stockWatch: [],');
    expect(HTML).toContain("apiGet('/stock-watch/mine')");
  });
});
