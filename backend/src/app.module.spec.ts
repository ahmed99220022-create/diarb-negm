// R56-F2b — /health must identify the running build (commit/deployment).
//
// Before this fix live /health answered a static "0.1.0" and no probe
// could tell which code — or which env-var generation — a deployment
// was actually running. Railway injects RAILWAY_GIT_COMMIT_SHA on
// GitHub-triggered deploys and always RAILWAY_DEPLOYMENT_ID.
import { HealthController, healthBuildInfo } from './app.module';
import {
  resetOpsMetricsForTest,
  setSchedulerLivenessState,
} from './reliability';

describe('healthBuildInfo (R56-F2b)', () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    resetOpsMetricsForTest();
    setSchedulerLivenessState('running');
    delete process.env.RAILWAY_GIT_COMMIT_SHA;
    delete process.env.RAILWAY_GIT_BRANCH;
    delete process.env.RAILWAY_DEPLOYMENT_ID;
    delete process.env.RAILWAY_ENVIRONMENT_NAME;
    delete process.env.BUILD_COMMIT_SHA;
    delete process.env.GIT_COMMIT_SHA;
    delete process.env.SCHEDULER_ENABLED;
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it('returns unknown commit with no Railway vars', () => {
    expect(healthBuildInfo()).toEqual({ commit: 'unknown' });
    expect(new HealthController().health()).toEqual({
      status: 'ok',
      commit: 'unknown',
      scheduler: 'enabled',
      schedulerLastSuccessAgeSeconds: null,
      boot: 'unknown',
    });
  });

  it('exposes the short commit sha, branch and deployment id', () => {
    process.env.RAILWAY_GIT_COMMIT_SHA = 'abcdef1234567890abcdef';
    process.env.RAILWAY_GIT_BRANCH = 'r56-photo';
    process.env.RAILWAY_DEPLOYMENT_ID = 'dep-123';
    expect(healthBuildInfo()).toEqual({
      commit: 'abcdef123456',
      branch: 'r56-photo',
      deployment: 'dep-123',
    });
    // Team Q minimal disclosure: deployment/branch stay server-side.
    expect(new HealthController().health()).toEqual({
      status: 'ok',
      commit: 'abcdef123456',
      scheduler: 'enabled',
      schedulerLastSuccessAgeSeconds: null,
      boot: 'unknown',
    });
  });
});
