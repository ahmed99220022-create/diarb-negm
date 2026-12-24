// Fail-closed public gates outside the assistant (2026-12-23).
// Synthetic only: extracts the real frontend functions/lines and
// executes them. Absent/unknown reviewStatus must hide, explicit
// 'approved' (every legitimate producer sets it: server mappers,
// owner approval, migratePhase12 local seed, local creation is
// 'pending') must show. A referenced-but-absent activity hides
// doctors/jobs/ads in search and jobs in the assistant.
import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const lineWith = (needle: string) => {
  const l = html.split('\n').find((x) => x.includes(needle));
  if (!l) throw new Error(`missing ${needle}`);
  return l;
};

const BAD: unknown[] = [
  undefined,
  null,
  '',
  'pending',
  'rejected',
  'stopped',
  'banned',
  'APPROVED',
  'garbage',
  0,
  false,
];

function gates() {
  // Extracted frontend gates run in an isolated vm context (only the
  // named helpers are in scope), not via the Function constructor.
  return runInNewContext(
    `${lineWith('var dnBizPublic = function')}
     ${lineWith('function prodVisible(p)')}
     ${lineWith('function asstBizPublic(b)')}
     ({ dnBizPublic, prodVisible, asstBizPublic });`,
    { catOf: () => ({ enabled: true }) },
  ) as unknown as {
    dnBizPublic: (b: unknown) => boolean;
    prodVisible: (p: unknown) => boolean;
    asstBizPublic: (b: unknown) => boolean;
  };
}

describe('fail-closed public gates 2026-12-23', () => {
  it('dnBizPublic/prodVisible: only explicit approved + active shows', () => {
    const { dnBizPublic, prodVisible } = gates();
    for (const reviewStatus of BAD) {
      expect(dnBizPublic({ active: true, cat: 'food', reviewStatus })).toBe(
        false,
      );
      expect(prodVisible({ active: true, reviewStatus })).toBe(false);
    }
    expect(
      dnBizPublic({ active: true, cat: 'food', reviewStatus: 'approved' }),
    ).toBe(true);
    expect(prodVisible({ active: true, reviewStatus: 'approved' })).toBe(true);
    expect(
      dnBizPublic({ active: false, cat: 'food', reviewStatus: 'approved' }),
    ).toBe(false);
    expect(prodVisible({ active: false, reviewStatus: 'approved' })).toBe(
      false,
    );
    expect(dnBizPublic(null)).toBe(false);
    expect(prodVisible(null)).toBe(false);
    expect(prodVisible(undefined)).toBe(false);
  });

  it('search lines: absent activity hides doctor/job/ad, approved shows', () => {
    const { dnBizPublic } = gates();
    const biz = {
      id: 'b1',
      cat: 'food',
      active: true,
      reviewStatus: 'approved',
    };
    const run = (needle: string, S: unknown, bizOf: (id: string) => unknown) =>
      runInNewContext(`${lineWith(needle)} ${needle.split(' ')[1]};`, {
        S,
        bizOf,
        dnBizPublic,
        dnCatOn: () => true,
        matchAr: (s: unknown) => !!s,
        adIsLive: () => true,
        q: 'x',
      }) as unknown as unknown[];
    const found = (id: string) => (id === 'b1' ? biz : null);
    expect(
      run('var docRes =', { doctors: [{ biz: 'gone', name: 'x' }] }, found),
    ).toHaveLength(0);
    expect(
      run('var docRes =', { doctors: [{ biz: 'b1', name: 'x' }] }, found),
    ).toHaveLength(1);
    expect(
      run('var jobRes =', { jobsList: [{ biz: 'gone', title: 'x' }] }, found),
    ).toHaveLength(0);
    expect(
      run('var jobRes =', { jobsList: [{ biz: '', title: 'x' }] }, found),
    ).toHaveLength(0);
    expect(
      run('var jobRes =', { jobsList: [{ biz: 'b1', title: 'x' }] }, found),
    ).toHaveLength(1);
    expect(
      run(
        'var adRes =',
        { adCampaigns: [{ biz: 'gone', title: 'x', status: 'active' }] },
        found,
      ),
    ).toHaveLength(0);
    expect(
      run(
        'var adRes =',
        { adCampaigns: [{ biz: 'b1', title: 'x', status: 'active' }] },
        found,
      ),
    ).toHaveLength(1);
    // biz-less customer ad stays governed by adIsLive alone
    expect(
      run(
        'var adRes =',
        { adCampaigns: [{ biz: '', title: 'x', status: 'active' }] },
        found,
      ),
    ).toHaveLength(1);
    for (const reviewStatus of BAD) {
      expect(
        run(
          'var prodRes = S.products.filter(function(p){ if(p.active===false',
          { products: [{ biz: 'b1', name: 'x', active: true, reviewStatus }] },
          found,
        ),
      ).toHaveLength(0);
    }
    expect(
      run(
        'var prodRes = S.products.filter(function(p){ if(p.active===false',
        {
          products: [
            { biz: 'b1', name: 'x', active: true, reviewStatus: 'approved' },
          ],
        },
        found,
      ),
    ).toHaveLength(1);
    expect(
      run(
        'var prodRes = S.products.filter(function(p){ if(p.active===false',
        {
          products: [
            { biz: 'gone', name: 'x', active: true, reviewStatus: 'approved' },
          ],
        },
        found,
      ),
    ).toHaveLength(0);
  });

  it('asstJobsAnswer: missing/not-approved activity hides the job', () => {
    const start = html.indexOf('function asstJobsAnswer()');
    const end = html.indexOf('function w15OwnedCats()', start);
    const src = html.slice(start, end);
    const biz = {
      id: 'b1',
      cat: 'jobs',
      active: true,
      reviewStatus: 'approved',
    };
    const answer = (jobsList: unknown[]) =>
      runInNewContext(
        `${lineWith('function asstBizPublic(b)')}
         ${src}
         asstJobsAnswer();`,
        {
          S: { jobsList },
          bizOf: (id: string) => (id === 'b1' ? biz : null),
          catOf: () => ({ enabled: true }),
          escU: (s: string) => s,
          esc: (s: string) => s,
          egp: (n: number) => String(n),
          asstNoResult: () => 'NONE',
        },
      ) as unknown as string;
    expect(
      answer([{ biz: 'gone', title: 'T', employer: 'E', salary: 1 }]),
    ).toBe('NONE');
    expect(answer([{ biz: '', title: 'T', employer: 'E', salary: 1 }])).toBe(
      'NONE',
    );
    expect(answer([{ title: 'T', employer: 'E', salary: 1 }])).toBe('NONE');
    expect(
      answer([{ biz: 'b1', title: 'T', employer: 'E', salary: 1 }]),
    ).toContain('T');
  });
});
