// Accessibility live-proof follow-up (2026-12-22): three P2s found live
// on 3993f986 — (1) toast hidden above dnAsk opened from home (z520 was
// page-open-only), (2) toast close/undo unreachable by Tab during dnAsk
// so its timer could expire, (3) dnAsk background not inert, focus theft
// left the dialog open with dead Escape. Pins + behavioural timer-hold.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);

function slice(startMarker: string, endMarker: string): string {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return html.slice(a, b);
}

describe('A11Y2-1 toast floats above dnAsk from anywhere', () => {
  it('dn-ask-open lifts toast/banner like page-open, above overlay 500', () => {
    expect(html).toContain(
      'body.dn-ask-open .toast-zone{position:fixed;z-index:520;',
    );
    expect(html).toContain(
      '@media (min-height:561px){body.dn-ask-open #dnInlineBannerZone{position:fixed;z-index:515;',
    );
    expect(html).toContain(
      '.dn-ask-overlay{position:fixed;inset:0;z-index:500;',
    );
    // Stage7 union: screens-ux2 fixed-overlay default (z-420,
    // above the mobile dock) supersedes the in-flow default this
    // spec was written against; dnAsk still lifts it to 520.
    // Toast-blocks-clicks remains a documented OPEN P2.
    expect(html).toMatch(/\.toast-zone\{position:fixed;z-index:420;/);
  });

  it('short screens shift the dialog up so toast cannot cover its buttons', () => {
    expect(html).toContain(
      'body.dn-ask-open:has(#toastZone:not(:empty)) .dn-ask-overlay{padding-bottom:',
    );
  });

  it('dnAskNow toggles the body class with the open count', () => {
    const ask = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(ask).toContain("document.body.classList.add('dn-ask-open')");
    expect(ask).toContain("document.body.classList.remove('dn-ask-open')");
    expect(ask).toContain('__dnAskOpenCount++');
  });
});

describe('A11Y2-2 toast timers hold while dnAsk is open', () => {
  it('existing and newly-created timers pause for the dialog, resume with remainder', () => {
    jest.useFakeTimers();
    try {
      const mkEl = () => {
        const listeners: Record<string, (ev?: unknown) => void> = {};
        return {
          listeners,
          addEventListener: (k: string, fn: (ev?: unknown) => void) => {
            listeners[k] = fn;
          },
          contains: () => false,
        };
      };
      const sandbox: Record<string, unknown> = {
        setTimeout,
        clearTimeout,
        Date,
      };
      vm.runInNewContext(
        slice('function dnToastTimer(d, ms, onExpire){', '\n/* A8-09:') +
          '\nthis.dnToastTimer = dnToastTimer; this.dnHoldToastTimers = dnHoldToastTimers;',
        sandbox,
      );
      const dnToastTimer = sandbox.dnToastTimer as (
        d: unknown,
        ms: number,
        fn: () => void,
      ) => { clear: () => void };
      const hold = sandbox.dnHoldToastTimers as (on: boolean) => void;

      const expireA = jest.fn();
      dnToastTimer(mkEl(), 1000, expireA);
      jest.advanceTimersByTime(400);
      hold(true); // dialog opens: 600ms remain, clock stops
      const expireB = jest.fn();
      dnToastTimer(mkEl(), 500, expireB); // created during dialog: held
      jest.advanceTimersByTime(60000);
      expect(expireA).not.toHaveBeenCalled();
      expect(expireB).not.toHaveBeenCalled();
      hold(false); // dialog closes: both resume with remainder
      jest.advanceTimersByTime(499);
      expect(expireB).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(expireB).toHaveBeenCalledTimes(1);
      expect(expireA).not.toHaveBeenCalled();
      jest.advanceTimersByTime(100);
      expect(expireA).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('hold composes with hover/focus pause without losing remainder', () => {
    jest.useFakeTimers();
    try {
      const listeners: Record<string, (ev?: unknown) => void> = {};
      const el = {
        addEventListener: (k: string, fn: (ev?: unknown) => void) => {
          listeners[k] = fn;
        },
        contains: () => false,
      };
      const sandbox: Record<string, unknown> = {
        setTimeout,
        clearTimeout,
        Date,
      };
      vm.runInNewContext(
        slice('function dnToastTimer(d, ms, onExpire){', '\n/* A8-09:') +
          '\nthis.dnToastTimer = dnToastTimer; this.dnHoldToastTimers = dnHoldToastTimers;',
        sandbox,
      );
      const expire = jest.fn();
      (
        sandbox.dnToastTimer as (d: unknown, ms: number, fn: () => void) => void
      )(el, 1000, expire);
      const hold = sandbox.dnHoldToastTimers as (on: boolean) => void;
      jest.advanceTimersByTime(300);
      listeners['focusin'](); // hover/focus pause at 700 remaining
      hold(true);
      listeners['focusout']({ relatedTarget: null }); // resume attempt while held
      jest.advanceTimersByTime(10000);
      expect(expire).not.toHaveBeenCalled();
      hold(false);
      jest.advanceTimersByTime(699);
      expect(expire).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(expire).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('dnAskNow holds on first open and releases on last close', () => {
    const ask = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(ask).toContain(
      'if(__dnAskOpenCount === 1) dnHoldToastTimers(true);',
    );
    expect(ask).toContain('dnHoldToastTimers(false);');
  });
});

describe('A11Y2-3 dnAsk background inert + live Escape + focus restore', () => {
  it('ask background includes splash, banner and modalZone (toastZone excluded: open16 undo reachable)', () => {
    const bg = slice(
      'function dnAskBackgroundEls(){',
      'function dnFocusableIn(',
    );
    expect(bg).toContain('#splash, #dnInlineBannerZone, #modalZone'); // stage7 union with open16
    expect(bg).toContain('header.topbar, main#app, footer.site');
    expect(bg).toContain('if(!on) dnRefreshBackgroundInert();');
  });

  it('refresh paths never un-inert the background under an open dnAsk', () => {
    const refresh = slice(
      'function dnRefreshBackgroundInert(){',
      '/* A11Y2-3:',
    );
    expect(refresh).toContain("document.querySelector('[data-dn-ask]')");
    expect(html).toContain(
      "splashBgInert(!!((mz0 && mz0.innerHTML) || document.querySelector('[data-dn-ask]')));",
    );
    expect(html).toContain(
      "if(!document.querySelector('[data-dn-ask]')){ var __bg = document.querySelectorAll(",
    );
  });

  it('Escape/Tab are document-capture in dnAskNow, removed on finish', () => {
    const ask = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(ask).toContain(
      "document.addEventListener('keydown', onDocKey, true);",
    );
    expect(ask).toContain(
      "document.removeEventListener('keydown', onDocKey, true);",
    );
    expect(ask).toContain("if(ev.key === 'Escape')");
    expect(ask).toContain(
      'if(!overlay.contains(document.activeElement) && !(tz && tz.contains(document.activeElement)))',
    );
    expect(ask).toContain('dnSetAskBackgroundInert(true);');
    expect(ask).toContain(
      'if(__dnAskOpenCount === 0) dnSetAskBackgroundInert(false);',
    );
  });

  it('focus restore falls back when the opener is gone', () => {
    const ask = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(ask).toContain('restored = document.activeElement === prevFocus;');
    expect(ask).toContain("document.querySelector('#modalZone .sheet-back')");
    expect(ask).toContain("document.getElementById('splashStartBtn')");
  });
});
