'use strict';
/**
 * Jest resolver for the ESM-dependency harness fix (2026-12-21).
 *
 * Root cause of "any spec importing commerce dies at import":
 * @nestjs/typeorm@12, @nestjs/jwt@12, @nestjs/passport@12, web-push@4
 * (and its https-proxy-agent/agent-base) are ESM-only, while jest runs
 * the suites as CommonJS. The old moduleNameMapper
 *   "^(\.{1,2}/.*)\.js$": "$1"
 * stripped ".js" from EVERY relative request, including relative
 * imports inside those ESM packages (e.g. './typeorm-compat.js').
 * The resolved file then had no extension, matched no transform
 * pattern, and jest executed raw ESM as CJS:
 *   "Must use import to load ES Module: .../@nestjs/typeorm/dist/index.js"
 * Plain `npx jest` therefore failed at import for every suite that
 * transitively touched commerce/auth/mail, and only callers who
 * happened to set NODE_OPTIONS=--experimental-vm-modules (npm test,
 * CircleCI) got native require(esm) loading instead. Two different
 * harnesses depending on how jest was invoked.
 *
 * This resolver replaces the mapper: try the request exactly as
 * written first (real .js files in node_modules and tools/ resolve
 * with their extension, so the ts-jest transform applies to the
 * ESM-only packages listed in transformIgnorePatterns); only if
 * that fails and the request ends in ".js", retry without the
 * suffix (specs doing `await import('./admin/admin.module.js')`
 * for a TypeScript source file).
 */
module.exports = function jestResolver(request, options) {
  try {
    return options.defaultResolver(request, options);
  } catch (error) {
    if (/^\.{1,2}\/.*\.js$/.test(request)) {
      return options.defaultResolver(request.slice(0, -3), options);
    }
    throw error;
  }
};
