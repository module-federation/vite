/**
 * Even the resolveId hook cannot interfere with vite pre-build,
 * and adding query parameter virtual modules will also fail.
 * You can only proxy to the real file through alias
 */
/**
 * shared will be proxied:
 * 1. __prebuild__: export shareModule (pre-built source code of modules such as vue, react, etc.)
 * 2. __loadShare__: load shareModule (mfRuntime.loadShare('vue'))
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { createRequire } from 'module';
import * as path from 'node:path';
import { pathToFileURL } from 'url';
import { createCodePositionMap } from '../utils/codePositionMap';
import { getContainerScope } from '../utils/containerScope';
import {
  isValidJsIdentifier,
  JS_IDENTIFIER_CONTINUE,
  JS_IDENTIFIER_PATTERN,
} from '../utils/serializeRuntimeOptions';
import { mfWarn } from '../utils/logger';
import {
  hasRemotes,
  isLocalOnlyContainer,
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
  type NormalizedShared,
  type ShareItem,
} from '../utils/normalizeModuleFederationOptions';
import {
  encodedNameStartsWith,
  findPackageFrom,
  getDependencyNames,
  getInstalledPackageEntry,
  getInstalledPackageJson,
  getPackageDetectionCwd,
  getPackageName,
  getSharedCacheDescriptor,
  hasPackageDependency,
  packageNameDecode,
  packageNameEncode,
  resolveBundlerEntry,
  resolveModulePath,
  sharedCacheHelperCode,
  type PackageJson,
  type CacheDescriptorShare,
} from '../utils/packageUtils';
import { normalizeNodeModulePath } from '../utils/pathNormalization';
import { getTreeShakingExportUsage, type TreeShakingExportUsage } from '../utils/treeShaking';
import { findLikelyTypeArgumentEnd } from '../utils/typeArgumentScanner';
import VirtualModule, {
  MF_OWNER_INFIX,
  normalizeVirtualModuleId,
  type VirtualModuleTag,
} from '../utils/VirtualModule';
import {
  getModuleCacheGlobalKey,
  getRuntimeInitPromiseBootstrapCode,
  getRuntimeInitStatusImportId,
  getRuntimeModuleCacheBootstrapCode,
} from './virtualRuntimeInitStatus';
import { getFederationScopeKey } from './virtualModuleScope';
import {
  isReactCoreShare,
  isReactFamilyShare,
  REACT_CLIENT_INTERNALS_KEY,
  REACT_DOM_CLIENT_SHARE,
} from '../utils/reactShares';
import { getSharedCacheHelpersImportCode } from './loadShareSharedChunk';
import { LOAD_SHARE_TAG, PREBUILD_TAG } from './shareTags';
import type { TargetEnvironment } from './targetEnvironment';

function escapeGeneratedStringLiteral(value: string): string {
  return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (char) => {
    switch (char) {
      case '<':
        return '\\u003C';
      case '>':
        return '\\u003E';
      case '\u2028':
        return '\\u2028';
      case '\u2029':
        return '\\u2029';
      default:
        return char;
    }
  });
}

// Reflect access avoids bundler link errors/warnings for ESM providers without a
// default export (for example antd/es/index.js or named-only JSX runtimes),
// while preserving the namespace fallback for packages that do provide one.
function getDefaultOrNamespaceExpression(namespace: string): string {
  return `Reflect.get(${namespace}, "default") ?? ${namespace}`;
}

function getPreBuildDefaultExport(namespace: string, isBundled = true): string {
  const defaultExport = getDefaultOrNamespaceExpression(namespace);
  if (isBundled) return `export default ${defaultExport};`;
  // In dev, but not in builds, Vite 8 treats virtual modules as ES module files, which get the whole
  // `module.exports` as the default import, even if the package was compiled from ESM.
  return `const __mfDefault = ${defaultExport};
    export default (__mfDefault.__esModule && __mfDefault.default) || __mfDefault;`;
}

function getSharedCacheDescriptorLiteral(pkg: string, shareItem: CacheDescriptorShare): string {
  return JSON.stringify(getSharedCacheDescriptor(pkg, shareItem));
}

function isValidEsmExportName(name: string | undefined): name is string {
  return !!name && name !== 'default' && name !== '__esModule' && isValidJsIdentifier(name);
}

function resolvePackageEntryFromProjectRoot(pkg: string): string | undefined {
  try {
    return resolveModulePath(pkg, path.join(getPackageDetectionCwd(), 'package.json'));
  } catch {
    return undefined;
  }
}

// Client conditions for installed entry lookups, including the user's
// `resolve.conditions` so a workspace source condition wins like in Vite.
export function setWorkspaceEntryConditions(conditions: string[]) {
  getContainerScope().workspaceEntryConditions = conditions;
}

function getWorkspaceEntryConditions() {
  return getContainerScope().workspaceEntryConditions ?? DEFAULT_SHARED_EXPORT_CONDITIONS;
}

function getPackageEsmEntryPath(pkg: string): string | undefined {
  return (
    getInstalledPackageEntry(pkg, {
      conditions: getWorkspaceEntryConditions(),
      resolveSubpathWithRequire: false,
    }) || resolvePackageEntryFromProjectRoot(pkg)
  );
}

type SharedExportInspection = { kind: 'cjs' } | { kind: 'esm'; namedExports: string[] | undefined };

type CachedNamedExports = { value: string[] | undefined };

const packageNamedExportsCache = new Map<string, CachedNamedExports>();
const sharedExportInspectionCache = new Map<string, SharedExportInspection | undefined>();
const sharedMutableExportsCache = new Map<string, string[]>();

export function invalidateSharedExportInspectionCache(filePath: string): void {
  if (!/(?:^|[/\\])node_modules(?:[/\\]|$)/.test(filePath)) {
    sharedExportInspectionCache.clear();
    sharedMutableExportsCache.clear();
  }
}

type NamedExportScanState = {
  complete: boolean;
};

const DEFAULT_SHARED_EXPORT_CONDITIONS = ['browser', 'import', 'module', 'default'];

function getSharedExportSource(source: string) {
  const parts: string[] = [];
  let offset = 0;
  let hidesExport = false;
  const codePositions = createCodePositionMap(source, (start, end) => {
    // `<p>see /* here</p>`: a comment opener in JSX text swallows the code after it.
    hidesExport ||= /<\/.*\bexport\b/s.test(source.slice(start, end));
    // Comments separate tokens just like whitespace. Keep offsets and line
    // breaks intact, and leave literals alone (notably re-export specifiers).
    parts.push(
      source.slice(offset, start),
      source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' ')
    );
    offset = end;
  });
  return {
    source: parts.length ? parts.join('') + source.slice(offset) : source,
    codePositions,
    hidesExport,
    topLevel: getTopLevelPositions(source, codePositions),
  };
}

/**
 * 1 where the code is outside every `{…}`, the only place an ES module export
 * can be: `export` inside a TypeScript `namespace` or `declare module` block is
 * not a module export. When the braces do not balance (a lexing miss), every
 * position counts as top level, as if this check did not exist.
 */
function getTopLevelPositions(source: string, codePositions: Uint8Array): Uint8Array {
  const topLevel = new Uint8Array(source.length);
  let depth = 0;
  for (let index = 0; index < source.length; index++) {
    if (codePositions[index]) {
      if (source[index] === '{') depth++;
      else if (source[index] === '}' && --depth < 0) return topLevel.fill(1);
    }
    if (depth === 0) topLevel[index] = 1;
  }
  return depth === 0 ? topLevel : topLevel.fill(1);
}

function hasCodeMatch(source: string, regex: RegExp, codePositions: Uint8Array): boolean {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    if (codePositions[match.index]) return true;
  }
  return false;
}

/** True when the code before `index` is a `.`: member access (`obj.export`), not an identifier. */
function isMemberName(source: string, index: number, codePositions: Uint8Array): boolean {
  let previousCodeIndex = index - 1;
  while (
    previousCodeIndex >= 0 &&
    (/\s/.test(source[previousCodeIndex]) || !codePositions[previousCodeIndex])
  ) {
    previousCodeIndex--;
  }
  return source[previousCodeIndex] === '.';
}

/** Ends in a character that continues a name, so a keyword right after it is part of that name. */
const ENDS_IN_NAME_PART = new RegExp(`(?:#|${JS_IDENTIFIER_CONTINUE})$`, 'u');

/**
 * True when the keyword a scanner regex matched at `index` is real top-level
 * syntax: code outside every block, not the tail of a longer name (`reexport`,
 * `$export`, `μexport`, `#export`, the same rule as `exportKeywordRegex`), and
 * not a member name (`obj.export`). Semicolon-less code can put a declaration
 * right after either one (`x = obj.export⏎const a = 1`), which would otherwise
 * read as an export.
 */
function isKeywordAt(
  source: string,
  index: number,
  codePositions: Uint8Array,
  topLevel: Uint8Array
): boolean {
  return (
    !!codePositions[index] &&
    !!topLevel[index] &&
    // Two code units, so a name part outside the BMP is read as one code point.
    !ENDS_IN_NAME_PART.test(source.slice(Math.max(0, index - 2), index)) &&
    !isMemberName(source, index, codePositions)
  );
}

/** Unsupported export syntax only matters at module scope. */
function hasUnsupportedTopLevelExport(
  source: string,
  codePositions: Uint8Array,
  topLevel: Uint8Array
): boolean {
  // Import-equals aliases, export assignments, decorators, and string namespace names
  // are not handled by the named-export extractor.
  const regex = /export(?:\s+import\s+|\s*=|\s+@|\s*\*\s*as\s*['"])/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    if (isKeywordAt(source, match.index, codePositions, topLevel)) return true;
  }
  return false;
}

/**
 * True when the file contains a top-level static `import`/`export` declaration.
 * Local identifiers named `module` or `exports` (webpack/rspack helpers,
 * function parameters, etc.) must not override that module format.
 */
function hasEsmModuleSyntax(source: string, codePositions: Uint8Array): boolean {
  // `$` is not a word character, so `\b` alone would match `$export`.
  const keywordRegex = /(?<![$\w])(?:import|export)\b/g;
  let match: RegExpExecArray | null;
  let braceDepth = 0;
  let braceScanIndex = 0;
  while ((match = keywordRegex.exec(source)) !== null) {
    for (; braceScanIndex < match.index; braceScanIndex++) {
      if (!codePositions[braceScanIndex]) continue;
      if (source[braceScanIndex] === '{') braceDepth++;
      else if (source[braceScanIndex] === '}') braceDepth--;
    }
    if (!codePositions[match.index]) continue;
    // Static declarations are only valid at module top level. Keywords inside
    // braces belong to functions, classes, object literals, or namespaces.
    // A negative depth means the brace count drifted; treat it as unknown.
    if (braceDepth !== 0) continue;

    // Member access (`foo.import`) is not a module declaration.
    if (isMemberName(source, match.index, codePositions)) continue;

    let nextCodeIndex = match.index + match[0].length;
    while (
      nextCodeIndex < source.length &&
      (/\s/.test(source[nextCodeIndex]) || !codePositions[nextCodeIndex])
    ) {
      nextCodeIndex++;
    }
    // Dynamic `import()` is valid in CommonJS and is not a declaration.
    if (source[nextCodeIndex] === '(') continue;

    return true;
  }
  return false;
}

function hasCommonJsExports(source: string): boolean {
  const codePositions = createCodePositionMap(source);
  // An ESM entry stays ESM even when bundled helpers bind `module`/`exports`
  // as parameters or locals. Those identifiers do not make the file CommonJS.
  if (hasEsmModuleSyntax(source, codePositions)) return false;

  if (hasCodeMatch(source, /\bmodule\s*(?:\.exports|\[\s*['"]exports['"]\s*\])/g, codePositions)) {
    return true;
  }

  const exportsRegex = /\bexports\s*(?:\.|\[|[,)]|=(?!=|>))/g;
  let match: RegExpExecArray | null;
  while ((match = exportsRegex.exec(source)) !== null) {
    if (!codePositions[match.index]) continue;

    // `exports` is a CommonJS marker only when it is a standalone identifier.
    // Member properties such as `wrapper.exports` describe arbitrary objects
    // and do not determine the containing file's module format.
    if (isMemberName(source, match.index, codePositions)) continue;

    return true;
  }
  return false;
}

function inspectSharedExportsFromFile(
  entryPath: string | undefined,
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS
): SharedExportInspection | undefined {
  if (!entryPath) return undefined;
  const cacheKey = `${entryPath}\0${exportConditions.join('\0')}`;
  if (sharedExportInspectionCache.has(cacheKey)) {
    return sharedExportInspectionCache.get(cacheKey);
  }

  try {
    const source = readFileSync(entryPath, 'utf-8');
    const scanState: NamedExportScanState = { complete: true };
    const namedExports = getNamedExportsViaRegex(
      source,
      entryPath,
      undefined,
      scanState,
      exportConditions
    );
    const inspection: SharedExportInspection = hasCommonJsExports(source)
      ? { kind: 'cjs' }
      : // A complete empty ESM scan is a known default-only export surface. Keep
        // unresolved re-exports conservative instead.
        { kind: 'esm', namedExports: scanState.complete ? namedExports : undefined };
    sharedExportInspectionCache.set(cacheKey, inspection);
    return inspection;
  } catch {
    sharedExportInspectionCache.set(cacheKey, undefined);
    return undefined;
  }
}

function getMutableExportsFromFile(
  entryPath: string | undefined,
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS,
  visited = new Set<string>()
): string[] {
  // Cache-backed `let` exports only react to provider replacement. Forwarding
  // from the ESM source is required to observe synchronous binding mutations.
  if (!entryPath || visited.has(entryPath)) return [];
  visited.add(entryPath);

  try {
    const { source, codePositions, topLevel } = getSharedExportSource(
      readFileSync(entryPath, 'utf-8')
    );
    const mutableBindings = new Set<string>();
    const mutableExports = new Set<string>();
    let match: RegExpExecArray | null;
    const declarationRegex = new RegExp(
      `\\b(?:export\\s+)?(?:let|var)\\s+(${JS_IDENTIFIER_PATTERN})`,
      'gu'
    );
    while ((match = declarationRegex.exec(source)) !== null) {
      if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
      mutableBindings.add(match[1]);
      if (match[0].trimStart().startsWith('export')) mutableExports.add(match[1]);
    }

    const listRegex = /export\s*\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/g;
    while ((match = listRegex.exec(source)) !== null) {
      if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
      const reExportPath = match[2]
        ? resolveReExportModule(entryPath, match[2], exportConditions)
        : undefined;
      const reExportedMutable = new Set(
        reExportPath ? getMutableExportsFromFile(reExportPath, exportConditions, visited) : []
      );
      for (const rawSpecifier of match[1].split(',')) {
        const specifier = rawSpecifier.trim();
        if (!specifier || specifier.startsWith('type ')) continue;
        const parts = specifier.split(/\s+as\s+/);
        const local = parts[0].trim();
        const exported = (parts[1] || local).trim();
        if (
          isValidEsmExportName(exported) &&
          (mutableBindings.has(local) || reExportedMutable.has(local))
        ) {
          mutableExports.add(exported);
        }
      }
    }

    const starExportRegex = /export\s*\*\s*from\s*['"]([^'"]+)['"]/g;
    while ((match = starExportRegex.exec(source)) !== null) {
      if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
      const resolved = resolveReExportModule(entryPath, match[1], exportConditions);
      for (const name of getMutableExportsFromFile(resolved, exportConditions, visited)) {
        mutableExports.add(name);
      }
    }
    visited.delete(entryPath);
    return Array.from(mutableExports);
  } catch {
    visited.delete(entryPath);
    return [];
  }
}

function getSharedMutableExports(
  pkg: string,
  shareItem?: ShareItem,
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS
): string[] {
  const configuredImport = shareItem?.shareConfig.import;
  const entryPath =
    typeof configuredImport === 'string'
      ? resolveConfiguredImportPath(configuredImport, exportConditions)
      : getInstalledPackageEntry(pkg, {
          conditions: exportConditions,
          resolveSubpathWithRequire: false,
        });
  if (!entryPath) return [];
  const cacheKey = `${entryPath}\0${exportConditions.join('\0')}`;
  let mutableExports = sharedMutableExportsCache.get(cacheKey);
  if (!mutableExports) {
    mutableExports = getMutableExportsFromFile(entryPath, exportConditions);
    sharedMutableExportsCache.set(cacheKey, mutableExports);
  }
  return mutableExports;
}

export function resolveConfiguredImportPath(
  importSource: string,
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS
): string | undefined {
  if (path.isAbsolute(importSource)) {
    return resolveFileLikeModule(importSource);
  }

  const projectRoot = getPackageDetectionCwd();
  if (importSource.startsWith('.')) {
    return resolveFileLikeModule(path.resolve(projectRoot, importSource));
  }

  const esmEntry = getInstalledPackageEntry(importSource, {
    conditions: exportConditions,
    resolveSubpathWithRequire: false,
  });
  if (esmEntry) return esmEntry;

  try {
    return resolveModulePath(importSource, path.join(projectRoot, 'package.json'));
  } catch {
    return undefined;
  }
}

function resolveFileLikeModule(filePath: string): string | undefined {
  if (existsSync(filePath) && !statSync(filePath).isDirectory()) return filePath;

  const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'];
  for (const ext of extensions) {
    const candidate = filePath + ext;
    if (existsSync(candidate) && !statSync(candidate).isDirectory()) return candidate;
  }

  for (const ext of extensions) {
    const candidate = path.join(filePath, 'index' + ext);
    if (existsSync(candidate) && !statSync(candidate).isDirectory()) return candidate;
  }

  return undefined;
}

export function resolveRelativeModule(filePath: string, specifier: string): string | undefined {
  const dir = path.dirname(filePath);
  // Try the specifier as-is first (handles explicit extensions like './runtime.js')
  const exact = path.resolve(dir, specifier);
  if (existsSync(exact) && !statSync(exact).isDirectory()) return exact;
  // TypeScript NodeNext sources import the emitted extension ('./context.js')
  // while the file on disk is 'context.ts'; map it back so `export *` targets
  // resolve and the share is not downgraded to a non-live-rebinding copy.
  const sourceExtensions = specifier.endsWith('.mjs')
    ? ['.mts']
    : specifier.endsWith('.cjs')
      ? ['.cts']
      : /\.jsx?$/.test(specifier)
        ? ['.ts', '.tsx']
        : [];
  for (const ext of sourceExtensions) {
    const candidate = exact.replace(/\.[cm]?jsx?$/, ext);
    if (existsSync(candidate) && !statSync(candidate).isDirectory()) return candidate;
  }
  const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'];
  for (const ext of extensions) {
    const candidate = path.resolve(dir, specifier + ext);
    if (existsSync(candidate) && !statSync(candidate).isDirectory()) return candidate;
  }
  // try index files (for directory imports like './search' -> './search/index.ts')
  const resolved = path.resolve(dir, specifier);
  for (const ext of extensions) {
    const candidate = path.join(resolved, 'index' + ext);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveReExportModule(
  filePath: string,
  specifier: string,
  exportConditions: string[]
): string | undefined {
  if (specifier.startsWith('.')) return resolveRelativeModule(filePath, specifier);

  // Package entry files commonly re-export their public API from another
  // package (for example, Vue re-exports from @vue/runtime-dom). Resolve the
  // re-export with ESM-oriented conditions so we inspect the same file that
  // Vite will load, rather than a CommonJS fallback selected by require.
  const esmEntry = getInstalledPackageEntry(specifier, {
    cwd: path.dirname(filePath),
    conditions: exportConditions,
    resolveSubpathWithRequire: false,
  });
  if (esmEntry) return esmEntry;

  try {
    return resolveFileLikeModule(resolveModulePath(specifier, filePath));
  } catch {
    return undefined;
  }
}

function getAdditionalTopLevelDeclaratorNames(
  source: string,
  start: number,
  codePositions: Uint8Array,
  canInferStatementBoundary: boolean
): string[] | undefined {
  const names: string[] = [];
  let depth = 0;
  // Whether the last token ended an operand, after which a line break ends the
  // statement unless the next line continues the expression (ASI).
  let afterOperand = false;

  for (let index = start; index < source.length; index++) {
    const char = source[index];
    // Strings, templates (with their interpolations) and regex literals are
    // masked by the shared code map, and comments are blanked, so commas,
    // braces and `export` inside them never reach the declarator scan.
    if (!codePositions[index]) {
      if (!/\s/.test(char)) afterOperand = true;
      continue;
    }
    if (char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029') {
      // Semicolon-less code: `export let a = 1⏎x = 2, y = 3` declares only `a`.
      if (
        (canInferStatementBoundary || !/<[$_>\p{ID_Start}]/u.test(source.slice(start, index))) &&
        depth === 0 &&
        afterOperand &&
        endsStatementAtLineBreak(source, index, codePositions)
      ) {
        return names;
      }
      continue;
    }
    if (/\s/.test(char)) continue;
    if (char === '<' && source[index + 1] === '/') {
      const jsxClosingTag = source
        .slice(index)
        .match(/^<\/\s*(?:[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}.:-]*\s*)?>/u);
      if (jsxClosingTag) {
        index += jsxClosingTag[0].length - 1;
        afterOperand = true;
        continue;
      }
    }
    if (/[$_\p{ID_Start}]/u.test(char)) {
      const tokenStart = index;
      while (/[$_\u200C\u200D\p{ID_Continue}]/u.test(source[index + 1] || '')) index++;
      const token = source.slice(tokenStart, index + 1);
      afterOperand =
        !OPERATOR_KEYWORDS.has(token) || isMemberName(source, tokenStart, codePositions);
      if (depth === 0 && token === 'export') {
        let previous = tokenStart - 1;
        while (/\s/.test(source[previous] || '')) previous--;
        if (
          source[previous] !== '.' &&
          /^\s+(?:(?:async\s+)?function\b|(?:abstract\s+)?class\b|const\b|let\b|var\b|enum\b|namespace\b|module\b|interface\b|type\b|declare\b|default\b|\{|\*)/.test(
            source.slice(index + 1)
          )
        ) {
          return names;
        }
      }
      continue;
    }
    if (/\d/.test(char)) {
      while (/[\w.]/.test(source[index + 1] || '')) index++;
      afterOperand = true;
      continue;
    }
    if (char === '<') {
      const typeArgumentEnd = findLikelyTypeArgumentEnd(source, index, codePositions);
      if (typeArgumentEnd !== undefined) {
        index = typeArgumentEnd;
        afterOperand = true;
        continue;
      }
    }
    if (char === '(' || char === '[' || char === '{') {
      depth++;
      afterOperand = false;
      continue;
    }
    if (char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
      afterOperand = true;
      continue;
    }
    if (depth === 0 && char === ',') {
      let bindingStart = index + 1;
      while (/\s/.test(source[bindingStart] || '')) bindingStart++;
      const binding = source
        .slice(bindingStart)
        .match(new RegExp(`^(${JS_IDENTIFIER_PATTERN})`, 'u'));
      if (!binding || !isValidEsmExportName(binding[1])) return undefined;
      index = bindingStart + binding[1].length - 1;
      // Without an initializer, a name in a JSX file may be text: `<h1>Hello, world</h1>`.
      if (!canInferStatementBoundary && !/^\s*=(?![=>])/.test(source.slice(index + 1))) {
        return undefined;
      }
      names.push(binding[1]);
      afterOperand = true;
      continue;
    }
    if (depth === 0 && char === ';') return names;
    // Consume a whole increment/decrement token; a third sign is a binary operator.
    if ((char === '+' || char === '-') && source[index + 1] === char) {
      index++;
      continue;
    }
    afterOperand = false;
  }

  return names;
}

// These keywords require more tokens, even across a line break.
const OPERATOR_KEYWORDS = new Set([
  'as',
  'await',
  'class',
  'delete',
  'extends',
  'function',
  'implements',
  'in',
  'instanceof',
  'keyof',
  'new',
  'readonly',
  'satisfies',
  'typeof',
  'unique',
  'void',
  'yield',
]);

/**
 * Whether automatic semicolon insertion certainly ends the statement at the line
 * break at `index`, after an operand: the next line starts with a word that
 * cannot continue an expression (`x = 2`, `foo()`), a number, or a prefix `++`
 * or `--`. Anything else (`.x`, `(…)`, `[…]`, an operator, a template or other
 * literal) may continue it, and the scan goes on as it would without this check:
 * ending too early would drop a real export.
 */
function endsStatementAtLineBreak(
  source: string,
  index: number,
  codePositions: Uint8Array
): boolean {
  let next = index + 1;
  while (next < source.length && /\s/.test(source[next])) next++;
  const char = source[next];
  if (char === undefined || !codePositions[next]) return false;
  if ((char === '+' || char === '-') && source[next + 1] === char) return true;
  if (/\d/.test(char)) return true;
  const word = source.slice(next).match(new RegExp(`^${JS_IDENTIFIER_PATTERN}`, 'u'))?.[0];
  return word !== undefined && !CONTINUING_WORDS.has(word);
}

// Words that can continue an expression or class header across a line break.
const CONTINUING_WORDS = new Set([
  'as',
  'extends',
  'implements',
  'in',
  'instanceof',
  'is',
  'satisfies',
]);

function hasUnsupportedBindingPattern(source: string, start: number): boolean {
  const opening = source[start];
  if (opening !== '{' && opening !== '[') return false;

  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === '"' || char === "'" || char === '`') return true;
    if (char === '(' || char === '/' || (char === ':' && opening === '[')) return true;
    if (char === '{' || char === '[') {
      depth++;
      if (depth > 1) return true;
      continue;
    }
    if (char === '}' || char === ']') {
      depth--;
      if (depth === 0) {
        let next = index + 1;
        while (/\s/.test(source[next] || '')) next++;
        return source[next] !== '=';
      }
    }
  }

  return true;
}

function getNamedExportsViaRegex(
  source: string,
  filePath?: string,
  visited?: Set<string>,
  scanState: NamedExportScanState = { complete: true },
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS
): string[] {
  const names = new Set<string>();
  // The token scan does not distinguish JSX text from JavaScript tokens.
  // In a source that may contain JSX, preserve the pre-existing boundaries.
  const canInferStatementBoundary = !source.includes('</') && !source.includes('/>');
  const inspected = getSharedExportSource(source);
  source = inspected.source;
  const { codePositions, topLevel } = inspected;
  if (inspected.hidesExport) scanState.complete = false;
  const recognizedExportStarts = new Set<number>();
  visited = visited || new Set();
  if (filePath) visited.add(filePath);

  const declRegex = new RegExp(
    `export\\s+(?:async\\s+)?(?:` +
      `function(?:\\*\\s*|\\s+\\*?\\s*)` +
      `|const\\s+enum\\s+|const\\s+|let\\s+|var\\s+|class\\s+|abstract\\s+class\\s+|enum\\s+|namespace\\s+|module\\s+)(${JS_IDENTIFIER_PATTERN})`,
    'gu'
  );
  let match: RegExpExecArray | null;
  while ((match = declRegex.exec(source)) !== null) {
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
    recognizedExportStarts.add(match.index);
    const name = match[1];
    if (isValidEsmExportName(name)) names.add(name);
  }

  // The declaration matcher above captures only the first binding in
  // `export const a = 1, b = 2`; enumerate later simple bindings so every
  // declarator can be represented by the live proxy.
  const exportedVariableDeclarationRegex = /export\s+(?:const|let|var)\s+/g;
  while ((match = exportedVariableDeclarationRegex.exec(source)) !== null) {
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
    const additionalNames = getAdditionalTopLevelDeclaratorNames(
      source,
      exportedVariableDeclarationRegex.lastIndex,
      codePositions,
      canInferStatementBoundary
    );
    if (additionalNames === undefined) {
      scanState.complete = false;
    } else {
      for (const name of additionalNames) names.add(name);
    }
    if (hasUnsupportedBindingPattern(source, exportedVariableDeclarationRegex.lastIndex)) {
      scanState.complete = false;
    }
  }
  if (hasUnsupportedTopLevelExport(source, codePositions, topLevel)) {
    scanState.complete = false;
  }

  // Destructuring exports, e.g. `export const { a, b: alias, ...rest } = obj;`
  // or `export const [first, ...others] = arr;` — the shape Redux Toolkit's
  // `createSlice` produces (`export const { addItem: createActionAddItem } = slice.actions`).
  // These are matched by neither `declRegex` (the next token is `{`/`[`) nor the
  // `export { ... }` list regex below (the leading `const` breaks it).
  const destructureRegex = /export\s+(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\])\s*=/g;
  const bindingNameRegex = new RegExp(`^(${JS_IDENTIFIER_PATTERN})`, 'u');
  while ((match = destructureRegex.exec(source)) !== null) {
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
    recognizedExportStarts.add(match.index);
    const inner = match[1].slice(1, -1);
    for (const part of inner.split(',')) {
      // strip a default value (`= ...`); rest elements (`...x`) never have one
      let token = part.split('=')[0].trim();
      // rest element `...rest` -> the bound name is `rest`
      if (token.startsWith('...')) token = token.slice(3).trim();
      if (!token) continue;
      // object rename `key: alias` -> the bound name is the alias
      if (token.includes(':')) token = token.slice(token.indexOf(':') + 1).trim();
      const bindingMatch = token.match(bindingNameRegex);
      if (bindingMatch && isValidEsmExportName(bindingMatch[1])) names.add(bindingMatch[1]);
    }
  }

  const listRegex = /export\s*\{([^}]+)\}/g;
  const typeOnlySpecifierRegex = new RegExp(
    `^type\\s+${JS_IDENTIFIER_PATTERN}(?:\\s+as\\s+${JS_IDENTIFIER_PATTERN})?$`,
    'u'
  );
  const exportSpecifierRegex = new RegExp(`(?:\\S+\\s+as\\s+)?(${JS_IDENTIFIER_PATTERN})$`, 'u');
  while ((match = listRegex.exec(source)) !== null) {
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
    recognizedExportStarts.add(match.index);
    const specifiers = match[1].split(',');
    for (const specifier of specifiers) {
      const trimmed = specifier.trim();
      if (!trimmed) {
        // empty specifier from a trailing comma in the export list — valid syntax, not a scan gap
        continue;
      }
      if (typeOnlySpecifierRegex.test(trimmed)) {
        continue;
      }
      const asMatch = trimmed.match(exportSpecifierRegex);
      if (!asMatch) {
        scanState.complete = false;
        continue;
      }
      const name = asMatch[1];
      if (isValidEsmExportName(name)) {
        names.add(name);
      } else if (name === 'default' || name === '__esModule') {
        // recognized default/__esModule re-export — not named, but scan stays complete
      } else {
        scanState.complete = false;
      }
    }
  }

  const namespaceReExportRegex = new RegExp(
    `export\\s*\\*\\s*as\\s+(${JS_IDENTIFIER_PATTERN})\\s*from\\s*['"][^'"]+['"]`,
    'gu'
  );
  while ((match = namespaceReExportRegex.exec(source)) !== null) {
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
    recognizedExportStarts.add(match.index);
    if (isValidEsmExportName(match[1])) names.add(match[1]);
  }

  // Handle `export * from './module'` re-exports
  if (filePath) {
    const starExportRegex = /export\s*\*\s*from\s*['"]([^'"]+)['"]/g;
    while ((match = starExportRegex.exec(source)) !== null) {
      if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
      recognizedExportStarts.add(match.index);
      const specifier = match[1];
      const resolvedPath = resolveReExportModule(filePath, specifier, exportConditions);
      if (!resolvedPath) {
        scanState.complete = false;
        continue;
      }
      if (visited.has(resolvedPath)) continue;
      try {
        const reExportSource = readFileSync(resolvedPath, 'utf-8');
        if (path.extname(resolvedPath) === '.cjs' || hasCommonJsExports(reExportSource)) {
          // ESM barrels can re-export a CommonJS entry (Vue's Node entry does
          // this). Preserve its runtime keys so consumers such as vue-demi do
          // not receive an empty namespace during SSR bundling.
          // An empty list is a successful read of a module with no runtime
          // exports (a CommonJS file that only re-exports types). Only a failed
          // read leaves the barrel's export list unknown.
          const requiredNames = getRequiredNamedExports(resolvedPath);
          if (requiredNames === undefined) {
            scanState.complete = false;
            continue;
          }
          for (const name of requiredNames) names.add(name);
          continue;
        }
        const reExportNames = getNamedExportsViaRegex(
          reExportSource,
          resolvedPath,
          visited,
          scanState,
          exportConditions
        );
        for (const name of reExportNames) {
          names.add(name);
        }
      } catch {
        scanState.complete = false;
      }
    }
  }

  // Default, empty, and type-only exports add no runtime named bindings, so an
  // otherwise complete scan can still use the default-only live proxy.
  const noNamedExportRegex = /export(?:\s+default\b|\s*\{\s*\}|\s+(?:type|interface|declare)\b)/g;
  while ((match = noNamedExportRegex.exec(source)) !== null) {
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;
    recognizedExportStarts.add(match.index);
  }

  // Regex extraction must fail closed. Valid syntax can still escape these
  // patterns, and silently treating an unmatched declaration as
  // default-only would mix a cache-backed default with local named exports.
  // Parcel names bindings `$<hash>$export$<hash>`, which `\b` alone would match.
  const exportKeywordRegex = new RegExp(
    `(?<!#|${JS_IDENTIFIER_CONTINUE})export(?!${JS_IDENTIFIER_CONTINUE})`,
    'gu'
  );
  while ((match = exportKeywordRegex.exec(source)) !== null) {
    if (recognizedExportStarts.has(match.index)) {
      // The lexer can expose text at the start of a regex after a block or
      // just inside a JSX tag. Neither slash nor > can precede a declaration
      // on the same line. Let the wrapper re-export the actual module instead.
      let prev = match.index - 1;
      while (prev >= 0 && /[^\S\r\n\u2028\u2029]/.test(source[prev])) prev--;
      if (source[prev] === '/' || source[prev] === '>') {
        scanState.complete = false;
        break;
      }
      continue;
    }
    // A member named `export` is not an export declaration.
    if (!isKeywordAt(source, match.index, codePositions, topLevel)) continue;

    let nextCodeIndex = match.index + match[0].length;
    while (
      nextCodeIndex < source.length &&
      (/\s/.test(source[nextCodeIndex]) || !codePositions[nextCodeIndex])
    ) {
      nextCodeIndex++;
    }
    if (source[nextCodeIndex] === '(') continue;

    // A property named `export` in an object or type literal (`export:`, `export?:`) is not one either.
    let memberIndex = nextCodeIndex;
    if (source[memberIndex] === '?') {
      memberIndex++;
      while (
        memberIndex < source.length &&
        (/\s/.test(source[memberIndex]) || !codePositions[memberIndex])
      ) {
        memberIndex++;
      }
    }
    if (source[memberIndex] === ':') continue;

    scanState.complete = false;
    break;
  }

  return Array.from(names);
}

/** `process._getActiveHandles` is undocumented, so it is absent from @types/node. */
type ProcessWithActiveHandles = NodeJS.Process & {
  _getActiveHandles?: () => unknown[];
};

/**
 * Reading a module's export names runs its top-level code inside the build
 * process, and getPackageNamedExports deliberately resolves the browser entry.
 * A browser entry may open a handle Node never closes — react-dom/server.browser
 * holds a module-scope MessageChannel — and one ref'd handle keeps the event loop
 * alive forever, so `vite build` writes a correct bundle and then never exits.
 *
 * Unref'ing whatever the require created is safe here because the module is
 * loaded purely to read Object.keys off it and is never used afterwards. The
 * handle list is undocumented, so its absence degrades to the previous behaviour
 * rather than failing the build. Side effects that are not handles (an exit
 * listener, a global mutation) are still not contained.
 */
function readRequiredModule<T>(specifier: string, read: (mod: object) => T): T | undefined {
  const getActiveHandles = (process as ProcessWithActiveHandles)._getActiveHandles;
  const handlesBeforeRequire =
    typeof getActiveHandles === 'function' ? new Set(getActiveHandles.call(process)) : undefined;
  try {
    const projectPackageJson = path.join(getPackageDetectionCwd(), 'package.json');
    const mod = createRequire(pathToFileURL(projectPackageJson))(
      resolveModulePath(specifier, projectPackageJson)
    );
    return read(mod);
  } catch {
    return undefined;
  } finally {
    // finally, not after the require, so a module that throws part-way through
    // its side effects is cleaned up too.
    if (handlesBeforeRequire && typeof getActiveHandles === 'function') {
      for (const handle of getActiveHandles.call(process)) {
        if (handlesBeforeRequire.has(handle)) continue;
        const unref = (handle as { unref?: () => void } | null)?.unref;
        if (typeof unref === 'function') unref.call(handle);
      }
    }
  }
}

function getRequiredNamedExports(specifier: string): string[] | undefined {
  return readRequiredModule(specifier, (mod) => {
    const names = Object.keys(mod).filter((key) => key !== 'default' && key !== '__esModule');
    return names.every(isValidEsmExportName) ? names : undefined;
  });
}

export function exportsFunction(pkg: string): boolean {
  const entry = getInstalledPackageEntry(pkg, { resolveSubpathWithRequire: false });
  return readRequiredModule(entry ?? pkg, (mod) => typeof mod === 'function') ?? false;
}

function getPackageNamedExports(
  pkg: string,
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS,
  resolveExtensions?: string[]
): string[] | undefined {
  // Inspect the entry selected by the active Vite environment before
  // considering the package's require condition. Dual-format and
  // browser/server packages can expose different APIs from those entry points.
  const esmEntryPath = getInstalledPackageEntry(pkg, {
    conditions: exportConditions,
    resolveExtensions,
    resolveSubpathWithRequire: false,
  });
  if (esmEntryPath) {
    const cacheKey = !isWorkspaceFilePath(esmEntryPath)
      ? `${getPackageDetectionCwd()}\0${esmEntryPath}\0${exportConditions.join('\0')}`
      : undefined;
    const cached = cacheKey ? packageNamedExportsCache.get(cacheKey) : undefined;
    if (cached) return cached.value;

    const inspection = inspectSharedExportsFromFile(esmEntryPath, exportConditions);

    // The selected Vite entry may itself be CommonJS. Requiring that exact file
    // gives us its runtime namespace without substituting a different condition.
    const value =
      inspection?.kind !== 'esm' || path.extname(esmEntryPath) === '.cjs'
        ? getRequiredNamedExports(esmEntryPath)
        : inspection.namedExports;
    if (cacheKey) packageNamedExportsCache.set(cacheKey, { value });
    return value;
  }

  // Resolve from the project root (process.cwd()) so shared packages like React
  // are found even when the plugin lives in a nested pnpm store.
  return getRequiredNamedExports(pkg);
}

export function getSharedNamedExports(
  pkg: string,
  shareItem?: ShareItem,
  exportConditions = DEFAULT_SHARED_EXPORT_CONDITIONS,
  resolveExtensions?: string[]
): string[] | undefined {
  const configuredImport = shareItem?.shareConfig.import;
  if (typeof configuredImport === 'string') {
    const configuredImportPath = resolveConfiguredImportPath(configuredImport, exportConditions);
    // The configured source is authoritative. Do not fall back to the package
    // entry when that source is default-only or cannot be inspected: its export
    // shape may intentionally differ from the package root.
    const inspection = inspectSharedExportsFromFile(configuredImportPath, exportConditions);
    if (
      configuredImportPath &&
      (inspection?.kind === 'cjs' || path.extname(configuredImportPath) === '.cjs')
    ) {
      return getRequiredNamedExports(configuredImportPath);
    }
    return inspection?.kind === 'esm' ? inspection.namedExports : undefined;
  }

  return getPackageNamedExports(pkg, exportConditions, resolveExtensions);
}

export function getLocalProviderImportPath(
  pkg: string,
  exportConditions = getWorkspaceEntryConditions()
): string | undefined {
  try {
    const resolved = resolveWorkspaceEsmEntry(
      pkg,
      resolveModulePath(pkg, path.join(getPackageDetectionCwd(), 'package.json')),
      undefined,
      exportConditions
    );
    return isWorkspaceFilePath(resolved) ? resolved : undefined;
  } catch {
    const resolved = getInstalledPackageEntry(pkg, {
      conditions: exportConditions,
      resolveSubpathWithRequire: false,
    });
    return isWorkspaceFilePath(resolved) ? resolved : undefined;
  }
}

export function getProjectResolvedImportPath(pkg: string): string | undefined {
  if (pkg === getPackageName(pkg)) {
    const esmEntry = getPackageEsmEntryPath(pkg);
    if (esmEntry) return esmEntry;
  }

  try {
    return resolveWorkspaceEsmEntry(
      pkg,
      resolveModulePath(pkg, path.join(getPackageDetectionCwd(), 'package.json'))
    );
  } catch {
    return undefined;
  }
}

function isWorkspaceFilePath(resolved: string | undefined): resolved is string {
  if (!resolved) return false;
  let realResolved = resolved;
  try {
    realResolved = realpathSync.native(resolved);
  } catch {}
  return !normalizeNodeModulePath(realResolved).includes('/node_modules/');
}

/**
 * When createRequire resolves a workspace package to a CJS entry (e.g. dist/index.cjs),
 * re-resolve via getInstalledPackageEntry with ESM-preferring conditions.
 *
 * Workspace packages produce browser code, so they must use the ESM build — CJS files
 * contain `module.exports` which is undefined in the browser. createRequire().resolve()
 * follows Node.js CJS conditions ["node", "require"], which matches exports["."].require.default
 * and returns the .cjs path for packages with dual ESM/CJS exports.
 */
function resolveWorkspaceEsmEntry(
  pkg: string,
  resolved: string,
  cwd = getPackageDetectionCwd(),
  exportConditions = getWorkspaceEntryConditions()
): string {
  if (!isWorkspaceFilePath(resolved)) return resolved;
  const esmEntry = getInstalledPackageEntry(pkg, {
    cwd,
    conditions: exportConditions,
    resolveSubpathWithRequire: false,
  });
  if (esmEntry && isWorkspaceFilePath(esmEntry)) return esmEntry;
  return resolved;
}

function isWorkspacePackageEntry(pkg: string, resolved: string | undefined): resolved is string {
  if (!resolved || !path.isAbsolute(resolved) || !isWorkspaceFilePath(resolved)) return false;
  return !!getInstalledPackageJson(pkg, {
    packageName: getPackageName(pkg),
    fromResolvedEntry: resolved,
  });
}

function getWorkspacePackageJson(pkg: string) {
  const resolved = getLocalProviderImportPath(pkg) || getProjectResolvedImportPath(pkg);
  if (!isWorkspacePackageEntry(pkg, resolved)) return;
  return getInstalledPackageJson(pkg, {
    packageName: getPackageName(pkg),
    fromResolvedEntry: resolved,
  })?.packageJson;
}

// The peer-singleton walk below revisits the same packages on every call, and
// failed resolves (exports-hidden or uninstalled packages) are the costly part.
const sharedDependencyGraphPackageJsonCache = new Map<string, PackageJson | undefined>();

function getSharedDependencyGraphPackageJson(pkg: string) {
  const cacheKey = `${getPackageDetectionCwd()}\0${pkg}`;
  if (sharedDependencyGraphPackageJsonCache.has(cacheKey)) {
    return sharedDependencyGraphPackageJsonCache.get(cacheKey);
  }
  const packageJson = resolveSharedDependencyGraphPackageJson(pkg);
  sharedDependencyGraphPackageJsonCache.set(cacheKey, packageJson);
  return packageJson;
}

function resolveSharedDependencyGraphPackageJson(pkg: string): PackageJson | undefined {
  const installedPackageJson = getInstalledPackageJson(pkg, {
    packageName: getPackageName(pkg),
  })?.packageJson;
  if (installedPackageJson) return installedPackageJson;
  try {
    const packageJsonPath = resolveModulePath(
      `${getPackageName(pkg)}/package.json`,
      path.join(getPackageDetectionCwd(), 'package.json')
    );
    return JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
  } catch {
    // Fall back to workspace detection below.
  }
  return getWorkspacePackageJson(pkg);
}

// Unshared packages are only edges of the walk below. Read each one where its
// dependent installs it, as Node would: resolving it by name from the project
// root misses under isolated installs, and that fallback searches the whole
// graph per name and warns about packages nobody shares (#1565). A package the
// app installs but the dependent does not (a peer, say) is still found by the
// same node_modules lookup from the project root.
const unsharedDependencyGraphPackageCache = new Map<
  string,
  { packageJson?: Record<string, unknown>; dir: string }
>();

function getUnsharedDependencyGraphPackage(pkg: string, fromDir: string) {
  const projectRoot = getPackageDetectionCwd();
  const cacheKey = `${projectRoot}\0${fromDir}\0${pkg}`;
  if (!unsharedDependencyGraphPackageCache.has(cacheKey)) {
    unsharedDependencyGraphPackageCache.set(
      cacheKey,
      findPackageFrom(pkg, fromDir) ?? findPackageFrom(pkg, projectRoot) ?? { dir: fromDir }
    );
  }
  return unsharedDependencyGraphPackageCache.get(cacheKey)!;
}

// Called from config, resolveId and every loadShare load with the same inputs.
const sharedSingletonConsumedByPeerCache = new WeakMap<object, Map<string, boolean>>();
// What each shared singleton's graph reaches depends on the options, not on the
// share key asked about: walk each graph once instead of once per key (#1565).
const sharedSingletonGraphCache = new WeakMap<
  object,
  Map<string, { reachesRuntime?: boolean; reached?: Set<string> }>
>();

function isSharedSingletonConsumedByPeer(
  pkg: string,
  options: NormalizedModuleFederationOptions,
  requireFederationRuntimeDependency = false
) {
  let cache = sharedSingletonConsumedByPeerCache.get(options);
  if (!cache) sharedSingletonConsumedByPeerCache.set(options, (cache = new Map()));
  const cacheKey = `${getPackageDetectionCwd()}\0${pkg}\0${requireFederationRuntimeDependency}`;
  if (!cache.has(cacheKey)) {
    cache.set(
      cacheKey,
      computeSharedSingletonConsumedByPeer(pkg, options, requireFederationRuntimeDependency)
    );
  }
  return cache.get(cacheKey)!;
}

function computeSharedSingletonConsumedByPeer(
  pkg: string,
  options: NormalizedModuleFederationOptions,
  requireFederationRuntimeDependency: boolean
) {
  const { shared } = options;
  // Subpath shares (for example `preact/hooks`) execute against their package
  // root during module evaluation. Keep the root singleton eager so that the
  // subpath cannot observe an as-yet-uninitialised lazy namespace.
  if (
    !requireFederationRuntimeDependency &&
    Object.entries(shared).some(
      ([key, item]) =>
        key !== pkg && key.startsWith(`${pkg}/`) && item.shareConfig.singleton === true
    )
  ) {
    return true;
  }
  const sharedKeyByPackageName = new Map<string, string>();
  Object.entries(shared)
    .filter(([, item]) => item.shareConfig.singleton === true)
    .forEach(([key]) => {
      const packageName = getPackageName(key);
      const existing = sharedKeyByPackageName.get(packageName);
      if (!existing || key === packageName) {
        sharedKeyByPackageName.set(packageName, key);
      }
    });

  type GraphNode = { name: string; packageJson?: PackageJson; dir: string };
  const sharedNode = (key: string): GraphNode => ({
    name: key,
    packageJson: getSharedDependencyGraphPackageJson(key),
    dir:
      getInstalledPackageJson(key, { packageName: getPackageName(key) })?.dir ??
      getPackageDetectionCwd(),
  });
  const dependencyNode = (dependency: string, from: GraphNode): GraphNode => {
    const sharedDependency = sharedKeyByPackageName.get(dependency);
    if (sharedDependency) return sharedNode(sharedDependency);
    return { name: dependency, ...getUnsharedDependencyGraphPackage(dependency, from.dir) };
  };

  // A shared consumer can reach the federation runtime through an unshared
  // package. Rolldown may then place that consumer on the remote entry's static
  // graph, where its top-level reads happen before hostInit publishes shares.
  const runtimeDependencyCache = new Map<string, boolean>();
  const reachesFederationRuntime = (current: GraphNode, seen: Set<string>): boolean => {
    if (runtimeDependencyCache.has(current.name)) return runtimeDependencyCache.get(current.name)!;
    const dependencies = getDependencyNames(current.packageJson);
    const result = dependencies.some((dependency) => {
      if (
        dependency === '@module-federation/enhanced' ||
        dependency === '@module-federation/runtime' ||
        dependency === '@module-federation/runtime-core'
      ) {
        return true;
      }
      if (seen.has(dependency)) return false;
      seen.add(dependency);
      const reachable = reachesFederationRuntime(dependencyNode(dependency, current), seen);
      seen.delete(dependency);
      return reachable;
    });
    runtimeDependencyCache.set(current.name, result);
    return result;
  };

  // A workspace singleton must assign its exports synchronously (eager) when a
  // peer shared singleton can read them at module-evaluation time. That happens
  // whenever another shared singleton depends on `pkg`: the bundler may evaluate
  // the consumer before `pkg`'s lazy `loadShare` wrapper has populated the share
  // cache, leaving the consumer's top-level read of `pkg`'s bindings undefined.
  // This covers both cyclic graphs and acyclic ones where a package is shared
  // together with one of its subpath exports (see issue #823).
  // `seen` only grows: a package already searched is not searched again.
  const collectReachedSharedKeys = (
    current: GraphNode,
    seen: Set<string>,
    reached: Set<string>
  ): void => {
    for (const dependency of getDependencyNames(current.packageJson)) {
      const sharedDependency = sharedKeyByPackageName.get(dependency);
      if (sharedDependency) reached.add(sharedDependency);
      if (!sharedDependency && !requireFederationRuntimeDependency) continue;
      const next = sharedDependency || dependency;
      if (seen.has(next)) continue;
      seen.add(next);
      collectReachedSharedKeys(dependencyNode(dependency, current), seen, reached);
    }
  };

  return Array.from(sharedKeyByPackageName.values()).some((sharedPkg) => {
    if (sharedPkg === pkg) return false;
    let graphs = sharedSingletonGraphCache.get(options);
    if (!graphs) sharedSingletonGraphCache.set(options, (graphs = new Map()));
    const cacheKey = `${getPackageDetectionCwd()}\0${requireFederationRuntimeDependency}\0${sharedPkg}`;
    let graph = graphs.get(cacheKey);
    if (!graph) graphs.set(cacheKey, (graph = {}));
    if (requireFederationRuntimeDependency) {
      graph.reachesRuntime ??= reachesFederationRuntime(
        sharedNode(sharedPkg),
        new Set([sharedPkg])
      );
      if (!graph.reachesRuntime) return false;
    }
    if (!graph.reached) {
      graph.reached = new Set();
      collectReachedSharedKeys(sharedNode(sharedPkg), new Set([sharedPkg]), graph.reached);
    }
    return graph.reached.has(pkg);
  });
}

function tryResolveImportFromPackageRoot(
  pkg: string,
  root: string,
  exportConditions: string[]
): string | undefined {
  const resolved = resolveBundlerEntry(pkg, root, exportConditions);
  return resolved && resolveWorkspaceEsmEntry(pkg, resolved, root, exportConditions);
}

/**
 * Resolution walks from the project root up to the filesystem root, probing
 * every level, and the shared-module resolver asks for the same few packages
 * tens of thousands of times on a cold dev start. The detection cwd is part of
 * the key because `setPackageDetectionCwd` can move it between config hooks.
 */
const concreteSharedImportSourceCache = new Map<string, string | undefined>();

export function resetConcreteSharedImportSourceCache() {
  concreteSharedImportSourceCache.clear();
}

export function getConcreteSharedImportSource(
  pkg: string,
  shareItem?: ShareItem,
  exportConditions = getWorkspaceEntryConditions()
): string | undefined {
  const configuredImport = shareItem?.shareConfig.import;
  if (typeof configuredImport === 'string') return configuredImport;

  const projectRoot = getPackageDetectionCwd();
  const cacheKey = JSON.stringify([projectRoot, pkg, exportConditions]);
  if (concreteSharedImportSourceCache.has(cacheKey)) {
    return concreteSharedImportSourceCache.get(cacheKey);
  }
  const resolved = resolveConcreteSharedImportSource(pkg, projectRoot, exportConditions);
  concreteSharedImportSourceCache.set(cacheKey, resolved);
  return resolved;
}

function resolveConcreteSharedImportSource(
  pkg: string,
  projectRoot: string,
  exportConditions: string[]
): string | undefined {
  if (tryResolveImportFromPackageRoot(pkg, projectRoot, exportConditions)) {
    return undefined;
  }

  let currentDir = path.dirname(projectRoot);
  while (currentDir !== path.dirname(currentDir)) {
    const resolved = tryResolveImportFromPackageRoot(pkg, currentDir, exportConditions);
    if (resolved) return resolved;
    currentDir = path.dirname(currentDir);
  }

  return (
    tryResolveImportFromPackageRoot(pkg, currentDir, exportConditions) ??
    // pnpm keeps a transitive dependency inside its parent's `node_modules`,
    // out of reach of every `require.resolve` above. The installed lookup
    // reaches it through the dependents that link it.
    getInstalledPackageEntry(pkg, {
      conditions: exportConditions,
      resolveSubpathWithRequire: false,
    })
  );
}

// *** __prebuild__
export { PREBUILD_TAG };

export const TREE_SHAKING_PROVIDER_TAG = '__treeShakingProvider__';
export const TREE_SHAKING_GRAPH_QUERY = '__mf_tree_shaking_graph__';

interface SharedVirtualModuleState {
  preBuildCacheMap: Record<string, VirtualModule>;
  preBuildShareItemMap: Record<string, ShareItem | undefined>;
  treeShakingProviderCacheMap: Record<string, VirtualModule>;
  materializedTreeShakingProviders: Set<string>;
  loadShareCacheMap: Record<string, VirtualModule>;
  warnedMissingImportFalse: Set<string>;
  /** Shares whose wrapper carries no static import of a local share payload. */
  coalescableLoadShares: Set<string>;
  /** Whether the instance generates code for a bundler, once it has written a wrapper. */
  isBundled?: boolean;
  ownerKey: string;
}

const sharedVirtualModuleStates = new WeakMap<
  NormalizedModuleFederationOptions,
  SharedVirtualModuleState
>();
// Only one `federation()` instance's chunking callback survives in the bundler
// output options, so state has to be reachable from a virtual id's owner too.
const sharedVirtualModuleStatesByOwner = new Map<string, SharedVirtualModuleState>();
function getSharedVirtualModuleState(options: NormalizedModuleFederationOptions) {
  let state = sharedVirtualModuleStates.get(options);
  if (!state) {
    state = {
      preBuildCacheMap: Object.create(null),
      preBuildShareItemMap: Object.create(null),
      treeShakingProviderCacheMap: Object.create(null),
      materializedTreeShakingProviders: new Set(),
      loadShareCacheMap: Object.create(null),
      warnedMissingImportFalse: new Set(),
      coalescableLoadShares: new Set(),
      ownerKey: getFederationScopeKey(options),
    };
    sharedVirtualModuleStates.set(options, state);
    sharedVirtualModuleStatesByOwner.set(state.ownerKey, state);
  }
  return state;
}

/** State of the instance that owns a scoped virtual id; `options` covers unscoped ids. */
function getSharedVirtualModuleStateForId(
  id: string | undefined,
  options: NormalizedModuleFederationOptions
): SharedVirtualModuleState {
  const ownState = getSharedVirtualModuleState(options);
  const ownerKey = id === undefined ? undefined : VirtualModule.findById(id)?.getScopeName();
  if (ownerKey === undefined || ownerKey === ownState.ownerKey) return ownState;
  return sharedVirtualModuleStatesByOwner.get(ownerKey) ?? ownState;
}

/**
 * The module this instance created for `id`. Instances with the same config share ids, so
 * `VirtualModule.findById` can return the module of another one, written for a different
 * environment or command.
 */
export function findOwnSharedModule(
  id: string,
  options: NormalizedModuleFederationOptions
): VirtualModule | undefined {
  const { loadShareCacheMap, preBuildCacheMap, treeShakingProviderCacheMap } =
    getSharedVirtualModuleState(options);
  const importId = normalizeVirtualModuleId(id);
  const findIn = (tag: VirtualModuleTag, modules: Record<string, VirtualModule>) => {
    const pkg = getCachedSharedVirtualPkg(id, tag);
    const module = pkg ? modules[pkg] : undefined;
    return module?.getImportId() === importId ? module : undefined;
  };
  return (
    findIn(LOAD_SHARE_TAG, loadShareCacheMap) ??
    findIn(PREBUILD_TAG, preBuildCacheMap) ??
    findIn(TREE_SHAKING_PROVIDER_TAG, treeShakingProviderCacheMap)
  );
}

function createScopedSharedVirtualModule(
  pkg: string,
  tag: VirtualModuleTag,
  options: NormalizedModuleFederationOptions
) {
  return new VirtualModule(pkg, tag, '.js', getSharedVirtualModuleState(options).ownerKey);
}

export function getTreeShakingGraphToken(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const queryStart = id.indexOf('?');
  if (queryStart === -1) return undefined;
  const hashStart = id.indexOf('#', queryStart);
  const query = id.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart);
  const entry = query.split('&').find((part) => part.split('=', 1)[0] === TREE_SHAKING_GRAPH_QUERY);
  if (!entry) return undefined;
  const value = entry.slice(TREE_SHAKING_GRAPH_QUERY.length + 1);
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function stripTreeShakingGraphQuery(id: string): string {
  const queryStart = id.indexOf('?');
  if (queryStart === -1) return id;
  const hashStart = id.indexOf('#', queryStart);
  const pathname = id.slice(0, queryStart);
  const hash = hashStart === -1 ? '' : id.slice(hashStart);
  const query = id.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart);
  const remaining = query
    .split('&')
    .filter(Boolean)
    .filter((part) => part.split('=', 1)[0] !== TREE_SHAKING_GRAPH_QUERY);
  return `${pathname}${remaining.length ? `?${remaining.join('&')}` : ''}${hash}`;
}

export function addTreeShakingGraphQuery(id: string, token: string): string {
  const cleanId = stripTreeShakingGraphQuery(id);
  const hashStart = cleanId.indexOf('#');
  const base = hashStart === -1 ? cleanId : cleanId.slice(0, hashStart);
  const hash = hashStart === -1 ? '' : cleanId.slice(hashStart);
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}${TREE_SHAKING_GRAPH_QUERY}=${encodeURIComponent(token)}${hash}`;
}

function getConcreteTreeShakingExportUsage(
  pkg: string,
  shareItem: ShareItem | undefined,
  options: NormalizedModuleFederationOptions
) {
  return getTreeShakingExportUsage(pkg, shareItem, shareItem?.name, options);
}

export function getTreeShakingSharedProviderName(
  pkg: string,
  options: NormalizedModuleFederationOptions
): string {
  const ownerName = getSharedVirtualModuleState(options).ownerKey;
  return `${ownerName ?? options.internalName}__tree_shaking__${packageNameEncode(pkg)}`;
}

export function getTreeShakingSharedProviderImportId(
  pkg: string,
  options: NormalizedModuleFederationOptions
): string {
  const { treeShakingProviderCacheMap } = getSharedVirtualModuleState(options);
  if (!treeShakingProviderCacheMap[pkg]) {
    treeShakingProviderCacheMap[pkg] = createScopedSharedVirtualModule(
      pkg,
      TREE_SHAKING_PROVIDER_TAG,
      options
    );
  }
  return treeShakingProviderCacheMap[pkg].getImportId();
}

export function hasTreeShakingSharedProvider(
  pkg: string,
  shareItem: ShareItem | undefined,
  options: NormalizedModuleFederationOptions
): boolean {
  const { materializedTreeShakingProviders } = getSharedVirtualModuleState(options);
  const usage = getConcreteTreeShakingExportUsage(pkg, shareItem, options);
  return materializedTreeShakingProviders.has(pkg) && usage?.kind === 'exports';
}

/**
 * Materialize the locally optimized provider as a small ESM container.
 *
 * The normal prebuild module remains the complete fallback. This container only
 * retains the selected exports and is installed as `treeShaking.get` by the
 * generated runtime record. Keeping the two getters distinct lets the Runtime
 * perform its normal usedExports compatibility check and safely choose the full
 * provider when the optimized one is insufficient.
 */
function writeTreeShakingSharedProvider(
  pkg: string,
  shareItem: ShareItem | undefined,
  options: NormalizedModuleFederationOptions,
  exportConditions?: string[]
): void {
  const { materializedTreeShakingProviders, treeShakingProviderCacheMap } =
    getSharedVirtualModuleState(options);
  const usage = getConcreteTreeShakingExportUsage(pkg, shareItem, options);
  if (
    usage?.kind !== 'exports' ||
    !usage.usedExports.length ||
    shareItem?.shareConfig.import === false
  ) {
    materializedTreeShakingProviders.delete(pkg);
    return;
  }
  const usedExports = usage.usedExports;

  const unsupportedExport = usedExports.find(
    (name) => name !== 'default' && !isValidEsmExportName(name)
  );
  if (unsupportedExport) {
    materializedTreeShakingProviders.delete(pkg);
    mfWarn(
      `Tree-shaking shared dependency "${pkg}" was disabled because export ` +
        `"${unsupportedExport}" cannot be represented by the generated ESM provider.`
    );
    return;
  }

  const provider =
    treeShakingProviderCacheMap[pkg] ||
    (treeShakingProviderCacheMap[pkg] = createScopedSharedVirtualModule(
      pkg,
      TREE_SHAKING_PROVIDER_TAG,
      options
    ));
  // Give the optimized provider a distinct module-graph namespace. Otherwise
  // Rollup sees the same package modules in both the complete fallback and the
  // optimized entry, hoists them into one shared chunk, and the "optimized"
  // entry downloads the complete dependency graph.
  const optimizedImportSource = addTreeShakingGraphQuery(
    getConcreteSharedImportSource(pkg, shareItem, exportConditions) || pkg,
    pkg
  );
  const namedExports = usedExports.filter((name) => name !== 'default');
  const namedImports = namedExports
    .map((name, index) => `${name} as __mfTreeShaken_${index}`)
    .join(', ');
  const importLines = [
    namedImports
      ? `import { ${namedImports} } from ${escapeGeneratedStringLiteral(optimizedImportSource)};`
      : '',
    usedExports.includes('default')
      ? `import __mfTreeShakenDefault from ${escapeGeneratedStringLiteral(optimizedImportSource)};`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  const namespaceEntries = [
    ...namedExports.map((name, index) => `[${JSON.stringify(name)}]: __mfTreeShaken_${index}`),
    ...(usedExports.includes('default')
      ? ['default: __mfTreeShakenDefault']
      : [
          `default: { ${namedExports
            .map((name, index) => `[${JSON.stringify(name)}]: __mfTreeShaken_${index}`)
            .join(', ')} }`,
        ]),
  ];

  provider.writeSync(
    `${importLines}
const __mfTreeShakenModule = { ${namespaceEntries.join(', ')} };
Object.defineProperty(__mfTreeShakenModule, "__esModule", {
  value: true,
  enumerable: false,
});
async function init() {}
function get() {
  return () => __mfTreeShakenModule;
}
const usedExports = ${JSON.stringify([...usedExports].sort())};
export { get, init, usedExports };
export default { get, init };
`,
    true
  );
  materializedTreeShakingProviders.add(pkg);
}

export function writePreBuildLibPath(
  pkg: string,
  shareItem: ShareItem | undefined,
  options: NormalizedModuleFederationOptions,
  exportConditions?: string[]
) {
  const { isBundled, preBuildCacheMap, preBuildShareItemMap } =
    getSharedVirtualModuleState(options);
  if (!preBuildCacheMap[pkg]) {
    preBuildCacheMap[pkg] = createScopedSharedVirtualModule(pkg, PREBUILD_TAG, options);
  }
  preBuildShareItemMap[pkg] = shareItem;
  const importSource = getConcreteSharedImportSource(pkg, shareItem) || pkg;
  writeTreeShakingSharedProvider(pkg, shareItem, options, exportConditions);
  if (pkg === 'react/compiler-runtime') {
    const reactShareItem = shareItem ?? {
      name: 'react',
      from: '',
      scope: 'default',
      shareConfig: { singleton: true },
    };
    const reactCacheDescriptor = getSharedCacheDescriptorLiteral('react', reactShareItem);
    preBuildCacheMap[pkg].writeSync(
      `
    ${sharedCacheHelperCode}
    const __mfCacheGlobalKey = ${JSON.stringify(getModuleCacheGlobalKey(exportConditions))};
    export const c = function(size) {
      const cache = globalThis[__mfCacheGlobalKey]?.share;
      const sharedReact = cache && __mfReadSharedCache(cache, ${reactCacheDescriptor});
      const reactExports = sharedReact?.default ?? sharedReact;
      const internals = reactExports?.[${JSON.stringify(REACT_CLIENT_INTERNALS_KEY)}];
      return internals?.H?.useMemoCache(size);
    };
    export default { c };
  `,
      true
    );
    return;
  }
  if (pkg === 'react/jsx-dev-runtime') {
    preBuildCacheMap[pkg].writeSync(
      `
    import * as __mfPrebuildNamespace from ${escapeGeneratedStringLiteral(importSource)};
    const __mfPrebuildExports = ${getDefaultOrNamespaceExpression('__mfPrebuildNamespace')};
    export const Fragment = __mfPrebuildExports.Fragment;
    export const jsxDEV = __mfPrebuildExports.jsxDEV;
    export default __mfPrebuildExports;
  `,
      true
    );
    return;
  }
  if (pkg === 'react/jsx-runtime') {
    preBuildCacheMap[pkg].writeSync(
      `
    import * as __mfPrebuildNamespace from ${escapeGeneratedStringLiteral(importSource)};
    const __mfPrebuildExports = ${getDefaultOrNamespaceExpression('__mfPrebuildNamespace')};
    export const Fragment = __mfPrebuildExports.Fragment;
    export const jsx = __mfPrebuildExports.jsx;
    export const jsxs = __mfPrebuildExports.jsxs;
    export default __mfPrebuildExports;
  `,
      true
    );
    return;
  }
  const namedExports = getSharedNamedExports(pkg, shareItem, exportConditions) ?? [];
  if (namedExports.length > 0) {
    const mutableExports = new Set(
      isLocalOnlyContainer(options) ? getSharedMutableExports(pkg, shareItem, exportConditions) : []
    );
    const copiedExports = namedExports.filter((name) => !mutableExports.has(name));
    const liveExports = namedExports.filter((name) => mutableExports.has(name));
    const namedExportVars = copiedExports.map((_name, i) => `__mf_${i}`);
    const declarations = copiedExports
      .map(
        (name, i) =>
          `const ${namedExportVars[i]} = __mfPrebuildExports[${escapeGeneratedStringLiteral(name)}];`
      )
      .join('\n    ');
    const namedExportLine = copiedExports.length
      ? `export { ${copiedExports.map((name, i) => `${namedExportVars[i]} as ${name}`).join(', ')} };`
      : '';
    const liveExportLine = liveExports.length
      ? `export { ${liveExports.join(', ')} } from ${escapeGeneratedStringLiteral(importSource)};`
      : '';

    preBuildCacheMap[pkg].writeSync(
      `
    import * as __mfPrebuildNamespace from ${escapeGeneratedStringLiteral(importSource)};
    const __mfPrebuildExports = __mfPrebuildNamespace;
    ${declarations}
    ${namedExportLine}
    ${liveExportLine}
    ${getPreBuildDefaultExport('__mfPrebuildNamespace', isBundled)}
  `,
      true
    );
    return;
  }
  preBuildCacheMap[pkg].writeSync(
    `
    import * as __mfPrebuildExports from ${escapeGeneratedStringLiteral(importSource)};
    export * from ${escapeGeneratedStringLiteral(importSource)};
    ${getPreBuildDefaultExport('__mfPrebuildExports', isBundled)}
  `,
    true
  );
}

/** Re-render already materialized wrappers after import analysis discovers exports. */
export function refreshTreeShakingModules(
  options: NormalizedModuleFederationOptions,
  environment: TargetEnvironment
) {
  const { preBuildShareItemMap } = getSharedVirtualModuleState(options);
  for (const [pkg, shareItem] of Object.entries(preBuildShareItemMap)) {
    if (!shareItem?.shareConfig.treeShaking) continue;
    writePreBuildLibPath(pkg, shareItem, options, environment.exportConditions);
    writeLoadShareModule(pkg, shareItem, options, environment);
  }
}
export function getPreBuildLibImportId(
  pkg: string,
  options: NormalizedModuleFederationOptions
): string {
  const { preBuildCacheMap } = getSharedVirtualModuleState(options);
  if (!preBuildCacheMap[pkg]) {
    preBuildCacheMap[pkg] = createScopedSharedVirtualModule(pkg, PREBUILD_TAG, options);
  }
  const importId = preBuildCacheMap[pkg].getImportId();
  return importId;
}
export function getPreBuildShareItem(
  pkg: string,
  options: NormalizedModuleFederationOptions
): ShareItem | undefined {
  return getSharedVirtualModuleState(options).preBuildShareItemMap[pkg];
}

export function getSharedImportSource(
  pkg: string,
  shareItem: ShareItem | undefined,
  options: NormalizedModuleFederationOptions,
  exportConditions?: string[]
): string {
  return (
    getConcreteSharedImportSource(pkg, shareItem, exportConditions) ||
    getPreBuildLibImportId(pkg, options)
  );
}

// *** __loadShare__
export { LOAD_SHARE_TAG };

export function getLoadShareModulePath(
  pkg: string,
  options: NormalizedModuleFederationOptions
): string {
  const { loadShareCacheMap } = getSharedVirtualModuleState(options);
  if (!loadShareCacheMap[pkg]) {
    loadShareCacheMap[pkg] = createScopedSharedVirtualModule(pkg, LOAD_SHARE_TAG, options);
  }
  return loadShareCacheMap[pkg].getImportId();
}

function getCachedSharedVirtualPkg(id: string, tag: VirtualModuleTag): string | undefined {
  // Most resolved ids are not shared virtual ids. Fast reject before
  // normalization/decoding work on the resolveId hot path.
  if (!id.includes(tag)) return;
  const normalized = normalizeVirtualModuleId(id);
  if (!normalized.startsWith('virtual:mf:')) return;

  const start = normalized.indexOf(tag);
  if (start === -1) return;

  const encodedPkgStart = start + tag.length;
  const end = normalized.indexOf(tag, encodedPkgStart);
  if (end === -1) return;

  return packageNameDecode(normalized.slice(encodedPkgStart, end));
}

export function getCachedPreBuildPkg(id: string): string | undefined {
  return getCachedSharedVirtualPkg(id, PREBUILD_TAG);
}

export function getCachedLoadSharePkg(id: string): string | undefined {
  return getCachedSharedVirtualPkg(id, LOAD_SHARE_TAG);
}

export function materializeCachedLoadShareModule(options: {
  id: string;
  shared: NormalizedShared;
  environment: TargetEnvironment;
  findSharedKey: (source: string, shared: NormalizedShared) => string | undefined;
  addUsedShares: (pkg: string) => void;
  writeLocalSharedImportMap: () => void;
  federationOptions: NormalizedModuleFederationOptions;
}): void {
  const pkg = getCachedLoadSharePkg(options.id);
  if (!pkg) return;
  const key = options.findSharedKey(pkg, options.shared);
  if (!key) return;

  const shareItem = options.shared[key];
  writeLoadShareModule(pkg, shareItem, options.federationOptions, options.environment);
  if (shareItem.shareConfig.import !== false) {
    writePreBuildLibPath(pkg, shareItem, options.federationOptions);
  }
  options.addUsedShares(pkg);
  options.writeLocalSharedImportMap();
}

// Owner keys embed a process-wide generation counter, so a loadShare id is
// only resolvable in the process (and config generation) that minted it. But
// Vite's dependency optimizer persists these ids inside node_modules/.vite:
// a config re-evaluation or a fresh dev-server process mints new generations,
// and cached deps referencing the old owner would fail to resolve until the
// cache is deleted. When a stale id was minted by an earlier generation
// of THIS instance, redirect it to the current generation's module instead.
export function findCurrentLoadShareForStaleOwnerId(
  id: string,
  shared: NormalizedShared,
  findSharedKey: (source: string, shared: NormalizedShared) => string | undefined,
  options: NormalizedModuleFederationOptions
): VirtualModule | undefined {
  const pkg = getOwnedCachedLoadSharePkg(id, options);
  if (!pkg) return;
  if (!findSharedKey(pkg, shared)) return;
  return getSharedVirtualModuleState(options).loadShareCacheMap[pkg];
}

/**
 * The package of a loadShare id minted by this federation instance, in any config
 * generation. Owner keys are scoped per instance; other instances handle their own ids.
 */
export function getOwnedCachedLoadSharePkg(
  id: string,
  options: NormalizedModuleFederationOptions
): string | undefined {
  const pkg = getCachedLoadSharePkg(id);
  if (!pkg) return;
  const normalized = normalizeVirtualModuleId(id);
  const encodedOwnerKey = normalized.slice(
    'virtual:mf:'.length,
    normalized.indexOf(LOAD_SHARE_TAG)
  );
  // A long owner key is hashed down to a prefix that can cut off the owner infix, or even
  // the name; then only this generation's exact key is recognized.
  if (
    !encodedNameStartsWith(encodedOwnerKey, options.internalName, MF_OWNER_INFIX) &&
    encodedOwnerKey !== packageNameEncode(getFederationScopeKey(options))
  )
    return;
  return pkg;
}

function getSharedCacheReadExpression(cacheDescriptor: string, treeShakingConsumer?: string) {
  return treeShakingConsumer
    ? `__mfReadTreeShakingSharedSelection(__mfModuleCache.share, ${cacheDescriptor}, ${JSON.stringify(treeShakingConsumer)})`
    : `__mfReadSharedCache(__mfModuleCache.share, ${cacheDescriptor})`;
}

/**
 * Eager workspace singleton wrapper: reads the shared cache synchronously and falls back to the local
 * namespace. Inside the fallback's own evaluation cycle that namespace is not initialized yet (undefined in
 * a merged chunk, TDZ bindings otherwise), so the exports stay unassigned until the deferred cache write
 * re-applies them; a host-provided copy re-applies them through the cache subscription as before.
 */
function generateEagerWorkspaceSingletonExports(
  edges: LocalPayloadEdges,
  namedExports: string[],
  importSource: string,
  cacheDescriptor: string,
  cacheOwner: string,
  treeShakingConsumer?: string,
  mutableExports: string[] = []
) {
  const copiedExports = namedExports.filter((name) => !mutableExports.includes(name));
  const namedExportVars = copiedExports.map((_name, i) => `__mf_${i}`);
  const declarations =
    namedExports.length > 0
      ? ['let __mf_default;', ...namedExportVars.map((name) => `let ${name};`)].join('\n    ')
      : 'let __mf_default;';
  const assignments = [
    ...copiedExports.map(
      (name, i) => `${namedExportVars[i]} = mod[${escapeGeneratedStringLiteral(name)}];`
    ),
    '__mf_default = mod.default ?? mod;',
  ].join('\n      ');
  const namedExportLine =
    copiedExports.length > 0
      ? `\n    export { ${copiedExports.map((name, i) => `${namedExportVars[i]} as ${name}`).join(', ')} };`
      : '';
  const mutableExportLine = mutableExports.length
    ? `\n    ${edges.reExportNames(mutableExports, importSource)}`
    : '';

  return `${edges.importNamespace(importSource)}
    let exportModule = ${getSharedCacheReadExpression(cacheDescriptor, treeShakingConsumer)};
    if (exportModule === undefined) {
      Promise.resolve().then(() => {
        if (__mfReadSharedCache(__mfModuleCache.share, ${cacheDescriptor}) !== undefined) return;
        const localShare = __mfInitializedLocalShare(__mfLocalShare);
        if (localShare !== undefined) {
          __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, localShare, ${cacheOwner});
        }
      });
      exportModule = __mfLocalShare;
    }
    ${declarations}
    const __mfApplyEagerShareExports = (mod) => {
      ${assignments}
    };
    const __mfApplyEagerShareExportsWhenReady = (mod) => {
      if (mod === undefined) return;
      try {
        __mfApplyEagerShareExports(mod);
      } catch (error) {
        if (!(error instanceof ReferenceError)) throw error;
      }
    };
    __mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplyEagerShareExports);
    __mfApplyEagerShareExportsWhenReady(exportModule);
    export { __mf_default as default };${namedExportLine}${mutableExportLine}`;
}
function generateLazyWorkspaceSingletonExports(
  edges: LocalPayloadEdges,
  namedExports: string[],
  importSource: string,
  cacheDescriptor: string,
  cacheOwner: string,
  treeShakingConsumer?: string,
  serveLocalFallback = false,
  mutableExports: string[] = [],
  deferredEntryFallback = false,
  ssrLocalFallback = true
) {
  const copiedExports = namedExports.filter((name) => !mutableExports.includes(name));
  const namedExportVars = copiedExports.map((_name, i) => `__mf_${i}`);
  const declarations =
    namedExports.length > 0
      ? ['let __mf_default;', ...namedExportVars.map((name) => `let ${name};`)].join('\n    ')
      : 'let __mf_default;';
  const assignments =
    copiedExports.length > 0
      ? [
          ...copiedExports.map(
            (name, i) => `${namedExportVars[i]} = mod[${escapeGeneratedStringLiteral(name)}];`
          ),
          '__mf_default = mod.default ?? mod;',
        ].join('\n      ')
      : '__mf_default = mod.default ?? mod;';
  const namedExportLine =
    copiedExports.length > 0
      ? `\n    export { ${copiedExports.map((name, i) => `${namedExportVars[i]} as ${name}`).join(', ')} };`
      : '';
  const mutableExportLine = mutableExports.length
    ? `\n    ${edges.reExportNames(mutableExports, importSource)}`
    : '';
  const applyLocalFallback = `exportModule = __mfNormalizeShareModule(__mfLocalShare);
      __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});
      __mfApplyLazyShareExports(exportModule);`;
  const readDeferredShare = getSharedCacheReadExpression(cacheDescriptor, treeShakingConsumer);
  // A second federation() plugin on the same page is not initialized by the HTML
  // bootstrap, so its initPromise stays pending. Waiting only on that promise
  // pins the shared pendingShareLoads barrier and the entry never runs. A
  // sibling container publishes into the same cache; that write has to unblock
  // the local fallback too. The local import still happens only when
  // neither init nor the cache produced a provider. The cache subscription is
  // never removed (listener sets have no unsubscribe); a settled promise
  // ignores later notifications.
  const deferredEntryLoad = `Promise.race([
          initPromise.then(() => ${readDeferredShare}),
          new Promise((resolve) => {
            const current = ${readDeferredShare};
            if (current !== undefined) resolve(current);
            else __mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, resolve);
          })
        ]).then((cached) => {
          exportModule = cached;
          if (exportModule !== undefined) {
            __mfApplyLazyShareExports(exportModule);
            return;
          }
          return import(${escapeGeneratedStringLiteral(importSource)}).then((mod) => {
            exportModule = __mfNormalizeShareModule(mod);
            __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});
          });
        })`;
  const deferredInitLoad = `initPromise.then(() => {
          exportModule = ${readDeferredShare};
          if (exportModule !== undefined) {
            __mfApplyLazyShareExports(exportModule);
            return;
          }
          return import(${escapeGeneratedStringLiteral(importSource)}).then((mod) => {
            exportModule = __mfNormalizeShareModule(mod);
            __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});
          });
        })`;

  // Client entry-injected deferred fallbacks wait for the host cache or init
  // (Promise.race) so a hosted remote does not evaluate its local prebuild.
  // SSR still applies the local copy immediately when the share cache has no
  // provider yet: module-scope consumers (e.g. vue `defineComponent`) run during
  // evaluation, before async init. `prependWorkspaceSingletonSsrImport` then
  // adds the local payload edge in the server load hook. react-dom/client is
  // the exception — loading an unused local renderer registers it and splits
  // React identity (#1335), so it keeps skipping the SSR branch.
  const synchronousFallbackConditions = [
    ...(ssrLocalFallback ? ['import.meta.env.SSR'] : []),
    // No DEV guard: React Router's build compiles this serve-shaped wrapper (its child
    // dev server re-registers the module), and its route modules evaluate before host init (#1621).
    ...(serveLocalFallback ? ["typeof __mfLocalShare !== 'undefined'"] : []),
  ];
  const trackPendingLoad = `__mfTrackPendingShareLoad(${deferredEntryFallback ? deferredEntryLoad : deferredInitLoad});`;
  const resolveMissingShare =
    synchronousFallbackConditions.length > 0
      ? `if (${synchronousFallbackConditions.join(' || ')}) {
        ${applyLocalFallback}
      } else {
        ${trackPendingLoad}
      }`
      : trackPendingLoad;

  const body = `${declarations}
    const __mfApplyLazyShareExports = (mod) => {
      exportModule = mod;
      ${assignments}
    };
    __mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplyLazyShareExports);
    let exportModule = ${readDeferredShare};
    if (exportModule === undefined) {
      ${resolveMissingShare}
    } else {
      __mfApplyLazyShareExports(exportModule);
    }
    export { __mf_default as default, exportModule as __moduleExports };${namedExportLine}${mutableExportLine}`;

  return body;
}

const WORKSPACE_SINGLETON_SSR_LOCAL_SHARE = '__mfNormalizeShareModule(__mfLocalShare)';

export function prependWorkspaceSingletonSsrImport(code: string): string {
  if (!code.includes('if (import.meta.env.SSR)')) return code;
  if (!code.includes(WORKSPACE_SINGLETON_SSR_LOCAL_SHARE)) return code;

  const localShareImport =
    /^[ \t]*import\s+\*\s+as\s+__mfLocalShare\s+from\s+(['"])(.+?)\1\s*;?[ \t]*\r?\n?/gm;
  let hasLocalShareImport = false;
  code = code.replace(localShareImport, (statement) => {
    if (hasLocalShareImport) return '';
    hasLocalShareImport = true;
    return statement;
  });
  if (hasLocalShareImport) return code;

  const importMatch =
    code.match(
      /initPromise\.then\(\(\)\s*=>\s*\{[\s\S]*?\breturn import\((["'])(.+?)\1\)\.then\(\(mod\)\s*=>\s*\{[\s\S]*?__mfApplyLazyShareExports/
    ) ??
    code.match(
      /initPromise\.then\(\(\)\s*=>\s*\n\s*import\((["'])(.+?)\1\)\.then\(\(mod\)\s*=>\s*\{[\s\S]*?__mfApplyLazyShareExports/
    ) ??
    code.match(/import\((["'])(.+?)\1\)/);
  if (!importMatch) return code;

  const quote = importMatch[1];
  const importSource = importMatch[2];
  return `import * as __mfLocalShare from ${quote}${importSource}${quote};\n${code}`;
}

function generateDeferredHostProvidedExports(
  namedExports: string[],
  pkg: string,
  cacheDescriptor: string,
  treeShakingConsumer?: string
) {
  const namedExportVars = namedExports.map((_name, i) => `__mf_${i}`);
  const declarations = ['let __mf_default;', ...namedExportVars.map((name) => `let ${name};`)].join(
    '\n    '
  );
  const assignments = [
    ...namedExports.map(
      (name, i) => `${namedExportVars[i]} = exportModule[${escapeGeneratedStringLiteral(name)}];`
    ),
    '__mf_default = exportModule.default ?? exportModule;',
  ].join('\n      ');
  const namedExportLine =
    namedExports.length > 0
      ? `\n    export { ${namedExports.map((name, i) => `${namedExportVars[i]} as ${name}`).join(', ')} };`
      : '';

  // A share seeded by a later batch, after this wrapper evaluated, still binds once it reaches the cache,
  // even if the pending load below has already rejected with the "imported before bootstrap" error.
  const subscribeToLateShare = treeShakingConsumer
    ? ''
    : `__mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, (mod) => {
        exportModule = mod;
        __mfPromiseState.missingShares?.delete(${escapeGeneratedStringLiteral(pkg)});
        __mfApplyHostProvidedExports(mod);
      });
      `;

  return `${declarations}
    const __mfApplyHostProvidedExports = (exportModule) => {
      ${assignments}
    };
    let exportModule = ${getSharedCacheReadExpression(cacheDescriptor, treeShakingConsumer)};
    if (exportModule === undefined) {
      ${subscribeToLateShare}__mfTrackPendingShareLoad(initPromise.then(() => {
        exportModule = ${getSharedCacheReadExpression(cacheDescriptor, treeShakingConsumer)};
        // A share init() left to its dynamic import is normally bridged before that import runs;
        // bridge it here when this wrapper is reached another way.
        if (exportModule === undefined && typeof __mfPromiseState.loadLazyShares === "function") {
          return __mfPromiseState.loadLazyShares([${escapeGeneratedStringLiteral(pkg)}]).then(() => {
            exportModule = ${getSharedCacheReadExpression(cacheDescriptor, treeShakingConsumer)};
          });
        }
      }).then(() => {
        if (exportModule === undefined) {
          // get() can miss this rejection, since a settled load leaves pendingShareLoads. Keep the name for it.
          (__mfPromiseState.missingShares ||= new Set()).add(${escapeGeneratedStringLiteral(pkg)});
          throw new Error("[Module Federation] Shared module ${pkg} was imported before federation bootstrap finished.");
        }
        __mfApplyHostProvidedExports(exportModule);
      }));
    } else {
      __mfApplyHostProvidedExports(exportModule);
    }
    export { __mf_default as default, exportModule as __moduleExports };${namedExportLine}`;
}

function selectImportFalseNamedExports(
  detectedNamedExports: string[] | undefined,
  usage?: TreeShakingExportUsage
) {
  if (!detectedNamedExports || usage?.kind !== 'exports') {
    return detectedNamedExports ?? [];
  }

  const usedNamedExports = new Set(usage.usedExports.filter((name) => name !== 'default'));
  if ([...usedNamedExports].some((name) => !detectedNamedExports.includes(name))) {
    return detectedNamedExports;
  }
  return detectedNamedExports.filter((name) => usedNamedExports.has(name));
}

function generateShareModuleUnwrapCode({
  source,
  preserveNamedExports,
  stopWithReturn,
}: {
  source: string;
  preserveNamedExports: boolean;
  stopWithReturn?: string;
}) {
  const stopLine = stopWithReturn
    ? `if (!defaultExport || typeof defaultExport !== "object") return ${stopWithReturn};`
    : `if (!defaultExport || typeof defaultExport !== "object") break;`;
  const namedExportGuard = preserveNamedExports
    ? `
        const namedValues = Object.keys(current).filter((key) => key !== "default").map((key) => current[key]);
        if (namedValues.length > 0 && namedValues.some((value) => value !== undefined)) break;`
    : '';

  return `let current = ${source};
      for (let i = 0; i < 5; i++) {
        const defaultExport = current?.default;
        ${stopLine}${namedExportGuard}
        current = defaultExport;
      }
      return current;`;
}

const normalizeLocalShareModuleCode = `const __mfNormalizeShareModule = (mod) => {
      const normalized = (() => {
        ${generateShareModuleUnwrapCode({ source: 'mod', preserveNamedExports: true })}
      })();
      return normalized && Object.getPrototypeOf(normalized) === null
        ? Object.assign({}, normalized)
        : normalized;
    };`;
const initializedLocalShareModuleCode = `const __mfInitializedLocalShare = (mod) => {
      if (mod === undefined) return undefined;
      try {
        return __mfNormalizeShareModule(mod);
      } catch (error) {
        if (error instanceof ReferenceError) return undefined;
        throw error;
      }
    };`;

/**
 * Static edges from a wrapper to its own share payload. A wrapper with an edge
 * carries that payload into its chunk, so merging it lets
 * `localSharedImportMap`'s `get()` import a chunk whose init is already running.
 *
 * Every `from` clause in a wrapper body is built here. One emitted directly
 * would make the wrapper look mergeable when it isn't.
 */
type LocalPayloadEdges = ReturnType<typeof createLocalPayloadEdges>;

function createLocalPayloadEdges() {
  let edges = 0;
  return {
    importNamespace(source: string): string {
      edges++;
      return `import * as __mfLocalShare from ${escapeGeneratedStringLiteral(source)};`;
    },
    reExportAll(source: string): string {
      edges++;
      return `export * from ${escapeGeneratedStringLiteral(source)}`;
    },
    reExportNames(names: readonly string[], source: string): string {
      if (names.length === 0) return '';
      edges++;
      return `export { ${names.join(', ')} } from ${escapeGeneratedStringLiteral(source)};`;
    },
    get none(): boolean {
      return edges === 0;
    },
  };
}

// Eager and consume-only wrappers are chunked elsewhere, so importing the
// hoisted helpers would only tie them to a chunk they are not in.
function recordCoalescability(
  pkg: string,
  hasNoLocalPayloadEdge: boolean,
  isBundled: boolean,
  shareConfig: ShareItem['shareConfig'],
  coalescableLoadShares: Set<string>
): boolean {
  const coalescable =
    isBundled &&
    shareConfig.eager !== true &&
    shareConfig.import !== false &&
    hasNoLocalPayloadEdge;

  if (coalescable) coalescableLoadShares.add(pkg);
  else coalescableLoadShares.delete(pkg);
  return coalescable;
}

/**
 * `prependWorkspaceSingletonSsrImport` adds a local-payload edge in the server
 * build's load hook, after this module has generated the wrapper. `id` names
 * the owning instance when the hook belongs to a different one.
 */
export function markLoadShareWrapperNotCoalescable(
  pkg: string,
  options: NormalizedModuleFederationOptions,
  id?: string
): void {
  getSharedVirtualModuleStateForId(id, options).coalescableLoadShares.delete(pkg);
}

/** With `id`, answers from the owning instance's state, whichever instance asks. */
export function isCoalescableLoadShareWrapper(
  pkg: string,
  options: NormalizedModuleFederationOptions,
  id?: string
): boolean {
  return getSharedVirtualModuleStateForId(id, options).coalescableLoadShares.has(pkg);
}

/** Keeps runtime-shared React dispatchers usable when a mixed-mode remote swaps them in. */
const REACT_MIXED_MODE_GUARD = `const __mfReactInternals = mod[${JSON.stringify(REACT_CLIENT_INTERNALS_KEY)}];
if (__mfReactInternals && "A" in __mfReactInternals) {
  let __mfReactDispatcher = __mfReactInternals.A;
  Object.defineProperty(__mfReactInternals, "A", {
    configurable: true,
    enumerable: true,
    get: () => __mfReactDispatcher,
    set: (next) => {
      if (next && typeof next.getOwner !== "function") next.getOwner = () => null;
      __mfReactDispatcher = next;
    },
  });
  __mfReactInternals.A = __mfReactDispatcher;
}`;

export function writeLoadShareModule(
  pkg: string,
  shareItem: ShareItem,
  options: NormalizedModuleFederationOptions,
  environment: TargetEnvironment,
  importFalseExportUsage?: TreeShakingExportUsage
) {
  const { exportConditions, resolveExtensions } = environment;
  const state = getSharedVirtualModuleState(options);
  const { loadShareCacheMap, coalescableLoadShares } = state;
  state.isBundled = environment.isBundled;
  // React Router creates a dev server with the same config during its build. Its route modules
  // evaluate before host init, so they need the synchronous local fallback of dev (#1621).
  const isBundled =
    environment.isBundled &&
    sharedVirtualModuleStatesByOwner.get(state.ownerKey)?.isBundled !== false;
  const edges = createLocalPayloadEdges();
  if (!loadShareCacheMap[pkg]) {
    loadShareCacheMap[pkg] = createScopedSharedVirtualModule(pkg, LOAD_SHARE_TAG, options);
  }
  let importLine = getRuntimeModuleCacheBootstrapCode(exportConditions, true);
  const cacheDescriptor = getSharedCacheDescriptorLiteral(pkg, shareItem);
  const cacheOwner = JSON.stringify(options.name);
  const runtimeInitOwnerImportId = getRuntimeInitStatusImportId(options);
  const treeShakingConsumer =
    isBundled && shareItem.shareConfig.treeShaking ? options.name : undefined;

  // import: false means the host must provide this module — the remote has no local copy.
  // Generate a minimal loadShare module that just delegates to the runtime.
  // No prebuild imports, no dev warming imports.
  if (shareItem.shareConfig.import === false) {
    // Try to detect named exports from locally installed devDependencies.
    // This enables `import { ref } from 'vue'` even though the module is provided by the host.
    // For packages that aren't installed, fall back to default-only export.
    const detectedNamedExports = getPackageNamedExports(pkg, exportConditions, resolveExtensions);
    const namedExports = selectImportFalseNamedExports(
      detectedNamedExports,
      importFalseExportUsage
    );
    let exportLine: string;
    if (namedExports.length > 0) {
      exportLine = generateDeferredHostProvidedExports(
        namedExports,
        pkg,
        cacheDescriptor,
        treeShakingConsumer
      );
    } else {
      const { warnedMissingImportFalse } = getSharedVirtualModuleState(options);
      if (
        detectedNamedExports === undefined &&
        !shareItem.shareConfig.suppressMissingImportWarning &&
        !warnedMissingImportFalse.has(pkg)
      ) {
        warnedMissingImportFalse.add(pkg);
        mfWarn(
          `Shared dependency "${pkg}" has import: false but is not installed locally.\n` +
            `  Named imports (e.g. import { ... } from '${pkg}') will not work in production builds.\n` +
            `  Install it as a devDependency to enable named export detection.`
        );
      }
      exportLine = generateDeferredHostProvidedExports(
        [],
        pkg,
        cacheDescriptor,
        treeShakingConsumer
      );
    }
    recordCoalescability(pkg, edges.none, isBundled, shareItem.shareConfig, coalescableLoadShares);
    loadShareCacheMap[pkg].writeSync(
      `
    ${getRuntimeInitPromiseBootstrapCode(runtimeInitOwnerImportId)}
    ${importLine}
    ${sharedCacheHelperCode}
    ${exportLine}
  `,
      true
    );
    return;
  }

  // Normal path: package is installed locally, create full loadShare with prebuild fallback.
  const concreteSharedImportSource = getConcreteSharedImportSource(
    pkg,
    shareItem,
    exportConditions
  );
  const sharedImportSource = concreteSharedImportSource || getPreBuildLibImportId(pkg, options);
  const devImportSource = concreteSharedImportSource || pkg;
  const localProviderPath = getLocalProviderImportPath(pkg, exportConditions);
  const coherentLocalSource = concreteSharedImportSource || localProviderPath || devImportSource;
  const isWorkspacePackage =
    isWorkspacePackageEntry(pkg, localProviderPath) ||
    isWorkspacePackageEntry(pkg, concreteSharedImportSource);
  const lazyLocalFallbackSource = !isBundled
    ? concreteSharedImportSource || localProviderPath || devImportSource
    : concreteSharedImportSource || localProviderPath || sharedImportSource;
  const skipServePrebuildWarmup = !isBundled && (pkg === 'lit' || pkg.startsWith('lit/'));
  const detectedNamedExports = getSharedNamedExports(
    pkg,
    shareItem,
    exportConditions,
    resolveExtensions
  );
  const namedExports = detectedNamedExports ?? [];
  const mutableExports = new Set(
    isLocalOnlyContainer(options) ? getSharedMutableExports(pkg, shareItem, exportConditions) : []
  );
  const copiedNamedExports = namedExports.filter((name) => !mutableExports.has(name));
  const liveNamedExports = namedExports.filter((name) => mutableExports.has(name));
  const liveNamedExportLine = edges.reExportNames(liveNamedExports, sharedImportSource);
  const hasCompleteExportCoverage = detectedNamedExports !== undefined;
  const isSingleton = shareItem.shareConfig.singleton === true;
  const isWorkspaceSingleton = isWorkspacePackage && isSingleton;
  // The React family keeps its synchronous wrapper, which carries the mixed-mode guard.
  // A singleton read at module-evaluation time by a peer singleton with a
  // federation-runtime dependency also stays synchronous: the bundler can place that
  // peer on the remote entry's static graph, where it runs before init() publishes any
  // share (#1196).
  const canDeferSingletonWithRemotes =
    isSingleton &&
    hasRemotes(options) &&
    !isReactFamilyShare(pkg) &&
    // solid-js/web re-exports solid-js at evaluation time and would snapshot its unbound exports.
    pkg !== 'solid-js' &&
    !isSharedSingletonConsumedByPeer(pkg, options, true);
  // version-first negotiates a singleton against this container's remotes, so the local
  // copy is only a fallback. A static import would evaluate it even when a remote's higher
  // version is selected and run its top-level side effects twice (#1527); load it through
  // import() only when init() leaves the cache empty.
  const negotiatesSingletonWithRemotes =
    canDeferSingletonWithRemotes && options.shareStrategy === 'version-first';
  // A dev remote must not evaluate its unused local copies either: next to the host's
  // instance they download the package again and repeat its side effects. A remote that
  // also has remotes keeps the exceptions above, apart from react-dom/client, which
  // fails React's version check against the host's react (#1646).
  const servesRemoteSingletonFallback =
    !isBundled &&
    isSingleton &&
    isRemoteContainer(options) &&
    (!hasRemotes(options) || pkg === REACT_DOM_CLIENT_SHARE || canDeferSingletonWithRemotes);
  const usesDeferredSingletonFallback =
    hasCompleteExportCoverage &&
    shareItem.shareConfig.eager !== true &&
    (isWorkspacePackage ||
      negotiatesSingletonWithRemotes ||
      servesRemoteSingletonFallback ||
      (isBundled &&
        isRemoteContainer(options) &&
        !isSharedSingletonConsumedByPeer(pkg, options, true)));
  const isConsumedByPeerSingleton = isSharedSingletonConsumedByPeer(pkg, options);
  const usesEntryInjectedRemoteFallback =
    hasCompleteExportCoverage &&
    !isWorkspaceSingleton &&
    isRemoteContainer(options) &&
    isSingleton &&
    options.hostInitInjectLocation === 'entry' &&
    (isBundled || isConsumedByPeerSingleton);
  // Entry injection evaluates the remote entry before hostInit registers shares.
  // Keep React core and its subpaths synchronous for CJS identity. A peer
  // singleton with a federation-runtime dependency can also pull its dependency
  // into the remote entry's static graph (#1196), so keep that dependency
  // synchronous. Other singletons can wait for a host cache write or init before
  // loading their local fallback on the client. SSR still uses a synchronous
  // local fallback when the cache is empty so module-scope consumers bind
  // during evaluation. Respect an explicit eager share choice.
  // react-dom/client must always take this path, including on the server:
  // evaluating an unused local renderer registers it and splits React identity
  // (#1335).
  // A built entry-injected host seeds it in hostInit before its app code runs.
  // Another host on the page may have seeded a different version; evaluating
  // this host's unused copy would then fail React's version check (#527).
  const defersHostReactDomClient =
    isBundled &&
    hasCompleteExportCoverage &&
    isSingleton &&
    pkg === REACT_DOM_CLIENT_SHARE &&
    !isWorkspaceSingleton &&
    options.hostInitInjectLocation === 'entry' &&
    hasRemotes(options) &&
    // vinext's browser bootstrap calls hydrateRoot before the deferred import binds.
    !hasPackageDependency('vinext');
  const usesDeferredEntryInjectedSingletonFallback =
    defersHostReactDomClient ||
    (usesEntryInjectedRemoteFallback &&
      !isReactCoreShare(pkg) &&
      (pkg === REACT_DOM_CLIENT_SHARE ||
        (shareItem.shareConfig.eager !== true &&
          !isSharedSingletonConsumedByPeer(pkg, options, true))));
  const usesEagerWorkspaceFallback =
    hasCompleteExportCoverage &&
    isWorkspaceSingleton &&
    !servesRemoteSingletonFallback &&
    (isConsumedByPeerSingleton || shareItem.shareConfig.eager === true);
  const usesDeferredTreeShakingFallback = hasCompleteExportCoverage && Boolean(treeShakingConsumer);
  // version-first can move a non-singleton to a higher registered version once remotes have
  // registered (#1503), so its exports must follow cache writes the way a singleton's do.
  const rebindsSharedExports = isSingleton || options.shareStrategy === 'version-first';
  const reactMixedModeGuard = pkg === 'react' && isSingleton ? REACT_MIXED_MODE_GUARD : '';
  let exportLine: string;
  let initBlock = '';
  if (usesDeferredTreeShakingFallback) {
    importLine = `${getRuntimeInitPromiseBootstrapCode(runtimeInitOwnerImportId)}\n    ${importLine}`;
    exportLine = generateLazyWorkspaceSingletonExports(
      edges,
      namedExports,
      lazyLocalFallbackSource,
      cacheDescriptor,
      cacheOwner,
      treeShakingConsumer,
      !isBundled && !servesRemoteSingletonFallback && (isWorkspaceSingleton || isWorkspacePackage),
      liveNamedExports
    );
  } else if (usesDeferredEntryInjectedSingletonFallback) {
    importLine = `${getRuntimeInitPromiseBootstrapCode(runtimeInitOwnerImportId)}\n    ${importLine}`;
    exportLine = generateLazyWorkspaceSingletonExports(
      edges,
      namedExports,
      lazyLocalFallbackSource,
      cacheDescriptor,
      cacheOwner,
      treeShakingConsumer,
      false,
      liveNamedExports,
      true,
      pkg !== REACT_DOM_CLIENT_SHARE
    );
  } else if (usesEagerWorkspaceFallback || usesEntryInjectedRemoteFallback) {
    exportLine = generateEagerWorkspaceSingletonExports(
      edges,
      namedExports,
      lazyLocalFallbackSource,
      cacheDescriptor,
      cacheOwner,
      treeShakingConsumer,
      liveNamedExports
    );
  } else if (usesDeferredSingletonFallback) {
    importLine = `${getRuntimeInitPromiseBootstrapCode(runtimeInitOwnerImportId)}\n    ${importLine}`;
    exportLine = generateLazyWorkspaceSingletonExports(
      edges,
      namedExports,
      lazyLocalFallbackSource,
      cacheDescriptor,
      cacheOwner,
      treeShakingConsumer,
      !isBundled && !servesRemoteSingletonFallback && (isWorkspaceSingleton || isWorkspacePackage),
      liveNamedExports
    );
  } else if (detectedNamedExports === undefined) {
    // Unknown export coverage cannot be rebound safely: a live default backed by
    // the shared cache plus `export *` backed by the local source can mix two
    // singleton instances. Keep the complete proxy on the local namespace.
    exportLine = `const __mfDefaultExport = (() => {
      ${generateShareModuleUnwrapCode({
        source: '__mfLocalShare',
        preserveNamedExports: false,
        stopWithReturn: 'defaultExport ?? current',
      })}
    })();
    export default __mfDefaultExport;
    ${edges.reExportAll(coherentLocalSource)}`;
    initBlock = `exportModule = __mfNormalizeShareModule(__mfLocalShare);
      __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});`;
  } else if (namedExports.length > 0 && rebindsSharedExports) {
    const namedExportVars = copiedNamedExports.map((_name, i) => `__mf_${i}`);
    const declarations = [
      'let __mfDefaultExport;',
      ...namedExportVars.map((name) => `let ${name};`),
    ].join('\n    ');
    const assignments = [
      ...(reactMixedModeGuard ? [reactMixedModeGuard] : []),
      ...copiedNamedExports.map(
        (name, i) => `${namedExportVars[i]} = mod[${escapeGeneratedStringLiteral(name)}];`
      ),
      `__mfDefaultExport = (() => {
        ${generateShareModuleUnwrapCode({
          source: 'mod',
          preserveNamedExports: false,
          stopWithReturn: 'defaultExport ?? current',
        })}
      })();`,
    ].join('\n      ');
    const namedExportLine = copiedNamedExports.length
      ? `export { ${copiedNamedExports.map((name, i) => `__mf_${i} as ${name}`).join(', ')} };`
      : '';
    exportLine = `${declarations}
    const __mfApplySharedExports = (mod) => {
      ${assignments}
    };
    __mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplySharedExports);
    __mfApplySharedExports(exportModule);
    export { __mfDefaultExport as default };
    ${namedExportLine}
    ${liveNamedExportLine}`;
    initBlock = `exportModule = __mfNormalizeShareModule(__mfLocalShare);
      __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});`;
  } else if (namedExports.length > 0) {
    const destructure = copiedNamedExports.length
      ? `const { ${copiedNamedExports.map((name, i) => `${name}: __mf_${i}`).join(', ')} } = exportModule;`
      : '';
    const namedExportLine = copiedNamedExports.length
      ? `export { ${copiedNamedExports.map((name, i) => `__mf_${i} as ${name}`).join(', ')} };`
      : '';
    exportLine = `const __mfDefaultExport = (() => {
      ${generateShareModuleUnwrapCode({
        source: 'exportModule',
        preserveNamedExports: false,
        stopWithReturn: 'defaultExport ?? current',
      })}
    })();
    export default __mfDefaultExport;
    ${destructure}
    ${namedExportLine}
    ${liveNamedExportLine}`;
    initBlock = `exportModule = __mfNormalizeShareModule(__mfLocalShare);
      __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});`;
  } else if (rebindsSharedExports) {
    exportLine = `let __mfDefaultExport;
    const __mfApplySharedDefaultExport = (mod) => {
      ${reactMixedModeGuard}
      __mfDefaultExport = mod.default ?? mod;
    };
    __mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplySharedDefaultExport);
    __mfApplySharedDefaultExport(exportModule);
    export { __mfDefaultExport as default };
    ${edges.reExportAll(sharedImportSource)}`;
    initBlock = `exportModule = __mfNormalizeShareModule(__mfLocalShare);
      __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});`;
  } else {
    exportLine = `export default exportModule.default ?? exportModule\n    ${edges.reExportAll(sharedImportSource)}`;
    initBlock = `exportModule = __mfNormalizeShareModule(__mfLocalShare);
      __mfWriteSharedCache(__mfModuleCache.share, ${cacheDescriptor}, exportModule, ${cacheOwner});`;
  }

  const staticLocalShareSource =
    detectedNamedExports === undefined
      ? coherentLocalSource
      : skipServePrebuildWarmup
        ? devImportSource
        : sharedImportSource;
  const prebuildImportLine =
    usesEagerWorkspaceFallback || usesEntryInjectedRemoteFallback
      ? ''
      : usesDeferredSingletonFallback || usesDeferredTreeShakingFallback
        ? !servesRemoteSingletonFallback &&
          usesDeferredSingletonFallback &&
          !isBundled &&
          (isWorkspaceSingleton || isWorkspacePackage)
          ? edges.importNamespace(lazyLocalFallbackSource)
          : ''
        : edges.importNamespace(staticLocalShareSource);
  const devDynamicImportLine = isWorkspacePackage
    ? ''
    : usesDeferredSingletonFallback ||
        usesDeferredTreeShakingFallback ||
        usesDeferredEntryInjectedSingletonFallback
      ? ''
      : !isBundled && !skipServePrebuildWarmup
        ? `;() => import(${escapeGeneratedStringLiteral(devImportSource)}).catch(() => {});`
        : '';

  // Every `from` clause is emitted by now, so eligibility is final.
  const cacheHelpers = recordCoalescability(
    pkg,
    edges.none,
    isBundled,
    shareItem.shareConfig,
    coalescableLoadShares
  )
    ? getSharedCacheHelpersImportCode(options)
    : sharedCacheHelperCode;

  // These export blocks declare `exportModule` themselves; the plain body must not declare it a second time.
  const exportLineDeclaresModule =
    usesDeferredSingletonFallback ||
    usesDeferredTreeShakingFallback ||
    usesDeferredEntryInjectedSingletonFallback ||
    usesEagerWorkspaceFallback ||
    usesEntryInjectedRemoteFallback;
  const moduleBody = exportLineDeclaresModule
    ? `
    ${usesDeferredEntryInjectedSingletonFallback ? '' : prebuildImportLine}
    ${devDynamicImportLine}
    ${importLine}
    ${cacheHelpers}
    ${normalizeLocalShareModuleCode}
    ${initializedLocalShareModuleCode}
    ${exportLine}
  `
    : `
    ${prebuildImportLine}
    ${devDynamicImportLine}
    ${importLine}
    ${cacheHelpers}
    ${normalizeLocalShareModuleCode}
    let exportModule = ${getSharedCacheReadExpression(cacheDescriptor, treeShakingConsumer)}
    if (exportModule === undefined) {
      ${initBlock}
    }
    ${exportLine}
  `;

  loadShareCacheMap[pkg].writeSync(moduleBody, true);
}
