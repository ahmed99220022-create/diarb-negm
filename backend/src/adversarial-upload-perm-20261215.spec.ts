import { extractStoragePath } from './uploads/uploads.module';
import { effectiveToggleValue } from './option-toggles';

const U = '11111111-1111-4111-8111-111111111111';
const V = '99999999-9999-4999-8999-999999999999';
const F = '22222222-2222-4222-8222-222222222222';

describe('adversarial upload/perm 2026-12-15', () => {
  it('storage path canonical + owner only', () => {
    const url = `https://x.supabase.co/storage/v1/object/public/photos/product/${U}/${F}.jpg`;
    expect(extractStoragePath(url, [U])).toBe(`product/${U}/${F}.jpg`);
    expect(extractStoragePath(url, [V])).toBeNull();
    expect(
      extractStoragePath(
        `https://evil.example/storage/v1/object/public/photos/product/%2e%2e%2f${F}.jpg`,
      ),
    ).toBeNull();
    expect(
      extractStoragePath(
        `https://x/storage/v1/object/public/photos/product/${U}/..%2f${F}.jpg`,
      ),
    ).toBeNull();
    expect(
      extractStoragePath(
        `https://x/storage/v1/object/public/photos/product/${U}/${F}.svg`,
      ),
    ).toBeNull();
  });
  it('corrupt expiry: disable veto survives, enable does not', () => {
    expect(
      effectiveToggleValue({
        optionKey: 'x',
        scope: 'global',
        scopeId: '',
        enabled: false,
        expiresAt: 'garbage',
      }),
    ).toBe(false);
    expect(
      effectiveToggleValue({
        optionKey: 'x',
        scope: 'global',
        scopeId: '',
        enabled: true,
        expiresAt: 'garbage',
      }),
    ).toBeNull();
  });
});
