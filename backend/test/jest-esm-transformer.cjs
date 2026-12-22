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
 *
 * Semantic-stage4 P2-S4-5: the rewrite is AST-based (TypeScript
 * parser), not regex over raw text — occurrences inside strings,
 * template literals and comments are never touched, and only a
 * top-level `require` declaration plus its bare references are
 * renamed (property names like `x.require` / `{require: 1}` are
 * left alone; shorthand `{require}` becomes `{require: __esmRequire}`).
 * The cache key hashes the source, path, TypeScript version, the
 * compiler options AND this file's own content, so upgrading
 * TypeScript or editing the transformer can never serve a stale
 * transform silently.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const ts = require('typescript');

const COMPILER_OPTIONS = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
  esModuleInterop: true,
  allowJs: true,
  sourceMap: true,
  inlineSources: true,
};

const META_REPLACEMENTS = {
  url: "module.require('node:url').pathToFileURL(__filename).href",
  dirname: '__dirname',
  filename: '__filename',
};

function rewriteEsmOnlyConstructs(source, sourcePath) {
  const sf = ts.createSourceFile(
    sourcePath || 'esm-dep.js',
    source,
    ts.ScriptTarget.ES2022,
    /* setParentNodes */ true,
    ts.ScriptKind.JS,
  );
  // Only a TOP-LEVEL `const/let/var require = ...` (the
  // createRequire idiom) triggers renaming; a nested binding
  // named require shadows legally in CJS too.
  let hasTopLevelRequire = false;
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === 'require') {
        hasTopLevelRequire = true;
      }
    }
  }
  const edits = []; // {start, end, text}
  const visit = (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      node.expression.name.text === 'meta' &&
      Object.prototype.hasOwnProperty.call(META_REPLACEMENTS, node.name.text)
    ) {
      edits.push({
        start: node.getStart(sf),
        end: node.getEnd(),
        text: META_REPLACEMENTS[node.name.text],
      });
      return; // do not descend into the replaced node
    }
    if (
      hasTopLevelRequire &&
      ts.isIdentifier(node) &&
      node.text === 'require'
    ) {
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isPropertyDeclaration(parent) && parent.name === node) ||
        (ts.isExportSpecifier(parent) && parent.propertyName === node);
      if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: 'require: __esmRequire',
        });
      } else if (!isPropertyName) {
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: '__esmRequire',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let out = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

let ownContentHash = null;
function transformerHash() {
  if (ownContentHash === null) {
    try {
      ownContentHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(__filename))
        .digest('hex');
    } catch {
      // Fail closed: an unreadable transformer file must not
      // produce a cache key that could collide with a readable
      // one's — use a per-process random component instead.
      ownContentHash = 'unreadable-' + crypto.randomUUID();
    }
  }
  return ownContentHash;
}

module.exports = {
  process(sourceText, sourcePath) {
    const { outputText, sourceMapText } = ts.transpileModule(
      rewriteEsmOnlyConstructs(sourceText, sourcePath),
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
      .update('\0typescript:')
      .update(ts.version)
      .update('\0transformer:')
      .update(transformerHash())
      .update('\0options:')
      .update(JSON.stringify(COMPILER_OPTIONS))
      .digest('hex');
  },
  // Exposed for the semantic-stage4 spec (string/comment safety).
  _rewriteEsmOnlyConstructs: rewriteEsmOnlyConstructs,
};
