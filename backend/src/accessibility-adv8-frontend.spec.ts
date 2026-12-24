// Accessibility adv8 re-check (2026-12-22) on stage4 4b1c8b0a:
// A8-01 native confirm and A8-06 bell destinations were already closed
// there; this spec pins the genuinely-open fixes (A8-02..A8-05,
// A8-07..A8-09) so they cannot silently regress.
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

describe('A8-01/A8-06 already closed on the stage4 base', () => {
  it('no native confirm/prompt call sites remain', () => {
    expect(html).not.toContain('window.confirm(');
    expect(html).not.toContain('window.prompt(');
    const calls = html.match(/(?<![\w.])confirm\(|(?<![\w.])prompt\(/g) ?? [];
    expect(calls.length).toBeLessThanOrEqual(3); // explanatory comments
    expect(html).toContain('if(!await dnConfirm(dnPickContent(');
  });

  it('bell notifications open their destination; previews link to centre', () => {
    expect(html).toContain('function dnNotifOpenButton(n)');
    expect(
      (html.match(/onclick="openNotifications\(\)">فتح مركز الإشعارات/g) ?? [])
        .length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe('A8-02 dnAsk naming + toast above the dialog', () => {
  it('alertdialog is labelled and described by title and message', () => {
    const ask = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(ask).toContain(
      'role="alertdialog" aria-modal="true" aria-labelledby="dn-ask-title" aria-describedby="dn-ask-msg"',
    );
    expect(ask).toContain('<h3 id="dn-ask-title">');
    expect(ask).toContain('<p class="dn-ask-msg" id="dn-ask-msg">');
  });

  it('toast/banner zones sit above dnAsk (500), not under it', () => {
    expect(html).toContain(
      'body.page-open .toast-zone{position:fixed;z-index:520;',
    );
    expect(html).toContain(
      'body.page-open #dnInlineBannerZone{position:fixed;z-index:515;',
    );
    expect(html).toContain(
      '.dn-ask-overlay{position:fixed;inset:0;z-index:500;',
    );
  });
});

describe('A8-03 disclosure state is machine-readable', () => {
  it('pf-more button exposes aria-expanded/controls and toggles it', () => {
    expect(html).toContain(
      'id="pf-more-btn" aria-expanded="\'+(_pfMoreOpen?\'true\':\'false\')+\'" aria-controls="pf-more"',
    );
    expect(html).toContain(
      "btn.setAttribute('aria-expanded', open ? 'true' : 'false');",
    );
  });
});

describe('A8-04 focus ring contrast', () => {
  it('general and radio-card focus rings use --green-600, not gold', () => {
    expect(html).not.toContain(
      '[tabindex]:not([tabindex="-1"]):focus-visible{outline:3px solid var(--gold)',
    );
    expect(html).toContain(
      '.dn-out-book .radio-card:has(input:focus-visible){outline:3px solid var(--green-600);outline-offset:2px}',
    );
  });
});

describe('A8-05 toast timer pauses on hover/focus', () => {
  it('dnToastTimer pauses and resumes with the remaining time', () => {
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
          '\nthis.dnToastTimer = dnToastTimer;',
        sandbox,
      );
      const expire = jest.fn();
      const t = (
        sandbox.dnToastTimer as (
          d: unknown,
          ms: number,
          fn: () => void,
        ) => { clear: () => void }
      )(el, 1000, expire);
      jest.advanceTimersByTime(400);
      listeners['focusin']();
      jest.advanceTimersByTime(5000);
      expect(expire).not.toHaveBeenCalled();
      listeners['focusout']({ relatedTarget: null });
      jest.advanceTimersByTime(599);
      expect(expire).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(expire).toHaveBeenCalledTimes(1);
      t.clear();
    } finally {
      jest.useRealTimers();
    }
  });

  it('both toast and undo toast use the pausable timer', () => {
    // definition + toast + undo toast
    expect((html.match(/dnToastTimer\(d,/g) ?? []).length).toBe(3);
    expect(html).not.toContain('clearTimeout(timer); try{ d.remove()');
  });
});

describe('A8-07 labels + autocomplete for own data', () => {
  it('oc-other is named; address/profile fields carry autocomplete', () => {
    expect(html).toContain(
      '<input id="oc-other" type="text" maxlength="40" aria-label="نوع المكان (نص حر)"',
    );
    for (const pin of [
      'id="af-gov" autocomplete="address-level1"',
      'id="af-city" autocomplete="address-level2"',
      'id="af-district" autocomplete="address-level3"',
      'id="af-street" autocomplete="street-address"',
      'id="af-phone" autocomplete="tel"',
      'id="cs-name" autocomplete="name"',
      'id="cs-phone" autocomplete="tel"',
      'id="ap-name" autocomplete="name"',
      'id="ap-phone" autocomplete="tel"',
      'id="oa-phone" autocomplete="tel"',
    ]) {
      expect(html).toContain(pin);
    }
  });
});

describe('A8-08 small text floor', () => {
  it('no .72rem text remains; chat meta is not faded', () => {
    expect(html).not.toContain('font-size:.72rem');
    expect(html).toContain('.chat-meta{font-size:.82rem;margin-top:2px}');
    expect(html).toContain('font-size:clamp(.75rem,2.6vw,.85rem)');
  });
});

describe('A8-09 tab buttons: arrow-key navigation, honest semantics', () => {
  it('delegated handler moves focus RTL-aware without fake tablist', () => {
    const nav = slice('/* A8-09:', 'function toast(msg, err){');
    expect(nav).toContain("t.classList.contains('tab-btn')");
    expect(nav).toContain("ev.key === 'ArrowLeft'");
    expect(nav).toContain("ev.key === 'Home'");
    expect(nav).toContain('tabs[next].focus()');
    expect(html).not.toContain('role="tablist"');
  });
});
