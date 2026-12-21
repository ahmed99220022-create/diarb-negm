import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function slice(from: string, to: string) {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}
const NAV = slice('function navHash(){', "window.addEventListener('popstate'");
interface ReplacedCall {
  st: unknown;
  url: string;
}
function makeCtx(hash: string) {
  const calls: { renders: number; cart: number; replaced: ReplacedCall[] } = {
    renders: 0,
    cart: 0,
    replaced: [],
  };
  const sandbox: Record<string, unknown> & {
    window: {
      addEventListener: () => void;
      scrollTo: () => void;
      __dnCartOpen?: boolean;
    };
  } = {
    console,
    view: { page: 'home', cat: null, biz: null, q: '' },
    S: { isOwner: false },
    actingAs: null,
    role: 'customer',
    location: { hash },
    history: {
      replaceState: (st: unknown, _t: string, url: string) =>
        calls.replaced.push({ st, url }),
      pushState: (st: unknown, _t: string, url: string) =>
        calls.replaced.push({ st, url }),
    },
    render: () => calls.renders++,
    openCart: () => {
      calls.cart++;
      sandbox.window.__dnCartOpen = true;
    },
    window: { addEventListener: () => {}, scrollTo: () => {} },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(NAV, ctx);
  return { ctx, sandbox, calls };
}
describe('cart/checkout refresh hash', () => {
  it('parses #cart and #checkout', () => {
    const { ctx } = makeCtx('');
    expect(
      (vm.runInContext("parseNavHash('#cart')", ctx) as { page: string }).page,
    ).toBe('cart');
    expect(
      (vm.runInContext("parseNavHash('#checkout')", ctx) as { page: string })
        .page,
    ).toBe('cart');
  });
  it('refresh #cart reopens cart modal', () => {
    const { ctx, calls } = makeCtx('#cart');
    expect(vm.runInContext('applyNavHash(true)', ctx)).toBe(true);
    expect(calls.cart).toBe(1);
    expect(calls.replaced.at(-1)?.url).toBe('#cart');
  });
  it('navHash is #cart while cart open, home after close flag cleared', () => {
    const { ctx, sandbox } = makeCtx('');
    sandbox.window.__dnCartOpen = true;
    expect(vm.runInContext('navHash()', ctx)).toBe('#cart');
    sandbox.window.__dnCartOpen = false;
    expect(vm.runInContext('navHash()', ctx)).toBe('#home');
  });
  it('openCart sets hash and closeModal clears it', () => {
    expect(HTML).toContain('window.__dnCartOpen = true');
    expect(HTML).toContain('window.__dnCartOpen = false'); // U-04: close also consumes the sheet history entry
  });
});
