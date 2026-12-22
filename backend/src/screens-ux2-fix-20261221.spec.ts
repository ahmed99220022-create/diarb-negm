// Screens-UX2 2026-12-21 — overlap closure of c6a91186 over stage3
// 0bd398d7 (dynamic-api abdaa000 already merged) + remaining P2s.
//
// Overlap verdict pinned here: the uuid/varchar ::text casts from
// c6a91186 are already in stage3 via abdaa000 (pinned by
// dynamic-api-fix-20261221.spec.ts), but listResources' orderBy
// had regressed to the quoted r."createdAt" form (distinctAlias
// 500 layer) because nothing pinned it. The frontend items
// (mineUnifiedHTML guard, r6 dictionary, chromium-ux enter) were
// absent from stage3 and are ported; P2-2..P2-5 are fixed here.
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);
const commerce = fs.readFileSync(
  path.join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf-8',
);

function seg(from: string, to: string): string {
  const start = HTML.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = HTML.indexOf(to, start);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

describe('P0 second layer: listResources orderBy property name', () => {
  it('orders by r.createdAt, never the quoted distinctAlias form', () => {
    expect(commerce).toContain(`.orderBy('r.createdAt', 'ASC')`);
    expect(commerce).not.toContain(`.orderBy('r."createdAt"', 'ASC')`);
  });

  it('keeps the abdaa000 ::text casts (no duplicate port needed)', () => {
    expect(commerce).toContain(`'v.id::text = r."vendorId"::text'`);
    expect(commerce).toContain(`'c.id::text = v."categoryId"::text'`);
  });
});

describe('P1-2 mineUnifiedHTML later-block race guard', () => {
  it('both call sites guard with typeof', () => {
    const guarded =
      HTML.match(
        /\(typeof mineUnifiedHTML === 'function'\) \? mineUnifiedHTML\(\) : ''/g,
      ) || [];
    expect(guarded).toHaveLength(2);
    expect(HTML).not.toContain('h += mineUnifiedHTML();');
  });
});

describe('P2-6/r6 dictionary matches dnPick wording', () => {
  it('property details entry unified', () => {
    expect(HTML).toContain(
      `'تفاصيل العقار وشروط التعامل':'Property details & deal terms'`,
    );
    expect(HTML).not.toContain('Property details and dealing terms');
  });

  it('inquiry notice entry unified', () => {
    expect(HTML).toContain(
      'agreement and payment are directly between you and the advertiser — there is no booking, payment, or deal commission',
    );
    expect(HTML).not.toContain(
      'the agreement and payment are directly between you',
    );
  });

  it('r6 baseline entries removed', () => {
    const baseline = JSON.parse(
      fs.readFileSync(
        path.join(root, 'tools', 'frontend-harness-baseline.json'),
        'utf-8',
      ),
    ) as Record<string, string[]>;
    expect(baseline['r6-inplace-i18n-harness.html']).toBeUndefined();
  });
});

describe('P2-2 doctors hero opens on first day with a slot', () => {
  it('hero date falls forward only without an explicit pick', () => {
    const s = seg(
      'function dnDoctorsTxHeroHTML(){',
      'function doctorsExtraHTML(){',
    );
    expect(s).toContain('dnDocFirstAvailDate(cur)');
    expect(s).toContain('explicitDate');
    expect(s).toContain('autoAdvanced');
    // slots render for the same date the date input shows
    expect(s).toContain('date:date');
  });

  it('availability mirrors docSlotsHTML gates', () => {
    const s = seg(
      'function dnDocDayHasAvail(',
      'function dnDoctorsTxHeroHTML(){',
    );
    for (const needle of [
      'isDoctorDayOff',
      'vendorClosed',
      'bookingDateTime(date, from) <= new Date()',
      'w6SlotOutsideWH',
      'medConflict',
    ]) {
      expect(s).toContain(needle);
    }
  });
});

describe('P2-3 offline banner does not shift layout', () => {
  it('banner is a fixed, non-interactive overlay', () => {
    const s = seg(
      'function dnOfflineBanner(show){',
      "window.addEventListener('offline'",
    );
    expect(s).toContain('position:fixed');
    expect(s).toContain('pointer-events:none');
    expect(s).not.toContain('position:static');
  });
});

describe('P2-4 splash chrome is not mixed-language in EN', () => {
  it('applyCitySettings writes chrome in the active language', () => {
    const s = seg('function applyCitySettings(){', 'function defaultState(){');
    expect(s).toContain("dnLang()==='en'");
    expect(s).toContain('The comprehensive service platform for Diarb Negm');
    expect(s).toContain('everything you need in one place');
  });

  it('generated Arabic sub-line is in DICT for in-place switches', () => {
    expect(HTML).toContain(
      `'المنصة الخدمية الشاملة لديرب نجم والقرى التابعة — محافظة الشرقية':'The comprehensive service platform for Diarb Negm and its affiliated villages — Sharqia Governorate'`,
    );
  });
});

describe('P2-5 keyboard focus outline on search/field inputs', () => {
  it('focus-visible ring restored after the outline:0 rules', () => {
    expect(HTML).toContain(
      '.search-box input:focus-visible{outline:3px solid var(--gold);outline-offset:2px}',
    );
    expect(HTML).toContain(
      '.field input:focus-visible,.field select:focus-visible,.field textarea:focus-visible{outline:3px solid var(--green-600);outline-offset:1px}',
    );
    // the restoring rules come after the suppressing search rule
    expect(HTML.indexOf('.search-box input:focus-visible')).toBeGreaterThan(
      HTML.indexOf('.search-box input{flex:1'),
    );
  });
});

describe('chromium-ux enter() waits for splash enable/hide', () => {
  it('polls splash state instead of clicking a disabled ابدأ', () => {
    const ux = fs.readFileSync(
      path.join(root, 'tools', 'chromium-ux.mjs'),
      'utf-8',
    );
    const s = ux.slice(ux.indexOf('async function enter()'));
    expect(s).toContain("sp.classList.contains('hide')");
    expect(s).toContain('!b.disabled');
  });
});

describe('overlap over-cast: vendors.ownerId is uuid, not varchar', () => {
  // Proven on the isolated seeded stack 2026-12-21: boot heal
  // [seed-arrears-reset] failed with `text = uuid` because
  // abdaa000 cast u.id::text against vendors."ownerId", which is
  // uuid in fresh-schema-convergence.sql and the synchronize
  // schema. Both sides ::text works for either column type.
  it('all four ownerId joins are direct uuid=uuid (no one-sided cast)', () => {
    for (const rel of [
      'admin/admin.module.ts',
      'catalog/catalog.module.ts',
      'people/people.module.ts',
    ]) {
      const body = fs.readFileSync(path.join(__dirname, rel), 'utf-8');
      expect(body).not.toContain('u.id::text = v."ownerId" AND');
      expect(body).not.toContain('u.id::text = v."ownerId"\n');
      expect(body).not.toContain('v."ownerId" = u.id::text');
      expect(
        body.includes('"ownerId" = u.id') ||
          body.includes('u.id = v."ownerId"'),
      ).toBe(true);
      expect(body).not.toContain('"ownerId"::text = u.id::text');
      expect(body).not.toContain('u.id::text = v."ownerId"::text');
    }
  });
});

describe('P2-2/P2-3 evening + overlay follow-ups (harness-proven)', () => {
  it('field/outings booking defaults to first day with a slot', () => {
    expect(HTML).toContain('function dnBkFirstAvailDate(b){');
    expect(HTML).toContain('dnBkFirstAvailDate(b) : dateISO(0)');
    expect(HTML).not.toContain('BK = {biz:b.id, date:dateISO(0)');
  });

  it('toast zone is a fixed overlay, not in-flow', () => {
    expect(HTML).toContain('.toast-zone{position:fixed;z-index:420;');
    expect(HTML).not.toContain('.toast-zone{position:static');
  });

  it('baseline shrunk to i18n only (r3/r5/r6 now pass)', () => {
    const baseline = JSON.parse(
      fs.readFileSync(
        path.join(root, 'tools', 'frontend-harness-baseline.json'),
        'utf-8',
      ),
    ) as Record<string, string[]>;
    expect(Object.keys(baseline)).toEqual(['i18n-harness.html']);
  });
});
