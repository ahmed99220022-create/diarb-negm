// @ts-check
// Canonical ESLint flat config for the whole repo (2026-12-18, lint
// outside backend/src). It lives at the repo root so files outside
// backend/ (frontend/sw.js, tools/, load/, perf-evidence/) are inside
// the config base path and really linted instead of silently ignored
// as "outside of base path". backend/eslint.config.mjs re-exports
// this file for backend-only runs. See docs/lint-scope.md.
//
// The only Node package in the repo is backend/ (no root
// package.json/node_modules), so the ESLint packages are resolved
// through backend/package.json instead of duplicating devDependencies
// at the root.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(
  new URL('./backend/package.json', import.meta.url),
);
const eslint = require('@eslint/js');
const eslintPluginPrettierRecommended = require('eslint-plugin-prettier/recommended');
const globals = require('globals');
const tseslint = require('typescript-eslint');

const backendDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'backend',
);

export default tseslint.config(
  {
    // Generated output only. Nothing hand-written is ignored:
    // eslint.config.mjs itself is linted (it used to be ignored).
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**'],
  },
  eslint.configs.recommended,
  // Type-checked rules apply to TypeScript only. Applying them to
  // plain JS made every backend/tools file a fatal parsing error
  // ("not found by the project service"), i.e. NOT RUN.
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: config.files ?? ['**/*.ts'],
  })),
  eslintPluginPrettierRecommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: backendDir,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
    },
  },
  {
    // Plain CommonJS: backend/tools/*.js, perf-evidence/*.cjs.
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: {
      globals: { ...globals.node },
      sourceType: 'commonjs',
    },
  },
  {
    // ES modules: tools/*.mjs, load/*.mjs, backend/tools/*.mjs,
    // perf-evidence/*.mjs and the eslint configs themselves.
    files: ['**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node },
      sourceType: 'module',
    },
  },
  {
    // k6 scripts are ES modules run by the k6 runtime, which
    // injects __ENV/__VU/__ITER (not Node globals).
    files: ['**/load/k6/**/*.js'],
    languageOptions: {
      globals: {
        __ENV: 'readonly',
        __VU: 'readonly',
        __ITER: 'readonly',
      },
      sourceType: 'module',
    },
  },
  {
    // Service worker: self/caches/clients come from the
    // serviceworker global scope, not Node or window.
    files: ['**/frontend/sw.js'],
    languageOptions: {
      globals: { ...globals.serviceworker },
      sourceType: 'script',
    },
  },
  {
    rules: {
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
    },
  },
);
