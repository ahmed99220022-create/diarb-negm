// R2-OBS-DOUBLE-SUBMIT — static pins for the FRONTEND half of the
// double-submit fix (the server half is exercised over HTTP by
// test/r2fix-concurrency.e2e-spec.ts). The single-file frontend
// cannot be driven by the HTTP suites, so the contract is pinned by
// source inspection, same pattern as fix-r2-courier-frontend.spec.ts:
//  1. one idempotency key per purchase intent (scope + fingerprint),
//     cleared only on confirmed success;
//  2. every order-creating submit (checkout, Rx, medicine, open
//     request) sends the key and holds an in-flight dnSubmitLock;
//  3. the checkout deliveryGroupId is minted once per checkout
//     context, not per click.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('R2-OBS-DOUBLE-SUBMIT — frontend idempotency pins', () => {
  it('dnIdemKey is stable per scope+fingerprint and dnIdemClear drops it', () => {
    expect(HTML).toContain('function dnIdemKey(scope, fingerprint)');
    // Team B: keys persist across reload (localStorage, hashed
    // fingerprint) — see offline-queue.spec.ts for executed behaviour.
    expect(HTML).toContain(
      'cur.h === h || cur.h === dnIdemHashLegacy(fingerprint)',
    );
    expect(HTML).toContain("var DN_IDEM_KEYS_KEY = 'dn-idem-keys-v1';");
    expect(HTML).toContain('function dnIdemClear(scope)');
  });

  it('checkout holds the in-flight lock, one group id per checkout, per-vendor key', () => {
    expect(HTML).toContain("if(dnSubmitLock('checkout'))");
    expect(HTML).toContain("dnSubmitUnlock('checkout')");
    expect(HTML).toContain('if(ctx && !ctx.__groupId)');
    expect(HTML).toContain(
      "idempotencyKey: dnIdemKey('checkout:' + bid, _idemFp)",
    );
    expect(HTML).toContain("dnIdemClear('checkout:' + bid)");
  });

  it('Rx, medicine and open-request submits send a key under a lock', () => {
    expect(HTML).toContain("dnSubmitLock('rx-submit')");
    expect(HTML).toContain("idempotencyKey: dnIdemKey('rx',");
    expect(HTML).toContain("dnSubmitLock('med-order')");
    expect(HTML).toContain("idempotencyKey: dnIdemKey('med',");
    expect(HTML).toContain("dnSubmitLock('open-request')");
    expect(HTML).toContain("idempotencyKey: dnIdemKey('open-request',");
  });

  it('every /orders create post carries an idempotencyKey', () => {
    const posts = HTML.match(/dnCreatePost\('\/orders', body\)/g) ?? [];
    expect(posts.length).toBe(3);
    const keyed = HTML.match(/idempotencyKey: dnIdemKey\(/g) ?? [];
    // checkout + Rx + medicine + open request + 5 owner-payment intents (finance audit #21)
    expect(keyed.length).toBe(12); // +1 waitlist/join intent // +1 booking create (sections audit offline idempotency) +1 ticket create (gap ops G complaint idempotency)
  });
});
