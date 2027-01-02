/**
 * Finds the remotes and shares that the app uses on startup by following the imports of its entry
 * files.
 *
 * The host can then load these remotes before the app runs, and dev knows the shares before the
 * first request. In a build, the module graph adds the remotes that the file scan cannot see.
 */
import { readFileSync } from 'fs';
import * as path from 'node:path';
import type { AliasOptions, UserConfig } from 'vite';
import { isClientBundled } from '../virtualModules/targetEnvironment';
import { ENTRY_BOOTSTRAP_PARAM, getBuildInput } from './pluginAddEntry';
import { getConfiguredInputImports } from './pluginModuleParseEnd';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { collectRemoteDependencies, type RemoteDependencyCache } from '../utils/remoteDependencies';
import { createExposeMatcher } from '../utils/cssModuleHelpers';
import { isRemoteSpecifier } from '../utils/hostProvidesAllShared';
import { isClientEnvironment } from '../utils/remoteConsumerTarget';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import {
  hasRemotes,
  hasShared,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { getPackageName, isFile, isPackageExportAvailable } from '../utils/packageUtils';
import { findModuleImportDescriptors, getScannableModuleSource } from '../utils/htmlEntryUtils';
import {
  ENTRY_SOURCE_EXTENSIONS,
  findRemoteName,
  getEntryAliases,
  getHtmlModuleScripts,
  resolveEntryAlias,
} from '../utils/entryScan';
import type { EntryScan } from '../utils/nativeEntryScan';
import { writeLocalSharedImportMap } from '../virtualModules';
import { addUsedShares } from '../virtualModules/virtualRemoteEntry';
import {
  addUsedRemote,
  markPreloadRemote,
  markStaticRemote,
} from '../virtualModules/virtualRemotes';
import type { JsxOptions, ViteConfig, VitePlugin } from '../utils/viteTypes';
import { selectProject } from '../virtualModules/selectProject';
import type { NativeEntryScan } from './pluginNativeEntryScan';

// React Router's build plugin appends a synthetic `?__react-router-build-client-route`
// (or `?route-chunk=<name>` with `splitRouteModules`) entry per route that isn't a real
// module on disk, so it must be excluded before this scan tries to read it as a source file.
function isReactRouterBuildClientRouteInput(entry: string): boolean {
  return /[?&](?:__react-router-build-client-route(?:[=&]|$)|route-chunk=)/.test(entry);
}

/**
 * Files whose JSX the compiler rewrites to an automatic-runtime import.
 * Vite only applies the JSX transform to these extensions by default.
 */
const JSX_SOURCE_EXTENSIONS = ['.jsx', '.tsx'];

function getAutomaticJsxRuntime(config: ViteConfig): string | undefined {
  const transforms: Array<JsxOptions | false | undefined> = [config.oxc, config.esbuild];
  for (const transform of transforms) {
    if (!transform || typeof transform !== 'object') continue;
    const jsx = transform.jsx;
    const runtime = typeof jsx === 'object' ? jsx.runtime : jsx;
    if (runtime && runtime !== 'automatic') return undefined;
    if (runtime !== 'automatic') continue;
    const importSource =
      (typeof jsx === 'object' ? jsx.importSource : undefined) ??
      transform.jsxImportSource ??
      'react';
    const development =
      (typeof jsx === 'object' ? jsx.development : undefined) ?? transform.jsxDev ?? true;
    return `${importSource}/${development ? 'jsx-dev-runtime' : 'jsx-runtime'}`;
  }
  return undefined;
}

function registerEntryImports(
  options: NormalizedModuleFederationOptions,
  projectRoot: string,
  recordShared = true,
  entryFiles: string[] = [],
  alias: AliasOptions = []
): boolean {
  const root = path.resolve(projectRoot);
  const aliases = getEntryAliases(alias);
  const pending: Array<{ file: string; preloadRemotes: boolean }> = [];
  const visited = new Map<string, boolean>();
  let hasJsxSource = false;
  const enqueue = (
    request: string,
    importer = path.join(root, 'index.html'),
    preloadRemotes = false
  ) => {
    const cleanRequest = request.replace(/[?#].*$/, '');
    // Entry modules reached through `resolve.alias` (`@/app`) belong to the startup graph too (#1599).
    const aliased = resolveEntryAlias(cleanRequest, aliases, root);
    if (
      !aliased &&
      !cleanRequest.startsWith('.') &&
      !cleanRequest.startsWith('/') &&
      !path.isAbsolute(cleanRequest)
    )
      return;
    const base =
      aliased ??
      (cleanRequest.startsWith('/')
        ? path.resolve(root, `.${cleanRequest}`)
        : path.resolve(path.dirname(importer), cleanRequest));
    const relative = path.relative(root, base);
    if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
    const candidates = [
      base,
      ...ENTRY_SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
      ...ENTRY_SOURCE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
    ];
    const file = candidates.find(isFile);
    if (file && (!visited.has(file) || (preloadRemotes && !visited.get(file)))) {
      pending.push({ file, preloadRemotes });
    }
  };

  const htmlEntries = entryFiles.filter((file) => file.endsWith('.html'));
  const htmlEntryPaths = htmlEntries.length
    ? htmlEntries
    : entryFiles.length === 0
      ? [path.join(root, 'index.html')]
      : [];
  for (const htmlEntry of htmlEntryPaths) {
    for (const src of getHtmlModuleScripts(htmlEntry)) enqueue(src, htmlEntry, true);
  }
  for (const entry of entryFiles.filter((file) => !file.endsWith('.html'))) {
    const relativeEntry = path.relative(root, entry);
    enqueue(
      relativeEntry.startsWith('.') ? relativeEntry : `./${relativeEntry}`,
      path.join(root, 'index.html'),
      true
    );
  }
  if (recordShared) {
    for (const expose of Object.values(options.exposes)) enqueue(expose.import);
  }

  while (pending.length) {
    const { file, preloadRemotes } = pending.pop()!;
    if (visited.get(file) || (visited.has(file) && !preloadRemotes)) continue;
    visited.set(file, preloadRemotes);
    const code = getScannableModuleSource(file, readFileSync(file, 'utf8'));
    if (JSX_SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension))) hasJsxSource = true;
    for (const { source: request, kind, typeOnly } of findModuleImportDescriptors(code)) {
      const isStatic = kind === 'static' && !typeOnly;
      const remoteKey =
        preloadRemotes && isStatic && request
          ? findRemoteName(request, Object.keys(options.remotes))
          : undefined;
      const sharedKey = !typeOnly && request && findSharedKey(request, options.shared);
      if (remoteKey) {
        registerPreloadedRemote(remoteKey, request, options);
      } else if (sharedKey && recordShared) {
        materializeSharedRequest(options, request);
      } else if (request && !typeOnly && (recordShared || (preloadRemotes && isStatic))) {
        enqueue(request, file, preloadRemotes && isStatic);
      }
    }
  }
  return hasJsxSource;
}

function registerPreloadedRemote(
  remoteKey: string,
  source: string,
  options: NormalizedModuleFederationOptions
) {
  addUsedRemote(remoteKey, source, options);
  markStaticRemote(source, options);
  markPreloadRemote(source, options);
}

function registerScannedImports(
  options: NormalizedModuleFederationOptions,
  { imports, hasJsxSource }: EntryScan
): boolean {
  for (const { source, isPreloaded } of imports) {
    const remoteKey = isPreloaded && findRemoteName(source, Object.keys(options.remotes));

    if (remoteKey) {
      registerPreloadedRemote(remoteKey, source, options);
    } else if (findSharedKey(source, options.shared)) {
      materializeSharedRequest(options, source);
    }
  }
  return hasJsxSource;
}

// A shared subpath (react-dom/client, react/jsx-runtime) is served by its root
// package and requires it synchronously while evaluating, so the root must be
// seeded with it. The optimizer discovers that edge while scanning, but skips
// the scan once node_modules/.vite is warm (#1220, #1384). A `pkg/` share also
// matches the bare `pkg`, so only seed a root shared by its own key (#1645) that
// the package actually exports: eager hosts emit `import * as x from "<root>"`
// for every used share (#1322).
function materializeSharedRequest(options: NormalizedModuleFederationOptions, request: string) {
  addUsedShares(request, options);
  const packageName = getPackageName(request);
  if (
    packageName !== request &&
    findSharedKey(packageName, options.shared) === packageName &&
    isPackageExportAvailable(packageName)
  ) {
    addUsedShares(packageName, options);
  }
}

// The compiler injects this import after the textual entry scan. Materialize
// the resolved runtime and its configured root even when optimizeDeps is warm.
function materializeAutomaticJsxRuntime(
  options: NormalizedModuleFederationOptions,
  runtime: string
): boolean {
  if (!findSharedKey(runtime, options.shared)) return false;
  materializeSharedRequest(options, runtime);
  return true;
}

export function getConfiguredEntryFiles(config: UserConfig, root: string): string[] {
  const buildInput = getBuildInput(config);
  const configuredEntryFiles =
    typeof buildInput === 'string'
      ? [buildInput]
      : Array.isArray(buildInput)
        ? buildInput
        : buildInput && typeof buildInput === 'object'
          ? Object.values(buildInput)
          : [];

  return configuredEntryFiles
    .map((entry) => String(entry))
    .filter((entry) => !isReactRouterBuildClientRouteInput(entry))
    .map((entry) => entry.split(/[?#]/)[0])
    .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(root, entry)));
}

export default function pluginEntryScan(
  options: NormalizedModuleFederationOptions,
  nativeEntryScan: NativeEntryScan
): VitePlugin {
  const { remotes } = options;
  let hasClientJsxSource = false;
  let isExpose: ReturnType<typeof createExposeMatcher>;
  let scanBuildEntryImports: (() => void) | undefined;
  return {
    name: 'module-federation-entry-scan',
    enforce: 'pre',
    config(config, { command: _command, mode }) {
      if (config.build?.ssr || !(hasShared(options) || hasRemotes(options))) return;

      const root = selectProject(config, mode);
      const resolvedConfiguredEntryFiles = getConfiguredEntryFiles(config, root);
      // The static remote registry is also needed by the production host
      // bootstrap. Keep share/optimize-deps discovery serve-only, but scan
      // the same client entry graph during build so the bootstrap can wait
      // for only the remotes imported synchronously by that graph.
      // Build waits for buildStart: generated sources (e.g. TanStack Router's
      // routeTree.gen.ts, written in configResolved) may not exist yet.
      if (!isClientBundled(config, _command)) {
        // Vite 5-7 compatibility: the native scan needs Vite 8. Once it is the only dev scan,
        // remove this conditional and its JavaScript branch.
        hasClientJsxSource = nativeEntryScan.result
          ? registerScannedImports(options, nativeEntryScan.result)
          : registerEntryImports(
              options,
              root,
              true,
              resolvedConfiguredEntryFiles,
              config.resolve?.alias
            );
      } else if (hasRemotes(options)) {
        scanBuildEntryImports = () =>
          registerEntryImports(
            options,
            root,
            false,
            resolvedConfiguredEntryFiles,
            config.resolve?.alias
          );
      }
    },

    buildStart(inputOptions) {
      const inputs = getConfiguredInputImports(inputOptions?.input);
      const hasOnlyHtmlInputs =
        inputs.length > 0 && inputs.every((input) => input.endsWith('.html'));
      if (options.hostInitInjectLocation === 'html' && hasOnlyHtmlInputs) return;
      scanBuildEntryImports?.();
    },

    async buildEnd() {
      if (!scanBuildEntryImports || !isClientEnvironment(this)) return;

      const remoteNames = Object.keys(remotes);
      const cache: RemoteDependencyCache = new Map();
      const startupModules = Array.from(this.getModuleIds())
        .filter((id) => this.getModuleInfo(id)?.isEntry || id.includes(ENTRY_BOOTSTRAP_PARAM))
        .filter((id) => !isExpose(id) && !FEDERATION_ID_RE.test(id))
        .flatMap((id) => [id, ...(this.getModuleInfo(id)?.importedIds ?? [])]);

      for (const id of startupModules) {
        const requests = await collectRemoteDependencies(
          this,
          id,
          (source) => isRemoteSpecifier(source, remoteNames),
          { followDynamicImports: false, cache, isGraphComplete: true }
        );
        registerScannedImports(options, {
          imports: requests.map((source) => ({ source, isPreloaded: true })),
          hasJsxSource: false,
        });
      }
    },

    configResolved(config) {
      isExpose = createExposeMatcher(
        Object.values(options.exposes).map((expose) => expose.import),
        config.root
      );
      if (hasClientJsxSource) {
        const automaticJsxRuntime = getAutomaticJsxRuntime(config);
        if (automaticJsxRuntime && materializeAutomaticJsxRuntime(options, automaticJsxRuntime)) {
          writeLocalSharedImportMap(options);
        }
      }
    },
  };
}
