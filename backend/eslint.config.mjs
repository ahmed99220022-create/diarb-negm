// The canonical ESLint config lives at the repo root
// (../eslint.config.mjs) so that files outside backend/
// (frontend/sw.js, tools/, load/, perf-evidence/) are inside the
// config base path and really linted. Running ESLint from backend/
// with this file lints backend/ only; the full-scope gate is
// `npm run lint` in backend/ (it cds to the repo root first, because
// the flat-config base path follows the cwd) or ESLint run from the
// repo root. See docs/lint-scope.md.
export { default } from '../eslint.config.mjs';
