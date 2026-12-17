import { isProductionLike, resolveSynchronize } from './db-config';

describe('resolveSynchronize (db hardening)', () => {
  it('defaults ON outside production (local dev / CI)', () => {
    expect(resolveSynchronize({})).toBe(true);
    expect(resolveSynchronize({ NODE_ENV: 'test' })).toBe(true);
    expect(resolveSynchronize({ NODE_ENV: 'development' })).toBe(true);
  });

  it('defaults OFF in production-like environments (env unset = Railway today)', () => {
    expect(resolveSynchronize({ NODE_ENV: 'production' })).toBe(false);
    expect(resolveSynchronize({ RAILWAY_DEPLOYMENT_ID: 'dep-1' })).toBe(false);
    expect(resolveSynchronize({ RAILWAY_ENVIRONMENT_NAME: 'production' })).toBe(
      false,
    );
  });

  it('explicit false always wins', () => {
    expect(resolveSynchronize({ DB_SYNCHRONIZE: 'false' })).toBe(false);
    expect(
      resolveSynchronize({ DB_SYNCHRONIZE: 'false', NODE_ENV: 'production' }),
    ).toBe(false);
  });

  it('explicit true works outside production (docker-compose / CI stack)', () => {
    expect(
      resolveSynchronize({ DB_SYNCHRONIZE: 'true', NODE_ENV: 'test' }),
    ).toBe(true);
    expect(resolveSynchronize({ DB_SYNCHRONIZE: 'true' })).toBe(true);
  });

  it('explicit true in production needs the second deliberate opt-in', () => {
    expect(() =>
      resolveSynchronize({ DB_SYNCHRONIZE: 'true', NODE_ENV: 'production' }),
    ).toThrow(/DB_ALLOW_PROD_SYNCHRONIZE/);
    expect(() =>
      resolveSynchronize({
        DB_SYNCHRONIZE: 'true',
        RAILWAY_DEPLOYMENT_ID: 'dep-1',
      }),
    ).toThrow(/DB_ALLOW_PROD_SYNCHRONIZE/);
    expect(
      resolveSynchronize({
        DB_SYNCHRONIZE: 'true',
        NODE_ENV: 'production',
        DB_ALLOW_PROD_SYNCHRONIZE: 'true',
      }),
    ).toBe(true);
  });

  it('a typo fails closed instead of silently deciding', () => {
    expect(() => resolveSynchronize({ DB_SYNCHRONIZE: 'yes' })).toThrow(
      /must be/,
    );
    expect(() => resolveSynchronize({ DB_SYNCHRONIZE: '0' })).toThrow(
      /must be/,
    );
  });

  it('isProductionLike', () => {
    expect(isProductionLike({})).toBe(false);
    expect(isProductionLike({ NODE_ENV: 'production' })).toBe(true);
    expect(isProductionLike({ RAILWAY_DEPLOYMENT_ID: 'x' })).toBe(true);
  });
});
