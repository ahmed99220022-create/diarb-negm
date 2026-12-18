// Inline-JS audit (Hassan item 5, 2026-12-18): submitRx in
// frontend/index.html referenced an undefined `fname` when building
// the Rx order body, so every prescription submission threw a
// ReferenceError inside the promise chain and never reached
// POST /orders. Behavioural check in the csp-xss-dynamic pattern:
// run the real submitRx from the shipped file in a vm with stubs
// and assert the order post happens with the typed note.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extractSubmitRx(): string {
  const start = HTML.indexOf('\nfunction submitRx(){');
  if (start < 0) throw new Error('function submitRx not found');
  const end = HTML.indexOf('\n/* ---------- 2. Education', start);
  if (end < 0) throw new Error('submitRx end marker not found');
  return HTML.slice(start, end);
}

describe('submitRx (inline JS) reaches the server', () => {
  it('posts the Rx order with the note instead of throwing', async () => {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const toasts: string[] = [];
    const sandbox: Record<string, unknown> = {
      guardCustomerAction: () => false,
      document: {
        getElementById: (id: string) =>
          id === 'rx-biz'
            ? { value: 'pharmacy-1' }
            : id === 'rx-note'
              ? { value: 'باراسيتامول 500' }
              : null,
      },
      imgVal: () => 'data:image/png;base64,AAAA',
      addressById: () => null,
      defaultAddress: () => ({ zone: 'z1' }),
      w3AccountPhone: () => '01000000000',
      w3AddressPlace: () => 'ديرب نجم',
      dnSubmitLock: () => false,
      dnSubmitUnlock: () => undefined,
      dnIdemClear: () => undefined,
      dnIdemKey: (kind: string, seed: string) => `${kind}:${seed.length}`,
      w3EnsureServerAddress: () => Promise.resolve('addr-1'),
      dnCreatePost: (url: string, body: Record<string, unknown>) => {
        posts.push({ url, body });
        return Promise.resolve({ id: 'ord-1' });
      },
      w3MirrorRxOrder: () => null,
      pushHistory: () => undefined,
      addLog: () => undefined,
      notify: () => undefined,
      bizOf: () => ({ name: 'صيدلية' }),
      addressText: () => 'عنوان',
      clearImg: () => undefined,
      saveState: () => undefined,
      w8RefreshAndRender: () => undefined,
      render: () => undefined,
      toast: (msg: string) => {
        toasts.push(msg);
      },
      srvErrMsg: (err: Error) => err.message,
    };
    vm.createContext(sandbox);
    vm.runInContext(extractSubmitRx(), sandbox);
    const submitRx = sandbox.submitRx as () => void;
    submitRx();
    // Flush the promise chain.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/orders');
    expect(String(posts[0].body.notes)).toContain('باراسيتامول 500');
    expect(String(posts[0].body.notes)).not.toContain('undefined');
    expect(toasts.join(' ')).not.toContain('fname');
  });
});
