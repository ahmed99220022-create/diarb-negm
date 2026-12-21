'use strict';
/**
 * Jest transformer for the ESM-only dependencies (2026-12-21):
 * @nestjs/typeorm@12, @nestjs/jwt@12, @nestjs/passport@12,
 * web-push@4 and its https-proxy-agent/agent-base/
 * proxy-agent-negotiate are published as
 * ESM only, while the suites run as CommonJS. ts-jest alone cannot
 * convert them: @nestjs/typeorm/dist/common/typeorm-compat.js uses
 * `import.meta.url` (createRequire(import.meta.url)), which is a
 * syntax error in CJS output, so jest fell back to
 * "Must use import to load ES Module" and every suite importing
 * commerce/auth died at import time unless the caller happened to
 * set NODE_OPTIONS=--experimental-vm-modules.
 *
 * This transformer transpiles those packages' .js files to CJS with
 * the TypeScript compiler (same isolated-transpile semantics the
 * suites already use for src via ts-jest + isolatedModules), after
 * rewriting the only ESM-only constructs they contain:
 *   import.meta.url     -> module.require('node:url').pathToFileURL(__filename).href
 *   import.meta.dirname -> __dirname
 *   import.meta.filename-> __filename
 * and renaming the ESM `const require = createRequire(...)` idiom,
 * which collides with the CJS wrapper's `require` parameter.
 * In the emitted CJS, `require`/`__filename`/`__dirname` are the
 * module's own, so createRequire(...) resolves exactly as it would
 * under native ESM. No behaviour is stubbed or mocked: the real
 * package code runs, only its module syntax is converted.
 */
const crypto = require('node:crypto');
const ts = require('typescript');

const COMPILER_OPTIONS = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
  esModuleInterop: true,
  allowJs: true,
  sourceMap: true,
  inlineSources: true,
};

function rewriteImportMeta(source) {
  let out = source
    .replace(
      /\bimport\.meta\.url\b/g,
      "module.require('node:url').pathToFileURL(__filename).href",
    )
    .replace(/\bimport\.meta\.dirname\b/g, '__dirname')
    .replace(/\bimport\.meta\.filename\b/g, '__filename');
  // The ESM createRequire idiom `const require = createRequire(...)`
  // collides with the CJS wrapper's `require` parameter
  // ("Identifier 'require' has already been declared"). In ESM
  // source a bare `require` can only refer to that declaration, so
  // renaming the declaration and its bare call sites is exact.
  if (/\b(?:const|let|var)\s+require\s*=/.test(out)) {
    out = out
      .replace(/\b(const|let|var)\s+require\s*=/g, '$1 __esmRequire =')
      .replace(/(?<![\w$.])require\s*\(/g, '__esmRequire(');
  }
  return out;
}

module.exports = {
  process(sourceText, sourcePath) {
    const { outputText, sourceMapText } = ts.transpileModule(
      rewriteImportMeta(sourceText),
      { compilerOptions: COMPILER_OPTIONS, fileName: sourcePath },
    );
    return { code: outputText, map: sourceMapText };
  },
  getCacheKey(sourceText, sourcePath) {
    return crypto
      .createHash('sha256')
      .update(sourceText)
      .update('\0')
      .update(sourcePath)
      .update('\0jest-esm-transformer-v1')
      .digest('hex');
  },
};
