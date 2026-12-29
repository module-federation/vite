import { SharedConfig, ShareStrategy } from '@module-federation/runtime/types';
import type { moduleFederationPlugin } from '@module-federation/sdk';

import * as fs from 'fs';
import * as path from 'node:path';
import { createModuleFederationError, mfWarn } from './logger';
import {
  getInstalledPackageJson,
  getPackageDetectionCwd,
  getPackageName,
  localSourcePackages,
  resolveImportPath,
  type PackageJson,
} from './packageUtils';
import { getCommonSharedSubpaths } from './pathNormalization';
import { findSharedKey } from './sharedKeyMatcher';
import { normalizePathForImport } from './buildPaths';
import type { RuntimePluginEntry } from './runtimePluginSpecifier';

export type CssInjection = 'head' | 'manual';
interface ExposesItem {
  import: string;
  cssInjection?: CssInjection;
}
export interface NormalizedShared {
  [key: string]: ShareItem;
}
export type NormalizedRemote = RemoteObjectConfig &
  Required<Pick<RemoteObjectConfig, 'type' | 'entryGlobalName' | 'shareScope'>> & {
    /** Runs inside this dev server or its host, through `dev.localRemotes`. */
    isLocal?: boolean;
  };
export interface RemoteObjectConfig {
  type?: string;
  name: string;
  internalName?: string;
  entry: string;
  entryGlobalName?: string;
  shareScope?: string | string[];
}

const INTERNAL_NAME_PREFIX = '__mfe_internal__';

function toInternalModuleFederationName(name: string) {
  return name.startsWith(INTERNAL_NAME_PREFIX) ? name : `${INTERNAL_NAME_PREFIX}${name}`;
}

function warnOnReservedInternalNamePrefix(name: string, kind: 'containerName' | 'remoteAlias') {
  if (!name.startsWith(INTERNAL_NAME_PREFIX)) return;
  mfWarn(
    `Reserved internal ${kind} prefix "${INTERNAL_NAME_PREFIX}" detected in public ${kind} "${name}". ` +
      'This prefix is reserved for internal module federation names and may cause conflicts.'
  );
}

function normalizeExposesItem(item: string | ExposesItem): ExposesItem {
  if (typeof item === 'string') return { import: item };

  const { import: importPath, cssInjection } = item;
  return cssInjection ? { import: importPath, cssInjection } : { import: importPath };
}

function normalizeExposes(
  exposes: ModuleFederationOptions['exposes']
): Record<string, ExposesItem> {
  return Object.fromEntries(
    Object.entries(exposes ?? {}).map(([key, item]) => [key, normalizeExposesItem(item)])
  );
}

export function normalizeRemotes(
  remotes: ModuleFederationOptions['remotes'],
  defaultShareScope = 'default'
): Record<string, NormalizedRemote> {
  return Object.fromEntries(
    Object.entries(remotes ?? {}).map(([key, remote]) => [
      key,
      normalizeRemoteItem(key, remote, defaultShareScope),
    ])
  );
}

function warnOmittedObjectRemoteType(remoteKey: string): void {
  mfWarn(
    `Remote "${remoteKey}" omits type and defaults to 'var'. ` +
      `Set type: 'module' for Vite ESM remotes, or type: 'var' explicitly to silence this warning.`
  );
}

function parseRemote(remote: string): Pick<NormalizedRemote, 'entry' | 'entryGlobalName'> {
  // Scoped packages start with '@', so the name/entry separator is the
  // first '@' after the optional scope prefix, not the last '@' overall.
  let separatorIndex = remote.startsWith('@') ? remote.indexOf('@', 1) : remote.indexOf('@');
  // An unscoped name has no path separator, so a '/' or '\\' before the '@'
  // means a URL or path with no `name@` prefix
  // (`https://unpkg.com/app@1.2.0/mf-manifest.json`, `packages/@acme/remote/…`).
  if (!remote.startsWith('@') && /[\\/]/.test(remote.slice(0, Math.max(separatorIndex, 0)))) {
    separatorIndex = -1;
  }

  return separatorIndex > 0
    ? { entryGlobalName: remote.slice(0, separatorIndex), entry: remote.slice(separatorIndex + 1) }
    : { entryGlobalName: remote, entry: remote };
}

function normalizeRemoteItem(
  key: string,
  remote: string | RemoteObjectConfig,
  defaultShareScope: string
): NormalizedRemote {
  warnOnReservedInternalNamePrefix(key, 'remoteAlias');

  const config: RemoteObjectConfig =
    typeof remote === 'string' ? { type: 'var', name: key, ...parseRemote(remote) } : remote;
  if (!config.type) warnOmittedObjectRemoteType(key);

  return {
    ...config,
    type: config.type || 'var',
    name: config.name ?? key,
    internalName: toInternalModuleFederationName(config.name || key),
    shareScope: config.shareScope ?? defaultShareScope,
    entryGlobalName: config.entryGlobalName ?? key,
  };
}

export interface ShareItem {
  name: string;
  version: string | undefined;
  scope: string;
  from: string;
  shareConfig: SharedConfig &
    moduleFederationPlugin.SharedConfig &
    PluginSharedConfig & { __mfConfiguredPackageSubpath?: true };
}

interface PluginSharedConfig {
  allowNodeModulesSuffixMatch?: boolean;
  /** Suppress the missing local dependency warning for `import: false` shares. */
  suppressMissingImportWarning?: boolean;
  treeShaking?: TreeShakingConfig;
}

type SharedOption = PluginSharedConfig &
  Pick<
    moduleFederationPlugin.SharedConfig,
    'eager' | 'import' | 'request' | 'requiredVersion' | 'shareKey' | 'singleton' | 'strictVersion'
  > & {
    name?: string;
    shareScope?: string;
    version?: string;
  };

export interface TreeShakingConfig {
  mode: 'server-calc' | 'runtime-infer';
  usedExports?: string[];
}

/**
 * Tries to find the package.json's version of a shared package
 * if `package.json` is not declared in `exports`
 * @param {string} sharedName
 * @returns {string | undefined}
 */
function searchPackageVersion(sharedName: string, cwd: string): string | undefined {
  // Let getInstalledPackageJson derive the bare package name from the shared
  // key via its default `getPackageName(pkg)` behavior. Forcing
  // `packageName: sharedName` here broke version resolution for any shared
  // subpath like "@scope/foo/bar": the pnpm-store walk looks up a
  // package.json whose `name` field equals `packageName`, but no real
  // package is named "@scope/foo/bar", so the walk always misses and
  // `version` stays undefined. The bare package name "@scope/foo" matches.
  const installed = getInstalledPackageJson(sharedName, { cwd });
  const version = installed?.packageJson.version;
  return typeof version === 'string' ? version : undefined;
}

function inferVersionFromRequiredVersion(
  requiredVersion?: moduleFederationPlugin.SharedConfig['requiredVersion']
): string | undefined {
  if (typeof requiredVersion !== 'string') return undefined;

  const isDigit = (char: string | undefined): boolean =>
    char !== undefined && char >= '0' && char <= '9';

  let index = 0;
  while (index < requiredVersion.length) {
    if (!isDigit(requiredVersion[index])) {
      index += 1;
      continue;
    }

    const start = index;
    while (isDigit(requiredVersion[index])) index += 1;
    if (requiredVersion[index] !== '.') continue;

    index += 1;
    if (!isDigit(requiredVersion[index])) continue;
    while (isDigit(requiredVersion[index])) index += 1;
    if (requiredVersion[index] !== '.') continue;

    index += 1;
    if (!isDigit(requiredVersion[index])) continue;
    while (isDigit(requiredVersion[index])) index += 1;

    if (requiredVersion[index] === '-' || requiredVersion[index] === '+') {
      let end = index;
      while (end < requiredVersion.length && !/[\s|]/.test(requiredVersion[end])) end++;
      const candidate = requiredVersion.slice(start, end);
      if (SEMVER_COMPARATOR_RE.test(candidate)) return candidate;
    }
    return requiredVersion.slice(start, index);
  }

  return undefined;
}

/** URI-style package specifiers are not semver ranges for runtime satisfy(). */
const PACKAGE_SPECIFIER_PROTOCOL_RE = /^[a-z][a-z\d+.-]*:/i;

function isProtocolRequiredVersion(requiredVersion: string): boolean {
  return PACKAGE_SPECIFIER_PROTOCOL_RE.test(requiredVersion.trim());
}

// One comparator of a semver range: "^1.2.3", ">=", "1.x", "*", or the "-" of
// a hyphen range. Dist-tags ("latest") and GitHub shorthands ("user/repo") are
// valid package.json ranges but not semver ranges for runtime satisfy().
const SEMVER_COMPARATOR_RE =
  /^(?:[<>=~^]*v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*]))*(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?|[<>=~^]+|[xX*]|-)$/;

function isSemverRange(range: string): boolean {
  return range.split('||').every((alternative) => {
    const comparators = alternative.trim().split(/\s+/).filter(Boolean);
    return comparators.length > 0 && comparators.every((c) => SEMVER_COMPARATOR_RE.test(c));
  });
}

function isUsableRequiredVersion(requiredVersion: string): boolean {
  return (
    requiredVersion.trim() !== '' &&
    !isProtocolRequiredVersion(requiredVersion) &&
    isSemverRange(requiredVersion)
  );
}

/** Bare specifiers name an installed package; relative/absolute paths do not. */
function isBareSpecifier(specifier: string): boolean {
  return (
    !specifier.startsWith('.') &&
    !specifier.startsWith('\0') &&
    !path.isAbsolute(specifier) &&
    !PACKAGE_SPECIFIER_PROTOCOL_RE.test(specifier)
  );
}

type ProjectPackageJsonCache = Map<string, PackageJson | undefined>;

// Reads only `${cwd}/package.json`, no upward walk: a workspace-root
// declaration is not this project's requirement.
function readProjectPackageJson(
  cwd: string,
  cache: ProjectPackageJsonCache
): PackageJson | undefined {
  if (cache.has(cwd)) return cache.get(cwd);
  let packageJson: PackageJson | undefined;
  try {
    packageJson = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  } catch {
    // Projects without a package.json keep the installed-version fallback.
  }
  cache.set(cwd, packageJson);
  return packageJson;
}

function getLitExportSubpathShares(sharedName: string): string[] {
  if (sharedName !== 'lit') return [];

  const installedPackageJson = getInstalledPackageJson(sharedName, {
    packageName: sharedName,
  });
  const exportsField = installedPackageJson?.packageJson.exports;
  if (!exportsField || typeof exportsField === 'string') return [];

  return Object.keys(exportsField)
    .filter((key) => key.startsWith('./') && key !== '.' && !key.includes('*'))
    .map((key) => `${sharedName}/${key.slice(2)}`);
}

type SharedVersionConfig = Pick<SharedOption, 'import' | 'requiredVersion' | 'version'>;

// Keep the user's settings separate from inferred values so a later root lookup
// cannot mistake an inferred version for an explicit override.
const sharedVersionConfigs = new WeakMap<ShareItem, SharedVersionConfig>();

function resolveSharedVersion(
  key: string,
  config: SharedVersionConfig,
  cwd: string,
  packageJsonCache: ProjectPackageJsonCache = new Map(),
  fallbackVersion?: string
) {
  // A replacement package carries its own version; a local shim or path
  // import still describes the share key's package.
  const source =
    typeof config.import === 'string' && isBareSpecifier(config.import) ? config.import : key;
  // Consume-only shares also need a version for runtime validation.
  const version =
    config.version ||
    searchPackageVersion(source, cwd) ||
    inferVersionFromRequiredVersion(config.requiredVersion) ||
    fallbackVersion;
  let requiredVersion = config.requiredVersion;
  if (requiredVersion === undefined && !config.version) {
    const packageJson = readProjectPackageJson(cwd, packageJsonCache);
    const declaredVersions = Object.assign(
      Object.create(null) as Record<string, string>,
      packageJson?.optionalDependencies,
      packageJson?.peerDependencies,
      packageJson?.devDependencies,
      packageJson?.dependencies
    );
    requiredVersion = declaredVersions[getPackageName(source)];
  }

  if (
    requiredVersion === false ||
    (typeof requiredVersion === 'string' && isUsableRequiredVersion(requiredVersion))
  ) {
    return { version, requiredVersion };
  }
  return {
    version,
    requiredVersion:
      config.import === false || config.version ? '*' : version ? `^${version}` : '*',
  };
}

export function resolveSharedVersions(shared: NormalizedShared, root: string) {
  const packageJsonCache: ProjectPackageJsonCache = new Map();
  for (const [key, item] of Object.entries(shared)) {
    const config = sharedVersionConfigs.get(item);
    if (!config) continue;
    // The eager lookup's version is the last resort when the root lookup
    // misses: an installed version beats "0" for runtime satisfy().
    const { version, requiredVersion } = resolveSharedVersion(
      key,
      config,
      root,
      packageJsonCache,
      item.version
    );
    item.version = version;
    item.shareConfig.requiredVersion = requiredVersion;
  }
}

function normalizeShareItem(
  key: string,
  shareItem: string | SharedOption,
  defaultShareScope: string
): ShareItem {
  // `pkg: '^1.2.0'` is the webpack/rspack shorthand for `pkg: { requiredVersion: '^1.2.0' }`.
  const isVersionShorthand =
    typeof shareItem === 'string' && shareItem !== key && isUsableRequiredVersion(shareItem);
  const name = typeof shareItem === 'string' && !isVersionShorthand ? shareItem : key;
  const config: SharedOption =
    typeof shareItem === 'object'
      ? shareItem
      : isVersionShorthand
        ? { requiredVersion: shareItem }
        : {};
  const { treeShaking } = config;
  const request = config.request ?? key;
  const shareKey = config.shareKey ?? key;

  if (treeShaking && treeShaking.mode !== 'server-calc' && treeShaking.mode !== 'runtime-infer') {
    throw createModuleFederationError(
      `Invalid shared config for "${key}": treeShaking.mode must be either "server-calc" or "runtime-infer".`
    );
  }
  if (treeShaking && config.eager) {
    throw createModuleFederationError(
      `Invalid shared config for "${key}": cannot use both "eager: true" and "treeShaking.mode" simultaneously. Choose one strategy.`
    );
  }
  // A prefix request appends the concrete remainder to the share key, so a
  // non-prefix share key would produce a malformed runtime key.
  if (request.endsWith('/') !== shareKey.endsWith('/')) {
    throw createModuleFederationError(
      `Invalid shared config for "${key}": "request" and "shareKey" must both end with "/" for a prefix share, or neither. Got request "${request}" and shareKey "${shareKey}".`
    );
  }
  if (treeShaking?.mode === 'runtime-infer' && config.singleton) {
    mfWarn(
      `Shared singleton "${key}" uses runtime-infer tree shaking, which may load both a tree-shaken bundle and a full bundle when consumers require different exports. ` +
        'Prefer server-calc for singleton dependencies. If runtime-infer is required, expand usedExports to reduce this risk.'
    );
  }

  const { version, requiredVersion } = resolveSharedVersion(key, config, getPackageDetectionCwd());
  const result: ShareItem = {
    name,
    from: '',
    version,
    scope: config.shareScope || defaultShareScope,
    shareConfig: {
      import: config.import,
      singleton: config.singleton || false,
      eager: config.eager || false,
      requiredVersion,
      strictVersion: !!config.strictVersion,
      ...(config.request !== undefined ? { request: config.request } : {}),
      ...(config.shareKey !== undefined ? { shareKey: config.shareKey } : {}),
      ...(config.allowNodeModulesSuffixMatch !== undefined
        ? { allowNodeModulesSuffixMatch: config.allowNodeModulesSuffixMatch }
        : {}),
      ...(config.suppressMissingImportWarning ? { suppressMissingImportWarning: true } : {}),
      ...(treeShaking ? { treeShaking: { ...treeShaking } } : {}),
    },
  };
  sharedVersionConfigs.set(result, { ...config });
  return result;
}

/**
 * Trailing-slash keys are package namespace prefixes (`lodash/`, `@scope/ui/`).
 *
 * Packages in COMMON_SHARED_SUBPATHS historically collapsed `pkg/` → `pkg` so
 * Vite would not resolve the invalid `pkg/` specifier, while still auto-mapping
 * known subpaths when a local provider exists.
 *
 * `react/` is different: consumer-only shares need true namespace coverage for
 * any actually-imported subpath, not a hardcoded export list. Keep `react/` as
 * a prefix; concrete subpaths materialize on import via the generic matcher.
 *
 * `react-dom/` must keep collapsing. A browser-wide `react-dom/` prefix would
 * also capture `react-dom/server*`. Browser-safe entries (`react-dom/client`,
 * `react-dom/profiling`) stay via COMMON_SHARED_SUBPATHS (local provider) or
 * an exact shared key; SSR server* entries need an explicit shared key.
 */
function normalizeSharedKey(key: string): string {
  if (!key.endsWith('/')) return key;
  const baseKey = key.slice(0, -1);
  if (baseKey === 'react') return key;
  return getCommonSharedSubpaths(baseKey).length > 0 ? baseKey : key;
}

function normalizeShared(
  shared: ModuleFederationOptions['shared'],
  defaultShareScope = 'default'
): NormalizedShared {
  explicitSharedKeys = new Set();
  const result: NormalizedShared = Object.create(null);
  const sourceEntries: Array<[string, string | SharedOption]> = [];
  const configuredEntries: typeof sourceEntries = Array.isArray(shared)
    ? shared.map((key) => [key, {}])
    : Object.entries(shared ?? {});

  for (const [key, value] of configuredEntries) {
    if (isModuleFederationRuntimePackage(key)) continue;
    // As a key, it would set the prototype of the objects that the runtime stores shares in.
    if (key === '__proto__') throw createModuleFederationError('"__proto__" cannot be shared.');

    const normalizedKey = normalizeSharedKey(key);
    const option = typeof value === 'object' ? value : {};
    // Updated per package, never cleared: another federation instance keeps its own entries.
    localSourcePackages[
      typeof option.import === 'string' &&
      (option.import.startsWith('.') || path.isAbsolute(option.import))
        ? 'add'
        : 'delete'
    ](getPackageName(normalizedKey));

    const hadConfiguredPackageSubpath =
      result[normalizedKey]?.shareConfig.__mfConfiguredPackageSubpath === true;
    result[normalizedKey] = normalizeShareItem(normalizedKey, value, defaultShareScope);
    if (key.endsWith('/') || option.request?.endsWith('/') || hadConfiguredPackageSubpath) {
      result[normalizedKey].shareConfig.__mfConfiguredPackageSubpath = true;
    }

    explicitSharedKeys.add(normalizedKey);
    sourceEntries.push([normalizedKey, value]);
  }

  for (const [key, value] of sourceEntries) {
    for (const subpathShare of getLitExportSubpathShares(key)) {
      result[subpathShare] ??= normalizeShareItem(subpathShare, value, defaultShareScope);
    }
  }

  return result;
}

function isModuleFederationRuntimePackage(key: string): boolean {
  return key === '@module-federation/runtime' || key === '@module-federation/runtime-core';
}

export interface PluginManifestOptions {
  filePath?: string;
  disableAssetsAnalyze?: boolean;
  fileName?: string;
  additionalData?: (options: {
    stats: Record<string, unknown>;
    manifest?: Record<string, unknown>;
    pluginOptions: Record<string, unknown>;
    compiler?: unknown;
    compilation?: unknown;
    bundler: 'vite';
  }) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
}

/** An explicit `manifest.disableAssetsAnalyze` wins; otherwise `fallback` applies. */
export function resolveDisableAssetsAnalyze(
  manifest: ModuleFederationOptions['manifest'],
  fallback: boolean
): boolean {
  if (
    typeof manifest === 'object' &&
    manifest !== null &&
    Object.hasOwn(manifest, 'disableAssetsAnalyze')
  ) {
    return manifest.disableAssetsAnalyze === true;
  }
  return fallback;
}

function normalizeManifest(manifest: ModuleFederationOptions['manifest']) {
  return typeof manifest === 'object'
    ? { ...manifest, fileName: manifest.fileName || 'mf-manifest.json' }
    : manifest;
}

function normalizeExperiments(
  experiments: ModuleFederationOptions['experiments']
): NormalizedExperimentsOptions {
  return {
    externalRuntime: experiments?.externalRuntime === true,
    provideExternalRuntime: experiments?.provideExternalRuntime === true,
    ssrMode: experiments?.ssrMode === 'ISLAND' ? 'ISLAND' : undefined,
    hostProvidesAllShared: experiments?.hostProvidesAllShared === true,
    rolldownNativeScan: experiments?.rolldownNativeScan === true,
  };
}

function normalizeSsrEntryLoader(
  ssrEntryLoader: ModuleFederationOptions['ssrEntryLoader']
): SsrEntryLoaderConfig | undefined {
  if (!ssrEntryLoader) return undefined;

  const normalized: SsrEntryLoaderConfig = {};
  if (ssrEntryLoader.strategy === 'temp-file' || ssrEntryLoader.strategy === 'vm') {
    normalized.strategy = ssrEntryLoader.strategy;
  }
  if (Number.isFinite(ssrEntryLoader.maxAgeMs)) {
    normalized.maxAgeMs = ssrEntryLoader.maxAgeMs;
  }
  if (Number.isFinite(ssrEntryLoader.fetchTimeoutMs)) {
    normalized.fetchTimeoutMs = ssrEntryLoader.fetchTimeoutMs;
  }
  if (Number.isFinite(ssrEntryLoader.fetchMaxBytes)) {
    normalized.fetchMaxBytes = ssrEntryLoader.fetchMaxBytes;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** `localRemotes` stays out of the options, whose hash names the generated modules of builds too. */
function normalizeDev(
  dev: ModuleFederationOptions['dev']
): NormalizedModuleFederationOptions['dev'] {
  if (!dev || typeof dev !== 'object') return dev;
  const { localRemotes: _localRemotes, ...options } = dev;
  return options;
}

const VITE_ENVIRONMENT_NAME_RE = /^[\w$]+$/;

function normalizeSsrEnvironment(name: string | undefined): string | undefined {
  // `ssr` is the default: the SSR entry is built inside the app's server bundle.
  if (!name || name === 'ssr') return undefined;
  if (name === 'client' || !VITE_ENVIRONMENT_NAME_RE.test(name)) {
    throw createModuleFederationError(
      `Invalid ssrEnvironment: "${name}". Use a Vite environment name made of letters, ` +
        `digits, "$" and "_" that is not "client", e.g. "mf_ssr".`
    );
  }
  return name;
}

export type ModuleFederationOptions = {
  exposes?:
    | Record<
        string,
        | string
        | {
            import: string;
            /**
             * Where this expose's CSS is applied when it loads (build only).
             * - 'head' (default): stylesheets are appended to `document.head`.
             * - 'manual': nothing is appended to `document.head` (nor listed in `mf-manifest.json`);
             *   the final CSS URLs are published on `window["css__{name}__{exposeKey}"]`
             *   (e.g. `css__remote__./Button`) before the expose runs, so it can attach them
             *   to a ShadowRoot itself.
             */
            cssInjection?: CssInjection;
          }
      >
    | undefined;
  filename?: string;
  /**
   * Exact file name of the SSR remote entry emitted next to `filename`.
   * Defaults to `<filename base>.ssr<ext>` so it never clobbers the browser
   * entry when both builds share an output directory. `[hash]` is not supported.
   */
  ssrFilename?: string;
  library?: any;
  name: string;
  // remoteType?: string;
  remotes?: Record<string, string | RemoteObjectConfig> | undefined;
  runtime?: any;
  shareScope?: string | string[];
  /**
   * Override the public path used for remote entries
   * Defaults to Vite's base config or "auto" if base is empty
   */
  publicPath?: string;
  /**
   * Controls whether all CSS assets from the bundle should be added to every exposed module.
   * When false (default), the plugin will not process any CSS assets.
   * When true, all CSS assets are bundled into every exposed module.
   */
  bundleAllCSS?: boolean;
  /** Directory reserved for deploy-service generated secondary shared artifacts. */
  treeShakingDir?: string;
  /** Whether inferred usedExports metadata is injected into generated runtime records. */
  injectTreeShakingUsedExports?: boolean;
  treeShakingSharedPlugins?: string[];
  treeShakingSharedExcludePlugins?: string[];
  shared?: string[] | Record<string, string | SharedOption> | undefined;
  runtimePlugins?: RuntimePluginEntry[];
  getPublicPath?: string;
  implementation?: string;
  manifest?: PluginManifestOptions | boolean;
  dev?: boolean | PluginDevOptions;
  dts?: boolean | PluginDtsOptions;
  shareStrategy?: ShareStrategy;
  /** @deprecated Has no effect: the dev server always loads the remote entry from its own origin. */
  ignoreOrigin?: boolean;
  virtualModuleDir?: string;
  hostInitInjectLocation?: HostInitInjectLocationOptions;
  /**
   * Timeout for parsing modules in seconds.
   * Defaults to 10 seconds.
   */
  moduleParseTimeout?: number;
  /**
   * Idle timeout for parsing modules in seconds. When set, the timeout resets
   * on every parsed module and only fires when there has been no module activity
   * for the configured duration. Prefer this over `moduleParseTimeout` for large
   * codebases where the total build time may exceed the fixed timeout.
   */
  moduleParseIdleTimeout?: number;
  /**
   * Allows generate additional remoteEntry file for "var" host environment
   */
  varFilename?: string;
  /**
   * Target environment for the build to enable effective tree-shaking.
   *
   * @see https://module-federation.io/configure/experiments#target
   * @default 'web' (or 'node' if build.ssr is enabled)
   */
  target?: 'web' | 'node';
  /**
   * Removes remote-consumption support from the federation runtime.
   * Only enable this for builds that never load remotes.
   *
   * @default false
   */
  disableRemote?: boolean;
  /**
   * Removes shared-dependency support from the federation runtime.
   * Only enable this when the build has no shared dependencies.
   *
   * @default false
   */
  disableShared?: boolean;
  /**
   * Removes snapshot support, including manifest-based remotes, preload,
   * dynamic type hints, HMR, and devtools integration.
   *
   * @default false (true for Node/SSR builds)
   */
  disableSnapshot?: boolean;
  /**
   * Additional packages to mark as external in the SSR remote entry build.
   * Shared packages and MF runtime packages are external by default. Use this to
   * add any other Node-only packages that should not be bundled into the SSR entry.
   * To emit a self-contained SSR entry (loadable by hosts that cannot resolve the
   * MF runtime from Node, such as the `@module-federation/sdk` reference loader),
   * opt the MF runtime packages back in through Vite's `ssr.noExternal`.
   */
  ssrExternals?: string[];
  /**
   * Options for the auto-injected `@module-federation/vite/ssrEntryLoader`.
   * When omitted, the loader uses the `'temp-file'` strategy. Set
   * `strategy: 'vm'` to opt into `vm.SourceTextModule` evaluation while keeping
   * the computed `resolvedShared` map. Optional `maxAgeMs`, `fetchTimeoutMs`,
   * and `fetchMaxBytes` are forwarded to the loader when set.
   */
  ssrEntryLoader?: SsrEntryLoaderConfig;
  /**
   * Experimental Module Federation capabilities.
   *
   * @see https://module-federation.io/configure/experiments
   */
  experiments?: PluginExperimentsOptions;
};

export interface PluginExperimentsOptions {
  /**
   * Treat `@module-federation/runtime-core` as an external that reads
   * `globalThis._FEDERATION_RUNTIME_CORE` at runtime. Pair with a host that
   * sets `provideExternalRuntime: true`.
   */
  externalRuntime?: boolean;
  /**
   * Injects a local runtime plugin that publishes `runtime-core` on
   * `globalThis._FEDERATION_RUNTIME_CORE`. Set it on exactly one container
   * per page; that container may also `exposes`.
   */
  provideExternalRuntime?: boolean;
  /** Generate the React SSR/hydration island capability for eligible exposes. */
  ssrMode?: 'ISLAND';
  /**
   * The host provides every shared dependency; remotes bring none. Shared keys
   * are resolved by a native browser import map instead of the Module
   * Federation runtime: the host emits one entry chunk per shared key and
   * injects `<script type="importmap">`, remotes keep shared imports as bare
   * specifiers and emit one fixed-name entry per expose plus a standard
   * `mf-manifest.json` (without `remoteEntry`) the host maps from.
   *
   * Shared modules become ordinary static ES imports, so there is no
   * `loadShare` glue and no `eager` is needed for code that reads a shared
   * value at module-evaluation time. There is no version negotiation and no
   * runtime API: `requiredVersion`, `strictVersion`, `shareStrategy`,
   * `runtimePlugins` and `manifest` are ignored.
   *
   * @see https://github.com/module-federation/vite/issues/1381
   */
  hostProvidesAllShared?: boolean;
  /**
   * In dev, find the shared and remote imports of the app's entries and `exposes`
   * with Rolldown's native scan instead of reading and parsing every source file
   * in JavaScript. Requires Vite 8: older versions warn and use the JavaScript
   * scan, which is also the fallback if the native scan fails.
   */
  rolldownNativeScan?: boolean;
}

export type SsrEntryLoaderStrategy = 'temp-file' | 'vm';

export type SsrEntryLoaderConfig = {
  /**
   * How the auto-injected `@module-federation/vite/ssrEntryLoader` evaluates
   * remote SSR entries.
   *
   * - `'temp-file'` (default when omitted): fetch the ESM graph, rewrite
   *   specifiers, write temp files and `import()` them. Works on stock Node;
   *   shared packages are pinned to the host's copies via `resolvedShared`
   *   (no version negotiation).
   * - `'vm'`: evaluate the graph with `vm.SourceTextModule` and link bare
   *   shared imports through the host's federation share scope (`loadShare`),
   *   restoring version negotiation. Requires `--experimental-vm-modules`; the
   *   loader emits a single warning and falls back to `'temp-file'` when that
   *   API is unavailable.
   */
  strategy?: SsrEntryLoaderStrategy;
  /**
   * Re-check each remote's manifest on the next `loadRemote()` when it was
   * last checked more than this many milliseconds ago. When the manifest
   * version changes (remote redeployed at the same URL), the loader drops its
   * caches for that remote and re-registers it so the next load uses the new
   * build. Omit to cache until process exit or an explicit `revalidate()`
   * call. `revalidate(name | manifestUrl | ssrUrl)` resets one remote;
   * `revalidate()` resets every loaded remote. Convention-resolved entries
   * have no manifest, so `maxAgeMs` cannot refresh them.
   */
  maxAgeMs?: number;
  /**
   * Maximum time in milliseconds for each SSR network request. Defaults to
   * 10 seconds. Set to `0` to disable the timeout.
   */
  fetchTimeoutMs?: number;
  /**
   * Maximum response body size in bytes for each SSR network request. Defaults
   * to 10 MiB. Set to `0` to disable the limit.
   */
  fetchMaxBytes?: number;
};

type NormalizedExperimentsOptions = Required<Omit<PluginExperimentsOptions, 'ssrMode'>> &
  Pick<PluginExperimentsOptions, 'ssrMode'>;

export interface NormalizedModuleFederationOptions extends Omit<
  ModuleFederationOptions,
  'exposes' | 'remotes' | 'shared' | 'experiments' | 'dev'
> {
  dev?: boolean | Omit<PluginDevOptions, 'localRemotes'>;
  exposes: Record<string, ExposesItem>;
  filename: string;
  ssrEnvironment?: string;
  internalName: string;
  remotes: Record<string, NormalizedRemote>;
  shareScope: string | string[];
  shared: NormalizedShared;
  runtimePlugins: RuntimePluginEntry[];
  implementation: string;
  shareStrategy: ShareStrategy;
  virtualModuleDir: string;
  hostInitInjectLocation: HostInitInjectLocationOptions;
  bundleAllCSS: boolean;
  moduleParseTimeout: number;
  experiments: NormalizedExperimentsOptions;
}

type HostInitInjectLocationOptions = 'entry' | 'html';

export interface PluginDevOptions extends moduleFederationPlugin.PluginDevOptions {
  /**
   * Controls cross-federation HMR for remote modules.
   *
   * - `false` / `undefined` — HMR disabled (default).
   * - `true` — HMR enabled with auto-detected strategy. When a framework
   *   plugin with cross-federation HMR support is detected, broadcast/relay
   *   is suppressed and the framework's native HMR handles updates:
   *     - React (`@vitejs/plugin-react` / `@vitejs/plugin-react-swc`) — the
   *       plugin serves a `/@react-refresh` proxy on remotes that delegates
   *       to the host's `RefreshRuntime`, unifying the component registry.
   *     - Vue (`@vitejs/plugin-vue` / `@vitejs/plugin-vue-jsx`) — the plugin
   *       injects a `__VUE_HMR_RUNTIME__` guard into the host page so the
   *       first-loaded (host) Vue runtime is pinned and remote-loaded Vue
   *       copies cannot overwrite it.
   *   For any host, the plugin also injects a script that clears the
   *   federation `moduleCache` on `vite:beforeUpdate` so subsequent
   *   `loadRemote()` calls return the freshly patched module.
   *   Other frameworks fall back to full page reloads.
   * - `'full-reload'` — HMR enabled, always use full page reloads even when
   *   a framework with native cross-federation HMR is detected.
   */
  remoteHmr?: boolean | 'full-reload';
  /**
   * Remotes to run from source inside this host's dev server, on its port: names from `remotes`
   * with a directory that has a `vite.config`, relative to the Vite root. Other remotes keep their
   * configured `entry`. Applies to `vite dev` only.
   */
  localRemotes?: Record<string, string>;
}

type PluginDtsOptions = Omit<moduleFederationPlugin.PluginDtsOptions, 'generateTypes'> & {
  generateTypes?: boolean | Omit<moduleFederationPlugin.DtsRemoteOptions, 'outputDir'>;
};

let explicitSharedKeys: Set<string> = new Set();
const explicitSharedKeysByOptions = new WeakMap<NormalizedModuleFederationOptions, Set<string>>();

function resolveRuntimeImplementation(): string {
  const fallback = resolveImportPath('@module-federation/runtime');

  try {
    const packageJsonPath = resolveImportPath('@module-federation/runtime/package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as {
      module?: string;
      exports?: {
        '.'?:
          | string
          | {
              import?: string | { default?: string };
            };
      };
    };
    const importExport = packageJson.exports?.['.'];
    const exportImport =
      typeof importExport === 'object'
        ? typeof importExport.import === 'string'
          ? importExport.import
          : importExport.import?.default
        : undefined;
    const esmEntry = packageJson.module || exportImport;

    if (esmEntry) return path.join(path.dirname(packageJsonPath), esmEntry);
  } catch {
    // Fall back to Node's CJS resolver for older/nonstandard runtime packages.
  }

  return fallback;
}

export function hasRemotes(options: NormalizedModuleFederationOptions) {
  return Object.keys(options.remotes).length > 0;
}

export function hasShared(options: NormalizedModuleFederationOptions) {
  return Object.keys(options.shared).length > 0;
}

export function isRemoteContainer(options: NormalizedModuleFederationOptions) {
  return Object.keys(options.exposes).length > 0;
}

export function isRemoteOnlyContainer(options: NormalizedModuleFederationOptions) {
  return isRemoteContainer(options) && !hasRemotes(options);
}

export function isLocalOnlyContainer(options: NormalizedModuleFederationOptions) {
  return !isRemoteContainer(options) && !hasRemotes(options);
}

export function isExplicitSharedKey(key: string, options: NormalizedModuleFederationOptions) {
  return explicitSharedKeysByOptions.get(options)?.has(key) ?? false;
}

export function getNormalizeShareItem(
  key: string,
  options: NormalizedModuleFederationOptions
): ShareItem | undefined {
  // Registration must reuse the same prefix match as import interception.
  const matchedKey = findSharedKey(key, options.shared);
  const shareItem =
    options.shared[key] ||
    (matchedKey ? options.shared[matchedKey] : undefined) ||
    options.shared[getPackageName(key)] ||
    options.shared[getPackageName(key) + '/'];
  if (shareItem) return shareItem;

  // Generated runtime maps are keyed by shareKey rather than by the
  // user-facing shared config key. Recover the original item for aliases and
  // concrete prefix entries so all downstream code uses the same metadata.
  return Object.entries(options.shared).find(([sharedKey, item]) => {
    const runtimeKey =
      typeof item.shareConfig.shareKey === 'string' ? item.shareConfig.shareKey : sharedKey;
    return runtimeKey.endsWith('/')
      ? key === runtimeKey.slice(0, -1) || key.startsWith(runtimeKey)
      : runtimeKey === key;
  })?.[1];
}

export function normalizeModuleFederationOptions(
  options: ModuleFederationOptions
): NormalizedModuleFederationOptions {
  warnOnReservedInternalNamePrefix(options.name, 'containerName');
  if (options.virtualModuleDir && options.virtualModuleDir.includes('/')) {
    throw createModuleFederationError(
      `Invalid virtualModuleDir: "${options.virtualModuleDir}". ` +
        `The virtualModuleDir option cannot contain slashes (/). ` +
        `Please use a single directory name like '__mf__virtual__your_app_name'.`
    );
  }

  // Match webpack: items without their own shareScope inherit the plugin-level
  // one. Multi-scope arrays keep the 'default' fallback the runtime unions.
  const defaultShareScope = typeof options.shareScope === 'string' ? options.shareScope : 'default';
  const normalized = {
    exposes: normalizeExposes(options.exposes),
    filename: options.filename || 'remoteEntry-[hash]',
    ssrFilename: options.ssrFilename || undefined,
    // Internal: set by framework integrations (e.g. @module-federation/tanstack), not public.
    ssrEnvironment: normalizeSsrEnvironment(
      (options as { ssrEnvironment?: string }).ssrEnvironment
    ),
    internalName: toInternalModuleFederationName(options.name),
    library: options.library || undefined,
    name: options.name,
    // remoteType: options.remoteType,
    remotes: normalizeRemotes(options.remotes, defaultShareScope),
    runtime: options.runtime,
    shareScope: options.shareScope || 'default',
    shared: normalizeShared(options.shared, defaultShareScope),
    runtimePlugins: options.runtimePlugins || [],
    implementation: normalizePathForImport(
      options.implementation || resolveRuntimeImplementation()
    ),
    manifest: normalizeManifest(options.manifest),
    dev: normalizeDev(options.dev),
    dts: options.dts,
    getPublicPath: options.getPublicPath,
    publicPath: options.publicPath,
    shareStrategy: options.shareStrategy || 'version-first',
    virtualModuleDir: options.virtualModuleDir || '__mf__virtual',
    hostInitInjectLocation: options.hostInitInjectLocation || 'html',
    bundleAllCSS: options.bundleAllCSS || false,
    treeShakingDir: options.treeShakingDir,
    injectTreeShakingUsedExports: options.injectTreeShakingUsedExports,
    treeShakingSharedPlugins: options.treeShakingSharedPlugins,
    treeShakingSharedExcludePlugins: options.treeShakingSharedExcludePlugins,
    moduleParseTimeout: options.moduleParseTimeout ?? 10,
    moduleParseIdleTimeout: options.moduleParseIdleTimeout,
    varFilename: options.varFilename,
    target: options.target,
    ssrExternals: options.ssrExternals,
    ssrEntryLoader: normalizeSsrEntryLoader(options.ssrEntryLoader),
    disableRemote: options.disableRemote,
    disableShared: options.disableShared,
    disableSnapshot: options.disableSnapshot,
    experiments: normalizeExperiments(options.experiments),
  } satisfies NormalizedModuleFederationOptions;
  if (normalized.experiments.ssrMode === 'ISLAND' && Object.hasOwn(normalized.shared, 'react')) {
    mfWarn(
      'Island expose generation is disabled because experiments.ssrMode is "ISLAND" and React is configured as shared. ' +
        'Remove "react" from shared to generate island exposes, or remove ssrMode to use standard shared rendering.'
    );
  }
  explicitSharedKeysByOptions.set(normalized, new Set(explicitSharedKeys));
  return normalized;
}
