// News/events/government adversarial-extra (2026-12-21): 1P0+4P1+7P2.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  normalizeArabicName,
  hasReservedOfficialName,
  normalizeVendorPhone,
  resourceTypeAllowedInSlug,
  cleanGovDirectory,
  parseGovDirectory,
  isNewsCategory,
  GOV_DIRECTORY_DEFAULTS,
} from './news-events-extra';

const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
const commerce = read('commerce', 'commerce.module.ts');
const ops = read('ops', 'ops.module.ts');
const catalog = read('catalog', 'catalog.module.ts');
const banners = read('banners', 'banners.module.ts');
const fe = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('P1-2 Arabic name folding + reserved official names', () => {
  it('folds ة/ه, hamza, double spaces, diacritics', () => {
    expect(normalizeArabicName('رئاسة  مركز ومدينة ديرب نجم')).toBe(
      normalizeArabicName('رئاسه مركز ومدينه ديرب نجم'),
    );
    expect(normalizeArabicName('إدارة')).toBe(normalizeArabicName('اداره'));
  });
  it('reserved fragments match folded names', () => {
    expect(hasReservedOfficialName('رئاسة مركز ومدينه ديرب نجم')).toBe(true);
    expect(hasReservedOfficialName('مطعم الشيف')).toBe(false);
  });
  it('ADV8 P1-N1b: article/Latin/singleton spellings are reserved', () => {
    for (const name of [
      'مجلس المدينة — ديرب نجم',
      'المحافظة',
      'الحكومة',
      'الشرطة',
      'بالحكومة المصرية',
      'رئاسة المركز والمدينة',
      'Ministry of Health Diarb Negm',
      'City Council',
    ]) {
      expect(hasReservedOfficialName(name)).toBe(true);
    }
    expect(hasReservedOfficialName('مكتبة المدينة')).toBe(false);
    expect(hasReservedOfficialName('صالون النور')).toBe(false);
  });
  it('twin guard compares folded names; identity change re-approves', () => {
    expect(catalog).toContain('normalizeArabicName(v.nameAr');
    expect(catalog).toContain('vendor.identity_reapproval_required');
    expect(catalog).toContain('assertReservedOfficialApproval');
  });
});

describe('P2-6 landline phones for official sections only', () => {
  it('mobile everywhere, landline gov/news only', () => {
    expect(normalizeVendorPhone('01001234567', 'restaurants')).toBe(
      '01001234567',
    );
    expect(normalizeVendorPhone('055 377 2000', 'government')).toBe(
      '0553772000',
    );
    expect(normalizeVendorPhone('0553772000', 'restaurants')).toBeNull();
    expect(normalizeVendorPhone('123', 'government')).toBeNull();
  });
});

describe('P2-7 resource type bound to section', () => {
  it('hall only events, doctor only doctors, none for shops', () => {
    expect(resourceTypeAllowedInSlug('events', 'hall')).toBe(true);
    expect(resourceTypeAllowedInSlug('events', 'doctor')).toBe(false);
    expect(resourceTypeAllowedInSlug('restaurants', 'hall')).toBe(false);
    expect(resourceTypeAllowedInSlug('shops', 'table')).toBe(false);
    expect(resourceTypeAllowedInSlug('shops', 'salon')).toBe(true);
    expect(resourceTypeAllowedInSlug('home-services', 'salon')).toBe(true);
    expect(resourceTypeAllowedInSlug('cars', 'rental')).toBe(true);
    expect(resourceTypeAllowedInSlug('events', 'bogus')).toBe(false);
    expect(resourceTypeAllowedInSlug('owner-added', 'hall')).toBe(true);
  });
  it('service booking checks kind/availability/self', () => {
    expect(commerce).toContain("product.kind !== 'service'");
    expect(commerce).toContain('الخدمة دي مش متاحة للحجز دلوقتي');
  });
});

describe('P0-1 productId cannot reprice hall/doctor/rental/table', () => {
  it('productId allowed only field/outings/lesson/salon + availability', () => {
    // Stage2 merge: education lesson course product is the price when
    // the resource has no tariff; with a tariff the price-match gate
    // below still blocks repricing. Beauty salon service product must
    // match the salon tariff. Hall/doctor/rental/table stay out.
    expect(commerce).toContain(
      "if (!['field', 'outings', 'salon', 'lesson'].includes(r.type))",
    );
    expect(commerce).toContain('الخدمة دي مش متاحة للحجز دلوقتي');
  });
});

describe('P1-1 gov directory server-stored', () => {
  it('clean/parse: empty saved list stays empty, invalid rejected', () => {
    expect(cleanGovDirectory([])).toEqual([]);
    expect(parseGovDirectory({ entries: [] })).toEqual([]);
    expect(parseGovDirectory(null)).toBeNull();
    expect(cleanGovDirectory([{ id: 'x', group: '', name: 'y' }])).toBeNull();
    expect(
      cleanGovDirectory([
        { id: 'a', group: 'g', name: 'n', details: 'd', icon: 'evil' },
      ])?.[0].icon,
    ).toBe('landmark');
    expect(GOV_DIRECTORY_DEFAULTS.length).toBeGreaterThan(0);
  });
  it('backend endpoints + frontend PUT sync with guards', () => {
    expect(ops).toContain("@Controller('gov-directory')");
    expect(ops).toContain('gov_directory.updated');
    expect(fe).toContain("apiPut('/gov-directory'");
    expect(fe).toContain("dnGetDeduped('/gov-directory'");
    expect(fe).not.toContain('if(!S.govDirectory || !S.govDirectory.length)');
  });
});

describe('P1-3 viewing/meeting anti-squatting', () => {
  it('lock, caps, expiry, meeting needs hall booking + window', () => {
    expect(commerce).toContain('viewing:${v.id}:${dto.date}');
    expect(commerce).toContain('VIEWING_MAX_PENDING_PER_USER');
    expect(commerce).toContain('VIEWING_PENDING_TTL_HOURS');
    expect(commerce).toContain('احجز القاعة الأول');
    expect(commerce).toContain('مواعيد مقابلة صاحب القاعة من 09:00 لـ21:00');
  });
});

describe('P1-4 news sync race', () => {
  it('generation guard, lazy uses w4SyncNews, no dup/local delete', () => {
    expect(fe).toContain('W4_NEWS_GEN');
    expect(fe).toContain("if(typeof w4SyncNews === 'function') w4SyncNews()");
    expect(fe).not.toContain("dnGetDeduped('/news').then");
    expect(fe).toContain('تعديل بلا serverId ما يتحولش لخبر مكرر');
  });
});

describe('P2-1/P2-2/P2-3/P2-5 news audit, shape, events, i18n', () => {
  it('categories closed', () => {
    expect(isNewsCategory('فعاليات')).toBe(true);
    expect(isNewsCategory('أي كلام')).toBe(false);
  });
  it('audit on create/update news+banners; presentNews hides publishedBy', () => {
    expect(ops).toContain("'news.created'");
    expect(ops).toContain("'news.updated'");
    expect(banners).toContain("'banner.created'");
    expect(banners).toContain("'banner.updated'");
    const present = ops.slice(ops.indexOf('private presentNews'));
    expect(present.slice(0, 1200)).not.toContain('publishedBy');
  });
  it('event fields + expiry filter + EN mapping in frontend', () => {
    expect(ops).toContain('eventDate');
    expect(ops).toContain('n.expiresAt');
    expect(fe).toContain('titleEn: n.titleEn');
    expect(fe).toContain('dnContentSpan(n.titleAr||n.title, n.titleEn)');
    expect(fe).toContain('nw-event-date');
  });
});

describe('P2-4 hall pricing', () => {
  it('zero rejected, deposit cap, atomic, team grant alive, one FE request', () => {
    expect(commerce).toContain('أسعار القاعة لازم تكون أكبر من صفر');
    expect(commerce).toContain('العربون ماينفعش يتجاوز أرخص سعر حفلة');
    expect(commerce).toContain("'hall-pricing.manage',\n        r.id,");
    expect(fe).toContain('body.depositAmount = deposit;');
    expect(fe).not.toContain(
      "return apiPatch('/resources/' + pol.resourceId, {nightFromHour: nightFrom, depositAmount: deposit});",
    );
  });
});
