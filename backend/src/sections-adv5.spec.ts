// adv5-sections residuals (2026-12-21): items the phase-2 section
// branches (news/education/services/food/beauty) did not cover —
// P1-3 transfer into government/news, P2-1 timed news visibility
// divergence, P2-5 binding order size.
import * as fs from 'fs';
import * as path from 'path';
import { resourcePubliclyVisible } from './category-gates';
import { newsSectionEffectivelyVisible } from './owner-options';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('adv5-sections P1-3 — directory sections publish nothing', () => {
  it('bookable resources are never publicly visible in government/news', () => {
    expect(
      resourcePubliclyVisible('approved', {
        slug: 'government',
        isActive: true,
      }),
    ).toBe(false);
    expect(
      resourcePubliclyVisible('approved', { slug: 'news', isActive: true }),
    ).toBe(false);
    expect(
      resourcePubliclyVisible('approved', {
        slug: 'education',
        isActive: true,
      }),
    ).toBe(true);
    expect(
      resourcePubliclyVisible('approved', {
        slug: 'education',
        isActive: false,
      }),
    ).toBe(false);
  });

  it('every vendor category-transfer path refuses a dirty move into government/news', () => {
    const catalog = read('catalog/catalog.module.ts');
    // updateVendorProfile + setVendorStatus + approveVendorJoin + setVendorTerms
    expect(
      catalog.match(
        /assertTransferToDirectorySectionClean\(id, (cat|targetCat)\)/g,
      ),
    ).toHaveLength(4);
    expect(catalog).toContain('isNoProductPublishCategorySlug(targetCat.slug)');
    // public product reads exclude directory sections
    expect(catalog).toContain("c.slug NOT IN ('government', 'news')");
    // product edit gate with hide-only cleanup escape
    expect(catalog).toContain('hideOnly');
  });

  it('resource edit in a directory section is refused except deactivation', () => {
    const commerce = read('commerce/commerce.module.ts');
    expect(commerce).toContain('deactivateOnly');
    expect(commerce).toContain(
      'isNoProductPublishCategorySlug(vendorCat?.slug)',
    );
  });
});

describe('adv5-sections P2-1 — timed news toggle moves public catalog reads', () => {
  const T0 = new Date('2026-12-21T12:00:00Z');
  const repoWith = (rows: Record<string, unknown>) => ({
    findOne: (opts: { where: { key: string } }) =>
      Promise.resolve(
        rows[opts.where.key] === undefined
          ? null
          : { value: rows[opts.where.key] },
      ),
  });

  it('timed OFF over an enabled base hides news; timed ON over a disabled base shows it', async () => {
    const timedOff = repoWith({
      owner_options: {
        options: {
          news_section: {
            baseEnabled: true,
            override: {
              enabled: false,
              startsAt: '2026-12-21T11:00:00Z',
              endsAt: '2026-12-21T13:00:00Z',
            },
          },
        },
      },
    });
    await expect(newsSectionEffectivelyVisible(timedOff, T0)).resolves.toBe(
      false,
    );
    const timedOn = repoWith({
      owner_options: {
        options: {
          news_section: {
            baseEnabled: false,
            override: {
              enabled: true,
              startsAt: '2026-12-21T11:00:00Z',
              endsAt: '2026-12-21T13:00:00Z',
            },
          },
        },
      },
    });
    await expect(newsSectionEffectivelyVisible(timedOn, T0)).resolves.toBe(
      true,
    );
    // after the override expires the base decides again
    await expect(
      newsSectionEffectivelyVisible(timedOn, new Date('2026-12-21T14:00:00Z')),
    ).resolves.toBe(false);
  });

  it('falls back to the legacy news_visible key before any registry write', async () => {
    await expect(
      newsSectionEffectivelyVisible(
        repoWith({ news_visible: { visible: true } }),
        T0,
      ),
    ).resolves.toBe(true);
    await expect(newsSectionEffectivelyVisible(repoWith({}), T0)).resolves.toBe(
      false,
    );
  });

  it('D24-02/03: malformed registry hides despite legacy visible=true', async () => {
    for (const owner_options of [
      'hidden',
      0,
      ['news_section'],
      { options: 'hidden' },
      { options: 0 },
      { options: ['news_section'] },
      { options: { news_section: 'off' } },
      { options: { news_section: { baseEnabled: 'yes' } } },
    ]) {
      await expect(
        newsSectionEffectivelyVisible(
          repoWith({ owner_options, news_visible: { visible: true } }),
          T0,
        ),
      ).resolves.toBe(false);
    }
    // valid store that never wrote news_section: legacy still decides
    await expect(
      newsSectionEffectivelyVisible(
        repoWith({
          owner_options: { options: {} },
          news_visible: { visible: true },
        }),
        T0,
      ),
    ).resolves.toBe(true);
  });

  it('catalog public reads consult the effective visibility', () => {
    const catalog = read('catalog/catalog.module.ts');
    expect(
      catalog.match(/newsSectionEffectivelyVisible\(/g)?.length,
    ).toBeGreaterThanOrEqual(3);
    expect(catalog).toContain('categoryPubliclyActive');
  });
});

describe('adv5-sections P2-5 — order size is binding on create and edit', () => {
  it('both paths require a listed size and reject a stray one', () => {
    const commerce = read('commerce/commerce.module.ts');
    expect(commerce).toContain('productSizes.length && !itemSizeCheck');
    expect(commerce).toContain(
      'itemSizeCheck && !productSizes.includes(itemSizeCheck)',
    );
    expect(commerce).toContain('sizes.length && !sizeCheck');
    expect(commerce).toContain('sizeCheck && !sizes.includes(sizeCheck)');
  });
});
