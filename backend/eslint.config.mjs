// @ts-check
// Canonical rules live in the repo-root eslint.config.mjs (covers
// backend/src, backend/test, backend/tools and the repo JS outside
// backend/). This file only re-exports them for backend-local runs.
import config from '../eslint.config.mjs';

export default config;
