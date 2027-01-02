import { type Dirent, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'fs';
import { createRequire } from 'module';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'url';
import { normalizePathForImport } from './buildPaths';
import { getContainerScope } from './containerScope';
import { sha256 } from './hash';
import { createModuleFederationError, mfWarn } from './logger';
import type { ShareItem } from './normalizeModuleFederationOptions';
import { getNodeModulesSuffix } from './pathNormalization';
import { REACT_INTERNALS_KEYS } from './reactShares';
import { getSharedRuntimeKey } from './sharedKeyMatcher';
import type { HookContext } from './viteTypes';

export type PackageJson = Record<string, unknown> &
  Partial<
    Record<
      'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies',
      Record<string, string>
    >
  > & { peerDependenciesMeta?: Record<string, unknown> };

const dependencyPresenceCache = new Map<string, boolean>();

function getDependencyCacheKey(cwd: string, dependencyName: string) {
  return `${cwd}:${dependencyName}`;
}

// getInstalledPackageJson's fallback path can scan every entry in
// node_modules/.pnpm (thousands in a real monorepo) with synchronous fs
// calls. It's invoked repeatedly for the same specifier from resolveId
// hooks during dev serving, so cache results for the process lifetime the
// same way hasPackageDependency already does above.
const installedPackageJsonCache = new Map<string, InstalledPackageJson | undefined>();
// Keyed by project and package name, so subpath lookups share one walk and one warning.
const dependentsLookupCache = new Map<string, DependentCopy | undefined>();
// Per project: every name installed under some package the dependents walk can reach.
const reachableDependencyNames = new Map<string, Set<string>>();
// Index the pnpm store once per detection root. A shared dependency graph can
// ask for many package names that are absent from the project root, and scanning
// every store entry once per name is still quadratic in a large workspace. Only
// candidate package.json paths are kept, in scan order, and read on lookup.
const pnpmStorePackageIndexCache = new Map<string, Map<string, string[]>>();
// Packages of shares whose `import` is a project path. They are local source, never a pnpm store
// entry, so a lookup that misses must not index the whole store for them (#1588).
export const localSourcePackages = new Set<string>();

export function setPackageDetectionCwd(cwd: string) {
  getContainerScope().packageDetectionCwd = cwd;
}

export function getPackageDetectionCwd() {
  return getContainerScope().packageDetectionCwd || process.cwd();
}

export function resolveImportPath(specifier: string): string {
  const resolved = import.meta.resolve(specifier);
  if (!resolved.startsWith('file:')) return resolved;

  const filePath = fileURLToPath(resolved);
  if (!existsSync(filePath)) {
    const error = new Error(`Cannot find module '${specifier}'`) as NodeJS.ErrnoException;
    error.code = 'MODULE_NOT_FOUND';
    throw error;
  }
  return filePath;
}

export type InstalledPackageJson = {
  path: string;
  dir: string;
  packageJson: PackageJson;
};

type PackageEntryConditions = {
  cwd?: string;
  packageName?: string;
  conditions?: string[];
  resolveExtensions?: string[];
  resolveSubpathWithRequire?: boolean;
  fromResolvedEntry?: string;
};

const DEFAULT_EXPORT_CONDITIONS = ['browser', 'import', 'module', 'default'];

function resolveExportsEntry(
  exportsField: unknown,
  conditions = DEFAULT_EXPORT_CONDITIONS
): string | undefined {
  return resolveExportsEntryWithConditions(exportsField, new Set(conditions)) ?? undefined;
}

/**
 * Node's PACKAGE_TARGET_RESOLVE: a path, `null` when the package blocks the
 * request, or `undefined` when no branch applies. The difference matters inside
 * a condition object: the first matching condition decides, so
 * `{ "browser": null, "default": "./server.js" }` blocks browser consumers
 * instead of falling through to `default`. Array fallbacks skip a `null` and try
 * the next target.
 */
function resolveExportsEntryWithConditions(
  exportsField: unknown,
  conditions: ReadonlySet<string>
): string | null | undefined {
  if (typeof exportsField === 'string') return exportsField;
  if (exportsField === null) return null;
  if (typeof exportsField !== 'object') return undefined;

  if (Array.isArray(exportsField)) {
    if (exportsField.length === 0) return null;
    let result: null | undefined;
    for (const target of exportsField) {
      const resolved = resolveExportsEntryWithConditions(target, conditions);
      if (typeof resolved === 'string') return resolved;
      if (resolved === null) result = null;
    }
    return result;
  }

  const record = exportsField;
  if ('.' in record) return resolveExportsEntryWithConditions(record['.'], conditions);

  // Conditional exports are matched in package.json key order. Conditions
  // identify the active branches, but their own order does not affect which
  // branch wins. `default` is always eligible as the universal fallback.
  for (const [condition, value] of Object.entries(record)) {
    if (condition !== 'default' && !conditions.has(condition)) continue;
    const target = resolveExportsEntryWithConditions(value, conditions);
    if (target !== undefined) return target;
  }

  return undefined;
}

function substituteExportsWildcard(target: unknown, patternMatch: string): unknown {
  if (typeof target === 'string') return target.split('*').join(patternMatch);
  if (Array.isArray(target)) {
    return target.map((entry) => substituteExportsWildcard(entry, patternMatch));
  }
  if (target && typeof target === 'object') {
    const source = target as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source))
      out[key] = substituteExportsWildcard(source[key], patternMatch);
    return out;
  }
  return target;
}

/** Splits an exports pattern at its wildcard. Node substitutes only the first one, so a second never matches. */
function splitExportsPattern(pattern: string) {
  const wildcardIndex = pattern.indexOf('*');
  if (wildcardIndex === -1) return undefined;
  const trailer = pattern.slice(wildcardIndex + 1);
  if (trailer.includes('*')) return undefined;
  return { base: pattern.slice(0, wildcardIndex), trailer };
}

/** The text `value` substitutes for the wildcard of a pattern split by `splitExportsPattern`. */
function matchExportsPatternPart(
  value: string,
  { base, trailer }: NonNullable<ReturnType<typeof splitExportsPattern>>
): string | undefined {
  if (!value.startsWith(base) || !value.endsWith(trailer)) return undefined;
  if (value.length <= base.length + trailer.length) return undefined;
  return value.slice(base.length, value.length - trailer.length);
}

function matchExportsSubpath(record: Record<string, unknown>, subpath: string): unknown {
  if (subpath in record) return record[subpath];

  let bestKey: string | undefined;
  let bestBaseLength = -1;
  let bestKeyLength = -1;
  for (const key of Object.keys(record)) {
    const pattern = splitExportsPattern(key);
    if (!pattern || matchExportsPatternPart(subpath, pattern) === undefined) continue;
    if (
      pattern.base.length > bestBaseLength ||
      (pattern.base.length === bestBaseLength && key.length > bestKeyLength)
    ) {
      bestKey = key;
      bestBaseLength = pattern.base.length;
      bestKeyLength = key.length;
    }
  }
  if (bestKey === undefined) return undefined;

  const patternTrailer = bestKey.slice(bestKey.indexOf('*') + 1);
  const patternMatch = subpath.slice(bestBaseLength, subpath.length - patternTrailer.length);
  return substituteExportsWildcard(record[bestKey], patternMatch);
}

function getPackageExportsTarget(pkg: string, packageName: string, exportsField: unknown): unknown {
  if (typeof exportsField === 'string') return pkg === packageName ? exportsField : undefined;
  if (!exportsField || typeof exportsField !== 'object') return undefined;

  const record = exportsField as Record<string, unknown>;
  const subpath = pkg === packageName ? '.' : `.${pkg.slice(packageName.length)}`;
  if (subpath !== '.') return matchExportsSubpath(record, subpath);

  return (
    record['.'] ?? (!Object.keys(record).some((key) => key.startsWith('.')) ? record : undefined)
  );
}

/** Whether `pkg` can be located from `opts.cwd` (or the detection cwd). Aliased or non-hoisted packages may still resolve through Vite. */
export function isPackageInstalled(pkg: string, opts: PackageEntryConditions = {}): boolean {
  return getInstalledPackageJson(getPackageName(pkg), opts) !== undefined;
}

/**
 * Whether the installed package's `exports` field permits `pkg`. Lenient when the package cannot
 * be found or has no `exports`: callers that need a hard "is installed" gate use `isPackageInstalled`.
 */
export function isPackageExportAvailable(pkg: string, opts: PackageEntryConditions = {}): boolean {
  const packageName = getPackageName(pkg);
  const installed = getInstalledPackageJson(packageName, opts);
  if (installed?.packageJson.exports == null) return true;
  return (
    resolveExportsEntry(
      getPackageExportsTarget(pkg, packageName, installed.packageJson.exports),
      opts.conditions
    ) !== undefined
  );
}

function stripRelativePrefix(target: string): string {
  return normalizePathForImport(target).replace(/^\.\//, '');
}

type ExportCandidate = {
  subpath: string;
  isPattern: boolean;
  baseLength: number;
  keyLength: number;
};

/**
 * Specifiers the installed package publishes for the file at `relFilePath` — a path below the
 * package root, such as `dist/button.js` — ordered most specific first.
 *
 * `exports` maps specifiers to files, so a specifier rebuilt from a resolved path is only valid
 * when the package happens to publish its files at the paths they occupy on disk. A package that
 * remaps directories (`"./*": "./dist/*.js"`) publishes `pkg/button` and never
 * `pkg/dist/button.js`, so the rebuilt specifier names a file the package does not export.
 * Reversing the map recovers the specifiers that do resolve back to that file.
 *
 * Candidates are ordered by the same precedence `matchExportsSubpath` applies when resolving
 * forwards — exact keys, then the longest pattern prefix, then the longest key — so a caller
 * that takes the first match picks the same specifier for a file in every build, and in every
 * container that shares the package.
 *
 * Empty when the package exports nothing that resolves to the file, which is the case for its
 * internals and for subpaths an explicit `null` blocks. Lenient when the package cannot be found
 * or has no `exports`, matching `isPackageExportAvailable`: every file is then reachable at its
 * own path, so the path is the specifier.
 */
export function getPackageExportSpecifiersForFile(
  packageName: string,
  relFilePath: string,
  opts: PackageEntryConditions = {}
): string[] {
  const file = `./${stripRelativePrefix(relFilePath)}`;
  const toSpecifier = (subpath: string) =>
    subpath === '.' ? packageName : `${packageName}${subpath.slice(1)}`;

  const installed = getInstalledPackageJson(packageName, opts);
  const exportsField = installed?.packageJson.exports;
  if (exportsField == null) return [toSpecifier(file)];
  if (typeof exportsField === 'string') {
    return stripRelativePrefix(exportsField) === stripRelativePrefix(file) ? [packageName] : [];
  }
  if (typeof exportsField !== 'object') return [];

  const record = exportsField as Record<string, unknown>;
  // Exports without any subpath keys describe the package root through its conditions alone.
  const subpathKeys = Object.keys(record).filter((key) => key.startsWith('.'));
  if (subpathKeys.length === 0) {
    const target = resolveExportsEntry(record, opts.conditions);
    return typeof target === 'string' && stripRelativePrefix(target) === stripRelativePrefix(file)
      ? [packageName]
      : [];
  }

  const candidates: ExportCandidate[] = [];
  for (const key of subpathKeys) {
    if (!key.includes('*')) {
      candidates.push({
        subpath: key,
        isPattern: false,
        baseLength: key.length,
        keyLength: key.length,
      });
      continue;
    }
    const keyPattern = splitExportsPattern(key);
    if (!keyPattern) continue;
    // `null` blocks the subpath, so the pattern publishes nothing to reverse.
    const target = resolveExportsEntry(record[key], opts.conditions);
    const targetPattern = typeof target === 'string' ? splitExportsPattern(target) : undefined;
    if (!targetPattern) continue;
    const patternMatch = matchExportsPatternPart(file, targetPattern);
    if (patternMatch === undefined) continue;
    candidates.push({
      subpath: keyPattern.base + patternMatch + keyPattern.trailer,
      isPattern: true,
      baseLength: keyPattern.base.length,
      keyLength: key.length,
    });
  }

  // A narrower pattern can redirect or `null` out what a broader one appears to publish, so keep
  // only the candidates that resolve forwards to this same file.
  const verified = candidates.filter((candidate) => {
    const target = resolveExportsEntry(
      getPackageExportsTarget(toSpecifier(candidate.subpath), packageName, record),
      opts.conditions
    );
    return typeof target === 'string' && stripRelativePrefix(target) === stripRelativePrefix(file);
  });

  verified.sort(
    (a, b) =>
      Number(a.isPattern) - Number(b.isPattern) ||
      b.baseLength - a.baseLength ||
      b.keyLength - a.keyLength ||
      (a.subpath < b.subpath ? -1 : a.subpath > b.subpath ? 1 : 0)
  );

  return [...new Set(verified.map((candidate) => toSpecifier(candidate.subpath)))];
}

/**
 * Escaping rules:
 * Convert using the format __${mapping}__, where _ and $ are not allowed in npm package names but can be used in variable names.
 *  @ => 1
 *  / => 2
 *  - => 3
 *  . => 4
 */

// Shared-module specifiers aren't always bare package names — they can
// include a deep import subpath (e.g. "@scope/pkg/components/some/nested/
// export", the shared-config key for a specific component export). Once
// substituted, such a specifier can produce an id longer than `NAME_MAX`
// (255 bytes on macOS/Linux), which fails when that id is used as a single
// filesystem path segment (e.g. resolved as a bare specifier under
// node_modules/<id>/package.json during dep optimization, or as a built
// chunk/asset file name). Once the substituted id is longer than this
// threshold, fall back to a short, filesystem-safe id made of a readable
// prefix (for debuggability) plus a content hash (for uniqueness), with no
// separator between them so the budget goes entirely to the readable prefix
// rather than to delimiters. The mapping is kept so the original name can be
// recovered wherever the id needs to be decoded again.
//
// 90 (rather than hugging 255) leaves a safety margin for
// VirtualModule#getImportId(), the tightest consumer: its id is
// `virtual:mf:` + mfNamePart + tag + namePart + tag + suffix, where both
// mfNamePart and namePart are independently run through this same function
// and so are each capped at this threshold. Worst case (both maxed out, the
// longest tag `__treeShakingProvider__` = 23 chars, a `.mjs` suffix):
// 11 + 90 + 90 + 2 * 23 + 4 = 241, which stays under 255 with margin. 100 would
// already overflow that case (263).
const MF_HASHED_NAME_THRESHOLD = 90;
const MF_HASHED_NAME_HASH_LENGTH = 16;
const MF_HASHED_NAME_PREFIX_LENGTH = MF_HASHED_NAME_THRESHOLD - MF_HASHED_NAME_HASH_LENGTH;
// Process-local: a hashed id can only be decoded by the process that encoded
// it. That is sufficient because the hash is deterministic and every hashed id
// is (re)created via packageNameEncode before any decode of it can happen.
const mfHashedNameMap = new Map<string, string>();

/**
 * Encodes a package name (or shared-module specifier, which may include a
 * deep import subpath) into a valid file name, falling back to a
 * readable-prefix + content-hash id when the plain encoding would be too
 * long for a filesystem path segment.
 * @param {string} name - The package name or specifier, e.g., "@scope/xx-xx.xx" or "@scope/pkg/deep/sub-path".
 * @returns {string} - The encoded file name.
 */
export function packageNameEncode(name: string) {
  if (typeof name !== 'string') {
    throw createModuleFederationError('A string package name is required');
  }
  const encoded = substitutePackageName(name);
  if (encoded.length <= MF_HASHED_NAME_THRESHOLD) return encoded;

  const prefix = encoded.slice(0, MF_HASHED_NAME_PREFIX_LENGTH);
  const hash = sha256(name).slice(0, MF_HASHED_NAME_HASH_LENGTH);
  const hashedName = `${prefix}${hash}`;
  mfHashedNameMap.set(hashedName, name);
  return hashedName;
}

export function isPackageNameDecodable(name: string) {
  return substitutePackageName(name).length <= MF_HASHED_NAME_THRESHOLD;
}

function substitutePackageName(name: string) {
  return name
    .replace(/@/g, '_mf_0_')
    .replace(/\//g, '_mf_1_')
    .replace(/-/g, '_mf_2_')
    .replace(/\./g, '_mf_3_');
}

/**
 * Whether a `packageNameEncode` result encodes `name` followed by `separator`.
 * A hashed result, even one minted by another process, is matched by its readable
 * prefix, which must reach past `name` so a longer sibling name cannot match.
 */
export function encodedNameStartsWith(encoded: string, name: string, separator: string) {
  const encodedName = substitutePackageName(name);
  const prefix = encodedName + substitutePackageName(separator);
  if (encoded.startsWith(prefix)) return true;
  return (
    encoded.length === MF_HASHED_NAME_THRESHOLD &&
    encodedName.length < MF_HASHED_NAME_PREFIX_LENGTH &&
    encoded.startsWith(prefix.slice(0, MF_HASHED_NAME_PREFIX_LENGTH))
  );
}

/**
 * Decodes an encoded file name back to the original package name or
 * shared-module specifier, whether it was plainly substituted or hashed
 * down by `packageNameEncode`.
 * @param {string} encoded - The encoded file name, e.g., "_mf_0_scope_mf_1_xx_mf_2_xx_mf_3_xx".
 * @returns {string} - The decoded package name or specifier.
 */
export function packageNameDecode(encoded: string) {
  if (typeof encoded !== 'string') {
    throw createModuleFederationError('A string encoded file name is required');
  }
  const original = mfHashedNameMap.get(encoded);
  if (original !== undefined) return original;
  return encoded
    .replace(/_mf_0_/g, '@')
    .replace(/_mf_1_/g, '/')
    .replace(/_mf_2_/g, '-')
    .replace(/_mf_3_/g, '.');
}

/**
 * Removes any subpath from an npm package specifier and returns the package name only.
 * @param {string} packageString - The package specifier, e.g., "@scope/pkg/runtime" or "react/jsx-runtime".
 * @returns {string} - The base npm package name.
 */
export function getPackageName(packageString: string): string {
  const regex = /^(?:@[^/]+\/)?[^/]+/;
  const match = packageString.match(regex);
  return match ? match[0] : packageString;
}

export function getPackageNameFromNodeModulePath(source: string): string | undefined {
  const suffix = getNodeModulesSuffix(source);
  if (!suffix) return;

  const parts = suffix.split('/');
  if (!parts[0]) return;
  if (parts[0].startsWith('@')) return parts[1] ? `${parts[0]}/${parts[1]}` : undefined;
  return parts[0];
}

export type CacheDescriptorShare = Partial<Pick<ShareItem, 'version' | 'scope'>> & {
  shareConfig: Partial<ShareItem['shareConfig']>;
};

type SharedCacheDescriptor = {
  canonical: string;
  aliases?: string[];
};

// Emitted into generated runtime code with toString(), so it must stay self-contained:
// no imports, no outer variables, and only syntax every supported runtime accepts.
/* istanbul ignore next -- @preserve */
function createSharedCacheDescriptor(
  pkg: string,
  singleton: boolean | undefined,
  version: string | undefined,
  scope: string | string[] | undefined
): SharedCacheDescriptor {
  const normalizedScope = Array.isArray(scope) ? scope[0] : scope;
  const scopeName = normalizedScope || 'default';
  const id = singleton || !version ? pkg : pkg + '@' + version;
  const descriptor: SharedCacheDescriptor = { canonical: scopeName + ':' + id };
  if (scopeName === 'default') descriptor.aliases = [id];
  return descriptor;
}

export function getSharedCacheDescriptor(
  pkg: string,
  shareItem: CacheDescriptorShare
): SharedCacheDescriptor {
  const runtimeKey =
    shareItem.shareConfig.request !== undefined || shareItem.shareConfig.shareKey !== undefined
      ? getSharedRuntimeKey(pkg, shareItem)
      : pkg;
  return createSharedCacheDescriptor(
    runtimeKey,
    shareItem.shareConfig.singleton,
    shareItem.version,
    shareItem.scope
  );
}

export const sharedCacheHelperCode = `const __mfGetSharedCacheDescriptor = ${createSharedCacheDescriptor.toString()};
          const __mfReadSharedCache = (cache, descriptor) => {
            const value = cache[descriptor.canonical];
            if (value !== undefined) return value;
            const aliases = descriptor.aliases || [];
            for (const alias of aliases) {
              if (!Object.prototype.hasOwnProperty.call(cache, alias)) continue;
              const aliasValue = cache[alias];
              if (aliasValue !== undefined) {
                cache[descriptor.canonical] = aliasValue;
                return aliasValue;
              }
            }
            return undefined;
          };
          const __mfSharedCacheListenersKey = Symbol.for("module-federation.shared-cache-listeners");
          const __mfGetSharedCacheListeners = (cache) => {
            let listeners = cache[__mfSharedCacheListenersKey];
            if (listeners === undefined) {
              listeners = Object.create(null);
              Object.defineProperty(cache, __mfSharedCacheListenersKey, {
                value: listeners,
                enumerable: false,
                configurable: false,
                writable: false
              });
            }
            return listeners;
          };
          const __mfSubscribeSharedCache = (cache, descriptor, listener) => {
            const listeners = __mfGetSharedCacheListeners(cache);
            (listeners[descriptor.canonical] ||= new Set()).add(listener);
          };
          const __mfSharedCacheOwnersKey = Symbol.for("module-federation.shared-cache-owners");
          const __mfGetSharedCacheOwners = (cache) => {
            let owners = cache[__mfSharedCacheOwnersKey];
            if (owners === undefined) {
              owners = Object.create(null);
              Object.defineProperty(cache, __mfSharedCacheOwnersKey, {
                value: owners,
                enumerable: false,
                configurable: false,
                writable: false
              });
            }
            return owners;
          };
          const __mfReadSharedCacheOwner = (cache, descriptor) =>
            cache[__mfSharedCacheOwnersKey]?.[descriptor.canonical];
          const __mfGetSharedModuleIdentity = (value) => {
            const candidates = [value, value?.default];
            for (const candidate of candidates) {
              if (!candidate || typeof candidate !== "object") continue;
              for (const key of ${JSON.stringify(REACT_INTERNALS_KEYS)}) {
                const internals = candidate[key];
                if (internals && typeof internals === "object") {
                  return { internals };
                }
              }
              if (typeof candidate.useState === "function") return { hook: candidate.useState };
            }
            return undefined;
          };
          const __mfIsSameSharedModule = (current, next) => {
            if (current === next) return true;
            const currentIdentity = __mfGetSharedModuleIdentity(current);
            const nextIdentity = __mfGetSharedModuleIdentity(next);
            if (!currentIdentity || !nextIdentity) return false;
            const currentInternals = currentIdentity.internals;
            const nextInternals = nextIdentity.internals;
            // Internals identity is authoritative when either side exposes it.
            // Never treat absent fields as equal (undefined === undefined).
            if (currentInternals !== undefined || nextInternals !== undefined) {
              return (
                currentInternals !== undefined &&
                currentInternals === nextInternals
              );
            }
            // Hook identity is only a fallback when neither side exposes internals.
            return (
              typeof currentIdentity.hook === "function" &&
              currentIdentity.hook === nextIdentity.hook
            );
          };
          const __mfWriteSharedCache = (cache, descriptor, value, owner) => {
            // Rewriting the same instance is a no-op on purpose: the first
            // provider keeps ownership and subscribers are not re-notified, so
            // an already-bound renderer never sees its React rebound.
            const current = __mfReadSharedCache(cache, descriptor);
            if (current !== undefined && __mfIsSameSharedModule(current, value)) return value;
            cache[descriptor.canonical] = value;
            const aliases = descriptor.aliases || [];
            for (const alias of aliases) {
              Object.defineProperty(cache, alias, {
                value,
                enumerable: true,
                configurable: true,
                writable: true
              });
            }
            const owners = cache[__mfSharedCacheOwnersKey];
            if (owner === undefined) {
              if (owners) delete owners[descriptor.canonical];
            } else {
              __mfGetSharedCacheOwners(cache)[descriptor.canonical] = owner;
            }
            const listeners = cache[__mfSharedCacheListenersKey]?.[descriptor.canonical];
            if (listeners) {
              for (const listener of listeners) listener(value);
            }
            return value;
          };
          const __mfTreeShakingSharedCacheKey = Symbol.for("module-federation.tree-shaking-shared-cache");
          const __mfGetTreeShakingSharedCache = (cache) => {
            let metadata = cache[__mfTreeShakingSharedCacheKey];
            if (metadata === undefined) {
              metadata = Object.create(null);
              Object.defineProperty(cache, __mfTreeShakingSharedCacheKey, {
                value: metadata,
                enumerable: false,
                configurable: false,
                writable: false
              });
            }
            return metadata;
          };
          const __mfReadTreeShakingSharedCache = (cache, descriptor, requiredExports) => {
            const fullModule = __mfReadSharedCache(cache, descriptor);
            if (fullModule !== undefined) return fullModule;
            if (!Array.isArray(requiredExports)) return undefined;
            const metadata = cache[__mfTreeShakingSharedCacheKey];
            const entries = metadata?.[descriptor.canonical] || [];
            let compatibleEntry;
            for (const entry of entries) {
              if (!requiredExports.every((name) => entry.providedExports.includes(name))) continue;
              if (!compatibleEntry || entry.providedExports.length < compatibleEntry.providedExports.length) {
                compatibleEntry = entry;
              }
            }
            return compatibleEntry?.value;
          };
          const __mfWriteTreeShakingSharedCache = (cache, descriptor, providedExports, value) => {
            if (!Array.isArray(providedExports)) return value;
            const normalizedExports = [...new Set(providedExports)].sort();
            const metadata = __mfGetTreeShakingSharedCache(cache);
            const entries = (metadata[descriptor.canonical] ||= []);
            const existing = entries.find((entry) =>
              entry.providedExports.length === normalizedExports.length &&
              entry.providedExports.every((name, index) => name === normalizedExports[index])
            );
            if (existing) existing.value = value;
            else entries.push({ providedExports: normalizedExports, value });
            return value;
          };
          const __mfTreeShakingSelectionCacheKey = Symbol.for("module-federation.tree-shaking-shared-selection-cache");
          const __mfGetTreeShakingSelectionCache = (cache) => {
            let selections = cache[__mfTreeShakingSelectionCacheKey];
            if (selections === undefined) {
              selections = Object.create(null);
              Object.defineProperty(cache, __mfTreeShakingSelectionCacheKey, {
                value: selections,
                enumerable: false,
                configurable: false,
                writable: false
              });
            }
            return selections;
          };
          const __mfReadTreeShakingSharedSelection = (cache, descriptor, consumer) => {
            const fullModule = __mfReadSharedCache(cache, descriptor);
            if (fullModule !== undefined) return fullModule;
            return cache[__mfTreeShakingSelectionCacheKey]?.[descriptor.canonical]?.[consumer];
          };
          const __mfWriteTreeShakingSharedSelection = (cache, descriptor, consumer, value) => {
            const selections = __mfGetTreeShakingSelectionCache(cache);
            const byConsumer = (selections[descriptor.canonical] ||= Object.create(null));
            byConsumer[consumer] = value;
            return value;
          };`;

export function getInstalledPackageJson(
  pkg: string,
  opts?: PackageEntryConditions
): InstalledPackageJson | undefined {
  const cwd = opts?.cwd || getPackageDetectionCwd();
  const packageName = opts?.packageName || getPackageName(pkg);
  const cacheKey = `${cwd}\0${pkg}\0${packageName}\0${opts?.fromResolvedEntry ?? ''}\0${localSourcePackages.has(packageName)}`;
  if (installedPackageJsonCache.has(cacheKey)) {
    return installedPackageJsonCache.get(cacheKey);
  }
  const result = resolveInstalledPackageJson(pkg, cwd, packageName, opts);
  installedPackageJsonCache.set(cacheKey, result);
  return result;
}

function tryReadPackageJson(
  packageJsonPath: string,
  expectedName?: string
): InstalledPackageJson | undefined {
  try {
    // A missing file throws like a malformed one; no separate existence check.
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as PackageJson;
    if (expectedName !== undefined && packageJson.name !== expectedName) return undefined;
    return { path: packageJsonPath, dir: path.dirname(packageJsonPath), packageJson };
  } catch {
    return undefined;
  }
}

function resolveInstalledPackageJson(
  pkg: string,
  cwd: string,
  packageName: string,
  opts?: PackageEntryConditions
): InstalledPackageJson | undefined {
  let resolvedPath: string | undefined;
  try {
    const rootPackageJson = path.join(cwd, 'package.json');
    if (opts?.fromResolvedEntry) {
      resolvedPath = opts.fromResolvedEntry;
    } else {
      try {
        resolvedPath = resolveModulePath(pkg, rootPackageJson);
      } catch {
        resolvedPath = resolveModulePath(packageName, rootPackageJson);
      }
    }
  } catch {
    resolvedPath = undefined;
  }
  // A Node core module resolves to its bare specifier (`readline`, `node:readline`), not to a file:
  // there is no directory to walk up from, so look for an installed package of that name instead.
  if (resolvedPath !== undefined && !path.isAbsolute(resolvedPath)) {
    resolvedPath = undefined;
  }

  if (resolvedPath !== undefined) {
    const owner = findOwningPackageJson(path.dirname(resolvedPath), packageName);
    if (owner) return owner;
  }

  for (const dir of ancestorDirs(cwd)) {
    const directCandidate = tryReadPackageJson(
      path.join(dir, 'node_modules', packageName, 'package.json'),
      packageName
    );
    if (directCandidate) return directCandidate;
  }

  return (
    findPackageInDependents(packageName, cwd)?.copy ??
    (localSourcePackages.has(packageName) ? undefined : findPackageInPnpmStore(packageName, cwd))
  );
}

function readDirEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// pnpm links dependencies (and `link:` workspace packages) as symlinks, which
// `Dirent.isDirectory()` does not follow.
function isDirOrLink(entry: Dirent) {
  return entry.isDirectory() || entry.isSymbolicLink();
}

function getPnpmStorePackageIndex(startDir: string): Map<string, string[]> {
  // Keyed by the stores found, not by `startDir`: lookups start from many
  // dependents' directories, which all reach the same store (#1565).
  const pnpmStoreDirs = [...ancestorDirs(startDir)]
    .map((dir) => path.join(dir, 'node_modules', '.pnpm'))
    .filter((dir) => existsSync(dir));
  const cacheKey = pnpmStoreDirs.join('\0');
  const cached = pnpmStorePackageIndexCache.get(cacheKey);
  if (cached) return cached;

  const index = new Map<string, string[]>();
  const add = (name: string, packageJsonPath: string) => {
    const paths = index.get(name);
    if (paths) paths.push(packageJsonPath);
    else index.set(name, [packageJsonPath]);
  };
  for (const pnpmStoreDir of pnpmStoreDirs) {
    for (const entry of readDirEntries(pnpmStoreDir)) {
      if (!entry.isDirectory()) continue;
      const storeNodeModules = path.join(pnpmStoreDir, entry.name, 'node_modules');
      for (const packageEntry of readDirEntries(storeNodeModules)) {
        if (!isDirOrLink(packageEntry)) continue;
        const entryDir = path.join(storeNodeModules, packageEntry.name);
        if (!packageEntry.name.startsWith('@')) {
          add(packageEntry.name, path.join(entryDir, 'package.json'));
          continue;
        }
        for (const scopedEntry of readDirEntries(entryDir)) {
          if (!isDirOrLink(scopedEntry)) continue;
          add(
            `${packageEntry.name}/${scopedEntry.name}`,
            path.join(entryDir, scopedEntry.name, 'package.json')
          );
        }
      }
    }
  }
  pnpmStorePackageIndexCache.set(cacheKey, index);
  return index;
}

function findPackageInPnpmStore(
  packageName: string,
  startDir: string
): InstalledPackageJson | undefined {
  for (const packageJsonPath of getPnpmStorePackageIndex(startDir).get(packageName) ?? []) {
    const candidate = tryReadPackageJson(packageJsonPath, packageName);
    if (candidate) return candidate;
  }
  return undefined;
}

// `chain` is the dependency path from the project to the dependent, e.g. `['a', 'b']`.
type DependentCopy = {
  copy: InstalledPackageJson;
  via: string;
  dependentDir: string;
  chain: string[];
};

/**
 * A package installed only under a dependent is invisible to the walks above.
 * Resolving it from each dependent in turn follows the same links that dependent
 * does, so the copy found is the version it is installed against rather than
 * whichever one the pnpm store happens to list first.
 */
export function findPackageInDependents(
  packageName: string,
  cwd: string
): DependentCopy | undefined {
  const cacheKey = `${cwd}\0${packageName}`;
  if (!dependentsLookupCache.has(cacheKey)) {
    // A walk for a name no reachable package installs visits the whole graph,
    // so check one shared index first instead of repeating that walk per name.
    if (!reachableDependencyNames.has(cwd)) {
      const names = new Set<string>();
      walkDependents('', cwd, names);
      reachableDependencyNames.set(cwd, names);
    }
    dependentsLookupCache.set(
      cacheKey,
      reachableDependencyNames.get(cwd)!.has(packageName)
        ? walkDependents(packageName, cwd)
        : undefined
    );
  }
  return dependentsLookupCache.get(cacheKey);
}

function walkDependents(
  packageName: string,
  cwd: string,
  reachedNames?: Set<string>
): DependentCopy | undefined {
  const root = tryReadPackageJson(path.join(cwd, 'package.json'));
  if (!root) return undefined;

  // Keyed by the real package directory, not the name: two branches can carry
  // two versions of the same package, and only one of them may declare the target.
  const visited = new Set<string>();
  // A Vite app commonly keeps its libraries in devDependencies, but tooling there
  // often carries its own copy of a runtime library, so runtime dependencies go first.
  // Deeper packages have only their runtime dependencies.
  const rootDependencyGroups = [
    getDependencyNames(root.packageJson),
    getDependencyNames(root.packageJson, ['devDependencies']),
  ];
  for (const rootDependencies of rootDependencyGroups) {
    let level = rootDependencies.map((name) => ({ name, fromDir: cwd, chain: [name] }));
    while (level.length) {
      const candidates: DependentCopy[] = [];
      const nextLevel: typeof level = [];
      for (const { name, fromDir, chain } of level) {
        if (name === packageName) continue;
        const dependent = findPackageFrom(name, fromDir);
        if (!dependent || visited.has(dependent.dir)) continue;
        visited.add(dependent.dir);
        reachedNames?.add(name);
        const dependencies = getDependencyNames(dependent.packageJson);
        // Only a declared edge is followed. Node resolution from a package that
        // merely sits near the target walks up into a hoisted copy, which is the
        // arbitrary pick this walk exists to avoid.
        if (dependencies.includes(packageName)) {
          const copy = findPackageFrom(packageName, dependent.dir);
          if (copy) candidates.push({ copy, via: name, dependentDir: dependent.dir, chain });
        }
        for (const dependency of dependencies) {
          nextLevel.push({
            name: dependency,
            fromDir: dependent.dir,
            chain: [...chain, dependency],
          });
        }
      }
      if (candidates.length) {
        warnOnAmbiguousDependents(packageName, candidates);
        return candidates[0];
      }
      level = nextLevel;
    }
  }

  return undefined;
}

function warnOnAmbiguousDependents(
  packageName: string,
  candidates: Pick<DependentCopy, 'copy' | 'via'>[]
) {
  const viaByVersion = new Map<unknown, string>();
  for (const { copy, via } of candidates) {
    if (!viaByVersion.has(copy.packageJson.version)) {
      viaByVersion.set(copy.packageJson.version, via);
    }
  }
  if (viaByVersion.size < 2) return;
  const versions = [...viaByVersion].map(([version, via]) => `${version} (via ${via})`);
  mfWarn(
    `Shared package "${packageName}" is not a dependency of the project, and its closest ` +
      `dependents install different versions: ${versions.join(', ')}. The fallback uses ` +
      `${versions[0]}. Add "${packageName}" to the project's dependencies or set its shared ` +
      '"import" to choose the version.'
  );
}

// One syscall instead of an lstat per path segment. Windows keeps the JS
// implementation, which Vite also prefers there for subst and network drives.
const realpath = process.platform === 'win32' ? realpathSync : realpathSync.native;

/** The package Node's `node_modules` lookup finds from `fromDir`, read at its real path. */
export function findPackageFrom(
  packageName: string,
  fromDir: string
): InstalledPackageJson | undefined {
  const entry = findNodeModulesEntry(packageName, fromDir);
  if (!entry) return undefined;
  try {
    return tryReadPackageJson(path.join(realpath(entry), 'package.json'), packageName);
  } catch {
    return undefined;
  }
}

/**
 * Walks up from `startDir` to the package.json named `packageName`, preferring the
 * one at `node_modules/<packageName>` so a nested `package.json` (for example a
 * subpath's `type: module` marker) does not shadow the package root.
 */
function findOwningPackageJson(
  startDir: string,
  packageName: string
): InstalledPackageJson | undefined {
  let matchingPackage: InstalledPackageJson | undefined;
  for (const dir of ancestorDirs(startDir)) {
    const candidate = tryReadPackageJson(path.join(dir, 'package.json'), packageName);
    if (!candidate) continue;
    if (dir.endsWith(path.join('node_modules', packageName))) return candidate;
    matchingPackage ??= candidate;
  }
  return matchingPackage;
}

function* ancestorDirs(startDir: string) {
  let dir = startDir;
  while (true) {
    yield dir;
    const parentDir = path.dirname(dir);
    if (parentDir === dir) return;
    dir = parentDir;
  }
}

/** The first `node_modules/<packageName>` that Node's lookup reaches from `fromDir`. */
function findNodeModulesEntry(packageName: string, fromDir: string): string | undefined {
  for (const dir of ancestorDirs(fromDir)) {
    const entry = path.join(dir, 'node_modules', packageName);
    if (existsSync(entry)) return entry;
  }
}

/**
 * `require.resolve(specifier)` from the file `from`, limited to the `node_modules` lookup
 * bundlers perform. Node also searches NODE_PATH, which pnpm's bin shims point at the
 * store's hoisted `node_modules`, so it can find packages the bundler cannot.
 */
export function resolveModulePath(specifier: string, from: string): string {
  const resolved = createRequire(pathToFileURL(from)).resolve(specifier);
  if (
    !path.isAbsolute(resolved) ||
    specifier.startsWith('.') ||
    path.isAbsolute(specifier) ||
    process.versions.pnp
  ) {
    return resolved;
  }
  if (findNodeModulesEntry(getPackageName(specifier), path.dirname(from))) return resolved;
  // A package importing itself through its `exports` has no node_modules entry (#1565).
  if (
    resolved.startsWith(path.dirname(from) + path.sep) &&
    tryReadPackageJson(from, getPackageName(specifier))
  ) {
    return resolved;
  }
  const error = new Error(
    `Cannot find module '${specifier}' from '${from}'`
  ) as NodeJS.ErrnoException;
  error.code = 'MODULE_NOT_FOUND';
  throw error;
}

/**
 * The file a bundler loads for `import specifier` in the project at `root`. `require.resolve`
 * alone misses packages that only offer an `import` condition or a `module` field.
 */
export function resolveBundlerEntry(
  specifier: string,
  root: string,
  conditions?: string[]
): string | undefined {
  try {
    return resolveModulePath(specifier, path.join(root, 'package.json'));
  } catch {
    const packageName = getPackageName(specifier);
    const installed = findPackageFrom(packageName, root);
    if (!installed) return undefined;

    const { exports, module } = installed.packageJson;
    const target =
      exports == null && specifier === packageName
        ? module
        : resolveExportsEntry(getPackageExportsTarget(specifier, packageName, exports), conditions);
    if (typeof target !== 'string') return undefined;

    const entry = resolveExportsTargetFile(path.join(installed.dir, target));
    return entry && isFile(entry) ? entry : undefined;
  }
}

export function getDependencyNames(
  packageJson: Record<string, unknown> | undefined,
  fields = ['dependencies', 'peerDependencies', 'optionalDependencies']
): string[] {
  if (!packageJson) return [];
  const names = new Set<string>();
  for (const field of fields) {
    const deps = packageJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const dep of Object.keys(deps)) names.add(dep);
  }
  return [...names];
}

export function getInstalledPackageEntry(
  pkg: string,
  opts?: PackageEntryConditions
): string | undefined {
  const installed = getInstalledPackageJson(pkg, opts);
  if (!installed) return undefined;
  const cwd = opts?.cwd || getPackageDetectionCwd();
  const packageName = opts?.packageName || getPackageName(pkg);
  const packageJson = installed.packageJson;
  if (
    pkg !== packageName &&
    (opts?.resolveSubpathWithRequire !== false || packageJson.exports === undefined)
  ) {
    try {
      return resolveModulePath(pkg, path.join(cwd, 'package.json'));
    } catch {
      // Fall back to root package entry resolution below.
    }
  }
  const exportsEntry = resolveExportsEntry(
    getPackageExportsTarget(pkg, packageName, packageJson.exports),
    opts?.conditions
  );
  if (exportsEntry) {
    const exportsPath = path.join(installed.dir, exportsEntry);
    return resolveExportsTargetFile(exportsPath, opts?.resolveExtensions) ?? exportsPath;
  }
  const explicitEntry =
    (typeof packageJson.module === 'string' ? packageJson.module : undefined) ||
    (typeof packageJson.main === 'string' ? packageJson.main : undefined) ||
    (packageJson.exports === undefined ? 'index.js' : undefined);
  return explicitEntry && path.join(installed.dir, explicitEntry);
}

/**
 * Vite's default `resolve.extensions` (from Vite's unexported `DEFAULT_EXTENSIONS`)
 *
 * Used to resolve extensions when no configuration context can provide them.
 */
const DEFAULT_RESOLVE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'];
const MODULE_EXTENSIONS = new Set([...DEFAULT_RESOLVE_EXTENSIONS, '.cjs', '.cts']);

export function isFile(candidate: string): boolean {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/**
 * Maps an export path that lacks an extension in the way Vite does, by appending extensions
 * to the path in the order specified until something matches.
 *
 * If the path already has an extension, it is passed through unmodified.
 *
 * Returns undefined if no match can be found.
 */
function resolveExportsTargetFile(
  target: string,
  extensions: readonly string[] = DEFAULT_RESOLVE_EXTENSIONS
): string | undefined {
  const ext = path.extname(target);
  if (ext && (MODULE_EXTENSIONS.has(ext) || extensions.includes(ext))) return target;
  if (isFile(target)) return target;
  for (const ext of extensions) {
    if (isFile(target + ext)) return target + ext;
  }
  for (const ext of extensions) {
    const candidate = path.join(target, 'index' + ext);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/** Detect Vite 8+ (Rolldown) from the Vite version on the plugin hook context. */
export function getIsRolldown(ctx: HookContext | undefined): boolean {
  const viteVersion = ctx?.meta?.viteVersion;
  const viteMajor = Number(String(viteVersion ?? '').split('.')[0]);
  return Number.isFinite(viteMajor) && viteMajor >= 8;
}

/**
 * Rolldown 1.2.10 added `codeSplitting.groups[].debugName` and warns when a group's
 * `name` is a function without one. Older versions reject it as an unknown option.
 */
export function supportsCodeSplittingGroupDebugName(ctx: HookContext | undefined): boolean {
  const rolldownVersion = ctx?.meta?.rolldownVersion;
  if (typeof rolldownVersion !== 'string') return false;
  const [major = 0, minor = 0, patch = 0] = rolldownVersion
    .split(/[.+-]/, 3)
    .map((part) => parseInt(part, 10) || 0);
  if (major !== 1) return major > 1;
  if (minor !== 2) return minor > 2;
  return patch >= 10;
}

/** Walk up from Vite `config.root` (Nuxt may point at `.nuxt` cache dirs). */
export function isNuxtProjectRoot(root: string): boolean {
  let dir = root;
  for (let i = 0; i < 8; i++) {
    if (hasPackageDependency('nuxt', dir) || hasPackageDependency('nuxt-nightly', dir)) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

export function hasPackageDependency(
  dependencyName: string,
  cwd = getPackageDetectionCwd()
): boolean {
  const cacheKey = getDependencyCacheKey(cwd, dependencyName);
  const cached = dependencyPresenceCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const packageJson = JSON.parse(
      readFileSync(path.join(cwd, 'package.json'), 'utf8')
    ) as PackageJson;

    const hasDependency = [
      packageJson.dependencies,
      packageJson.devDependencies,
      packageJson.peerDependencies,
      packageJson.optionalDependencies,
    ].some((deps) => !!deps?.[dependencyName]);

    dependencyPresenceCache.set(cacheKey, hasDependency);
    return hasDependency;
  } catch {
    dependencyPresenceCache.set(cacheKey, false);
    return false;
  }
}
