// @ts-check
// Canonical lint config for the whole repo (Hassan lint-outside-src
// closure, 2026-12-18). backend/eslint.config.mjs re-exports this so
// `npm run lint` in backend/ and a repo-root eslint run share rules.
//
// Scope:
// - TypeScript (backend/src + backend/test): full
//   recommendedTypeChecked with projectService, unchanged rules.
// - Plain JS/MJS/CJS (backend/tools, tools/, load/, perf-evidence/,
//   frontend/sw.js, this config): eslint recommended + prettier.
//   Type-checked rules cannot run on files outside the TS project
//   (projectService fatals on them), so disableTypeChecked applies
//   to JS only; every non-type rule stays on.
//
// Packages live in backend/node_modules (no root install), so they
// are resolved through backend/package.json.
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

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

export default tseslint.config(
  {
    ignores: ['backend/dist/**', 'backend/node_modules/**'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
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
        tsconfigRootDir: path.join(repoRoot, 'backend'),
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: {
      sourceType: 'module',
    },
  },
  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
    },
    rules: {
      // require() is the module system of these CommonJS files;
      // the rule targets TypeScript import style.
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // ESM entry points that keep a .js extension.
    files: [
      'eslint.config.mjs',
      'backend/eslint.config.mjs',
      'load/k6/**/*.js',
    ],
    languageOptions: {
      sourceType: 'module',
    },
  },
  {
    files: ['load/k6/**/*.js'],
    languageOptions: {
      globals: {
        __ENV: 'readonly',
        __VU: 'readonly',
        __ITER: 'readonly',
      },
    },
  },
  {
    files: ['frontend/sw.js'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
      sourceType: 'script',
    },
  },
);
