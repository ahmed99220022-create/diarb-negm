// LEG-B2-49 (%2F follow-up) — raw wire check unit tests, adapted
// to the live 731ab7e2 shape: there is NO storage-preview route on
// live, so this is delete-only (34 cases, all on the delete tail).
// The helper sees req.originalUrl BEFORE Express/Nest decoding, so
// `%2F`/`%2f`/`%252F` in the storage path must be refused even
// though the decoded value would look like a valid contained path.
// STATUS: prepared 2026-12-26 on the hotfix port; jest NOT RUN
// locally (MemAvailable below threshold — no local jest/build);
// external CI on the frozen hotfix SHA is the proof step. Wire e2e
// through Express/Nest remains NOT RUN.
import { rawStoragePathHasNoPercentEncoding } from './uploads.module';

const UUID = '123e4567-e89b-12d3-a456-426614174000';

describe('rawStoragePathHasNoPercentEncoding — delete (live shape, no preview)', () => {
  it.each([
    `/admin/storage/receipt/${UUID}/${UUID}.jpg`,
    `/admin/storage/product/${UUID}/${UUID}.png?x=%20`, // % only in query: out of scope
    '/admin/storage/receipt/u1/ok.jpg',
    `/admin/storage/document/${UUID}/${UUID}.jpg`,
    '/admin/storage/avatar/u1/a-b_c.d.jpg?note=%2F', // % only in query
    '/admin/storage/rx/u1/x.jpg',
  ])('clean: %s', (u) => {
    expect(rawStoragePathHasNoPercentEncoding(u)).toBe(true);
  });
  it.each([
    '/admin/storage/receipt/u1/x%2fy.jpg',
    '/admin/storage/receipt/u1/x%2Fy.jpg',
    '/admin/storage/receipt/u1/x%252fy.jpg',
    '/admin/storage/receipt%2Fu1%2Fok.jpg',
    '/admin/storage/receipt/%2e%2e/backups/secret.enc',
    '/admin/storage/receipt/%252e%252e/backups/secret.enc',
    '/admin/storage/receipt/u1/x%2cy.jpg',
    '/admin/storage/receipt/u1/%72eceipt.jpg', // encoded legit char: still refused
    '/admin/storage/receipt/u1/x%20y.jpg',
    '/admin/storage/receipt/..%2fbackups/secret.enc',
    '/admin/storage/receipt/u1/%2e%2e%2fbackups/secret.enc',
    '/admin/storage/receipt/u1/..%5cbackups%5csecret.enc',
    '/admin/storage/receipt/u1/x.jpg%3fdownload=1',
    '/admin/storage/receipt%252fu1%252fok.jpg',
    '/admin/storage/%',
    '/admin/storage/', // empty tail
    '/admin/storage', // no tail separator
    '/admin/other/receipt/u1/ok.jpg', // prefix mismatch: fail closed
    '/admin/storage-preview?path=receipt/u1/ok.jpg', // no preview route on live
    '/admin/storage%2Freceipt/u1/ok.jpg', // encoded route prefix
    'admin/storage/receipt/u1/ok.jpg', // relative: fail closed
    'https://example.test/admin/storage/receipt/u1/ok.jpg', // absolute URL: fail closed
    `/admin/storage/receipt/u1/${'a'.repeat(4100)}.jpg`, // over length cap
    '',
    undefined,
    null,
    42,
    {},
  ])('refused: %s', (u) => {
    expect(rawStoragePathHasNoPercentEncoding(u)).toBe(false);
  });
});
