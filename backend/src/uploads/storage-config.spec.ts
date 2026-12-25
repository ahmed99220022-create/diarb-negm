// LEG-B2-49 — cfg.url bare-origin unit tests (test-only, added at
// the format-only rebuild after Claude's port review: the cfg.url
// behaviour change previously had no committed spec, only a local
// node extraction). storageConfig() is not exported; the public
// surface is UploadsService.configured(). A configured SUPABASE_URL
// carrying userinfo, a path, query or fragment, or a non-https
// scheme (loopback http excepted, for local test doubles), must
// read as UNCONFIGURED (fail closed) — never interpolated into
// storage URLs. No network, no real credentials.
// STATUS: jest NOT RUN locally (light verification only); external
// CI on the frozen hotfix SHA is the proof step.
import { UploadsService } from './uploads.module';

describe('storageConfig via configured() — bare origin only (LEG-B2-49)', () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    // JWT-shaped dummy key so the non-JWT warning stays silent.
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'aaa.bbb.ccc';
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it.each([
    'https://example-ref.supabase.co',
    'https://example-ref.supabase.co/', // trailing slash: still bare
    'http://127.0.0.1:54321', // loopback http: local test double
    'http://localhost:54321',
  ])('configured: %s', (url) => {
    process.env.SUPABASE_URL = url;
    expect(new UploadsService().configured()).toBe(true);
  });

  it.each([
    'https://example-ref.supabase.co/storage/v1', // path
    // note: '/..' is NOT here — the URL parser normalizes it to
    // the root pathname, i.e. the same bare origin (verified by
    // node extraction 2026-12-26); it cannot relocate anything.
    'https://example-ref.supabase.co/?x=1', // query
    'https://example-ref.supabase.co/#frag', // fragment
    'https://user@example-ref.supabase.co', // userinfo
    'http://example-ref.supabase.co', // non-https, non-loopback
    'ftp://example-ref.supabase.co', // non-https scheme
    'not-a-url',
    '',
  ])('unconfigured (fail closed): %s', (url) => {
    process.env.SUPABASE_URL = url;
    expect(new UploadsService().configured()).toBe(false);
  });
});
