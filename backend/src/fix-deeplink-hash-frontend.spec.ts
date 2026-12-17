// Deep link on direct entry (live check 2026-12-10 on 0fc6475):
// opening .../#cat/cars in a new tab loaded the current app, but
// after the splash it showed home while the URL still said
// #cat/cars (same on reload). In-app navigation to cars worked.
// Root cause: D6 history integration wrote hashes on navigation
// (navHash/pushNavState) but deliberately IGNORED the hash on load,
// and enterApp() only hid the splash. Shared links (Facebook etc.)
// therefore never landed on their section.
//
// Fix: parseNavHash (inverse of navHash) + applyNavHash, called from
// enterApp() after the splash, plus a hashchange listener for a
// link pasted while the app is already open.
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

const NAV_SRC = slice(
  'function navHash(){',
  "window.addEventListener('popstate'",
);

interface NavView {
  page: string;
  cat: string | null;
  biz: string | null;
  q: string;
}
interface NavState {
  view: NavView;
}
interface NavSandbox {
  view: NavView;
  location: { hash: string };
  [key: string]: unknown;
}
function makeCtx(hash: string) {
  const calls: {
    renders: number;
    replaced: Array<{ st: NavState; url: string }>;
    pushed: Array<{ st: NavState; url: string }>;
    scrolled: number;
  } = { renders: 0, replaced: [], pushed: [], scrolled: 0 };
  const listeners: Record<string, () => void> = {};
  const sandbox: NavSandbox = {
    console,
    view: { page: 'home', cat: null, biz: null, q: '' },
    S: { isOwner: false },
    actingAs: null,
    location: { hash },
    history: {
      replaceState: (st: NavState, _t: string, url: string) =>
        calls.replaced.push({ st, url }),
      pushState: (st: NavState, _t: string, url: string) =>
        calls.pushed.push({ st, url }),
    },
    render: () => {
      calls.renders++;
    },
    window: {
      addEventListener: (ev: string, fn: () => void) => {
        listeners[ev] = fn;
      },
      scrollTo: () => {
        calls.scrolled++;
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(NAV_SRC, ctx);
  return { ctx, sandbox, calls, listeners };
}

describe('deep link hash routing (frontend)', () => {
  it('enterApp applies the shared hash after the splash', () => {
    const enter = slice('function enterApp(){', '\nfunction setRole');
    expect(enter).toContain('applyNavHash(true)');
  });

  it('#cat/cars lands on the cars section, state bound via replaceState', () => {
    const { ctx, sandbox, calls } = makeCtx('#cat/cars');
    const ok = vm.runInContext('applyNavHash(true)', ctx) as boolean;
    expect(ok).toBe(true);
    expect(sandbox.view).toEqual({
      page: 'cat',
      cat: 'cars',
      biz: null,
      q: '',
    });
    expect(calls.renders).toBe(1);
    expect(calls.replaced).toHaveLength(1);
    expect(calls.replaced[0].url).toBe('#cat/cars');
    expect(calls.replaced[0].st.view.cat).toBe('cars');
    expect(calls.pushed).toHaveLength(0);
  });

  it('parses biz/search/map/mine/home and round-trips navHash', () => {
    const { ctx } = makeCtx('');
    const parse = (h: string) =>
      vm.runInContext(`parseNavHash(${JSON.stringify(h)})`, ctx) as NavView;
    expect(parse('#biz/b-123')).toEqual({
      page: 'biz',
      biz: 'b-123',
      cat: null,
      q: '',
    });
    expect(parse('#search?q=%D8%B3%D9%8A%D8%A7%D8%B1%D8%A9')).toEqual({
      page: 'search',
      cat: null,
      biz: null,
      q: 'سيارة',
    });
    expect(parse('#map').page).toBe('map');
    expect(parse('#mine').page).toBe('mine');
    expect(parse('#home').page).toBe('home');
  });

  it('empty/unknown hash does not route (normal open behaviour)', () => {
    for (const h of ['', '#', '#nonsense', '#cat', '#admin/xyz']) {
      const { ctx, sandbox, calls } = makeCtx(h);
      expect(vm.runInContext('applyNavHash(true)', ctx) as boolean).toBe(false);
      expect(sandbox.view.page).toBe('home');
      expect(calls.renders).toBe(0);
    }
  });

  it('hashchange routes a link pasted while the app is open', () => {
    const { sandbox, listeners } = makeCtx('');
    expect(typeof listeners.hashchange).toBe('function');
    sandbox.location.hash = '#cat/cars';
    listeners.hashchange();
    expect(sandbox.view).toEqual({
      page: 'cat',
      cat: 'cars',
      biz: null,
      q: '',
    });
  });
});
