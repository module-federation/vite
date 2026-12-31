/**
 * Adds an entry of federation to the app: the remote entry, or `hostInit`, which starts the host.
 *
 * A build emits the entry as a chunk, dev serves it from a URL. `hostInit` also has to run before
 * the app, so it is injected into the HTML or in front of the app's own entry
 * (`hostInitInjectLocation`).
 */
import { isDevFileRequest, stripQueryAndHash, toRelativeImport } from '../utils/pathNormalization';
import { addCacheKeyInput, markNotCacheable } from '../utils/persistentCache';
import * as fs from 'fs';
import * as path from 'node:path';
import { isCSSRequest, type Environment, type Rolldown, type Rollup, type UserConfig } from 'vite';
import {
  normalizePathForImport,
  rebaseImport,
  resolveHashPlaceholderFileName,
} from '../utils/buildPaths';
import { findRemoteEntryFile } from '../utils/bundleHelpers';
import { findChunkImportMap, readStableNamesByFile } from '../utils/chunkImportMap';
import { findRemoteName } from '../utils/entryScan';
import { sha256 } from '../utils/hash';
import {
  insertWithSourcemap,
  mapCodeToCodeWithSourcemap,
} from '../utils/mapCodeToCodeWithSourcemap';
import {
  getPluginEnvironmentName,
  isClientEnvironment,
  isDedicatedSsrEnvironment,
  isServerBuildContext,
} from '../utils/remoteConsumerTarget';

import {
  findModuleImportSources,
  injectEntryScript,
  rewriteEntryScripts,
  sanitizeDevEntryPath,
} from '../utils/htmlEntryUtils';
import { createExposeMatcher } from '../utils/cssModuleHelpers';
import { mfWarn } from '../utils/logger';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import {
  getNormalizeShareItem,
  hasRemotes,
  hasShared,
  isRemoteContainer,
  isRemoteOnlyContainer,
} from '../utils/normalizeModuleFederationOptions';
import { bindContainerScope } from '../utils/containerScope';
import { hasPackageDependency } from '../utils/packageUtils';
import { escapeRegExp } from '../utils/regexEscape';
import { filterRuntimePluginsForTarget } from '../utils/runtimePluginSpecifier';
import { SSR_ONLY_RUNTIME_PLUGINS } from '../utils/ssrCapabilities';
import {
  decodeViteId,
  toViteEncodedId,
  VITE_ENCODED_NULL_BYTE_PREFIX,
  VITE_ID_PREFIX,
} from '../utils/VirtualModule';
import {
  addUsedRemote,
  getPreloadRemotes,
  getUsedRemotesMap,
  isDynamicOnlyRemote,
  LOAD_REMOTE_TAG,
} from '../virtualModules/virtualRemotes';
import { getFederationScopeKey, getLocalOwnerId } from '../virtualModules/virtualModuleScope';
import { getPendingSharesPath, getUsedShares } from '../virtualModules/virtualRemoteEntry';
import {
  getLoadShareModulePath,
  getProjectResolvedImportPath,
  LOAD_SHARE_TAG,
  PREBUILD_TAG,
} from '../virtualModules/virtualShared_preBuild';
import {
  getModuleCacheGlobalKey,
  getRuntimeModuleCacheBootstrapCode,
  getRuntimeRemote,
  getRuntimeRemoteCachePrefix,
} from '../virtualModules/virtualRuntimeInitStatus';
import type {
  DevServer,
  HookContext,
  Vite8OutputOptions,
  ViteConfig,
  VitePlugin,
} from '../utils/viteTypes';
import type { MfCommand } from '../utils/ssrCapabilities';
import type { ShareStrategy } from '@module-federation/runtime/types';

type HostInitEntryOptions = {
  entryName: 'hostInit';
  fileName?: undefined;
  inject?: NormalizedModuleFederationOptions['hostInitInjectLocation'];
  /** When true, skip the dev HTML-entry fallback (used for MF remotes whose index.html is never browser-requested). */
  forceClientInjected?: boolean;
  skipTransformFor?: string[];
};
type RemoteEntryOptions = {
  entryName: 'remoteEntry';
  fileName: string;
  inject?: undefined;
  forceClientInjected?: undefined;
  skipTransformFor?: undefined;
};
type AddEntryOptions = (HostInitEntryOptions | RemoteEntryOptions) & {
  entryPath: string | (() => string);
  federationOptions: NormalizedModuleFederationOptions;
};

// Tree-shaken shares deliberately keep their complete provider as a lazy
// fallback. Preloading every virtual MF chunk would fetch that fallback
// before runtime provider selection has a chance to choose the optimized
// provider — so provider chunks are always excluded. `__loadShare__` chunks
// perform their own materialization check before loading a provider.
// `__loadRemote__` wrappers are one per remote and only needed by the pages
// that actually render that remote, so preloading them all is wasted
// bandwidth on every other page (#1291).
// Virtual MF chunk file names vary in their underscore prefix depending on
// how the bundler sanitizes the virtual id (`_virtual_mf…`, `virtual_mf…`,
// `__virtual_mf…`), so match by substring.
const isPreloadableVirtualMfChunk = (name: string) =>
  name.includes('virtual_mf') &&
  !name.includes(PREBUILD_TAG) &&
  !name.includes(LOAD_SHARE_TAG) &&
  !name.includes(LOAD_REMOTE_TAG);

interface EntryBootstrapChain {
  entrySrc: string;
  bootstraps: ((nextSrc: string) => { fileName: string; source: string })[];
  fileNames: string[];
}

/** The HTML entry bootstraps of a build by URL, shared by the federation instances of one config. */
const entryBootstrapsByConfig = new WeakMap<ViteConfig, Map<string, EntryBootstrapChain>>();

/** The federation instances that wrap an entry module, outermost first, by config and module. */
const entryWrappersByConfig = new WeakMap<
  ViteConfig,
  Map<string, NormalizedModuleFederationOptions[]>
>();

const HOST_INIT_PRELOAD_CHUNKS = [
  (name) => name === 'hostInit',
  (name) => name === 'remoteEntry',
  // The bootstrap imports it after host init, before the app entry.
  (name) => name === 'pendingShares',
  isPreloadableVirtualMfChunk,
] as const satisfies ReadonlyArray<(name: string) => boolean>;

// Chunks the generated remote entry warms for its consumers as soon as it
// evaluates: everything its own container init/get path needs. Deliberately
// narrower than HOST_INIT_PRELOAD_CHUNKS — no 'index' (that can be the
// remote's standalone app entry), no exposes payloads (speculative for hosts
// that use only some exposes), and no loadShare wrappers (their static
// imports are full share payloads that stay unloaded whenever the consumer
// provides the share, e.g. singletons).
const isRemoteWarmupExcluded = (name: string) =>
  name.includes(PREBUILD_TAG) || name.includes(LOAD_SHARE_TAG);
const REMOTE_ENTRY_WARMUP_CHUNKS = [
  (name) => name === 'hostInit',
  (name) => isPreloadableVirtualMfChunk(name) && !isRemoteWarmupExcluded(name),
] as const satisfies ReadonlyArray<(name: string) => boolean>;

function getChunksByFileName(bundle: Rollup.OutputBundle) {
  return new Map(
    Object.values(bundle)
      .filter((chunk) => chunk.type === 'chunk')
      .map((chunk) => [chunk.fileName, chunk])
  );
}

// Breadth-first over the seed chunks plus their transitive static imports:
// modulepreload fetches only the named file, not its imports, so each
// static-import level of a preloaded chunk otherwise costs one serial round
// trip at init time.
function collectPreloadChunkFiles(
  chunksByFileName: Map<string, Rollup.OutputChunk>,
  seeds: Rollup.OutputChunk[],
  excludeFromClosure: (name: string) => boolean = (name) => name.includes(PREBUILD_TAG)
): string[] {
  const seenFiles = new Set<string>();
  const files: string[] = [];
  const queue = [...seeds];
  while (queue.length > 0) {
    const chunk = queue.shift()!;
    if (seenFiles.has(chunk.fileName)) continue;
    seenFiles.add(chunk.fileName);
    for (const imported of chunk.imports ?? []) {
      const importedChunk = chunksByFileName.get(imported);
      if (importedChunk && !excludeFromClosure(importedChunk.name)) {
        queue.push(importedChunk);
      }
    }
    files.push(chunk.fileName);
  }
  return files;
}

function escapeHtmlAttr(value: string) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function getExistingHrefSet(html: string) {
  return new Set(Array.from(html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi), (match) => match[1]));
}

function collectHostInitPreloads(
  bundle: Rollup.OutputBundle,
  isAppEntry: (chunk: Rollup.OutputChunk) => boolean
) {
  const chunksByFileName = getChunksByFileName(bundle);
  const seeds = Array.from(chunksByFileName.values()).filter(
    (chunk) => isAppEntry(chunk) || HOST_INIT_PRELOAD_CHUNKS.some((match) => match(chunk.name))
  );

  return collectPreloadChunkFiles(chunksByFileName, seeds);
}

interface HostInitPreloads {
  hostInit: string[];
  remoteEntries: string[];
  remoteManifests: string[];
}

function injectHostInitPreloads(
  html: string,
  preloads: HostInitPreloads,
  resolvePath: (fileName: string) => string
) {
  const existingHrefs = getExistingHrefSet(html);
  const hrefs: string[] = [];
  for (const href of preloads.remoteEntries) {
    if (existingHrefs.has(href)) continue;
    existingHrefs.add(href);
    hrefs.push(href);
  }
  for (const fileName of preloads.hostInit) {
    const href = resolvePath(fileName);
    if (existingHrefs.has(href)) continue;
    existingHrefs.add(href);
    hrefs.push(href);
  }

  // The runtime fetches a manifest only after host init; hint it with the page (#1600).
  const manifests = preloads.remoteManifests.filter((href) => !existingHrefs.has(href));
  if (hrefs.length === 0 && manifests.length === 0) return html;

  const tags = [
    ...manifests.map(
      (href) => `rel="preload" as="fetch" crossorigin href="${escapeHtmlAttr(href)}"`
    ),
    ...hrefs.map((href) => `rel="modulepreload" crossorigin href="${escapeHtmlAttr(href)}"`),
  ]
    .map((attrs) => `<link ${attrs}>`)
    .join('');
  if (html.includes('</head>')) return html.replace('</head>', `${tags}</head>`);
  // Headless fragments (e.g. CMS templates) keep only marked regions; stay
  // next to the entry script rather than before the whole document.
  const script = html.search(/<script\b[^>]*\btype=["']module["']/i);
  return script === -1 ? `${tags}${html}` : html.slice(0, script) + tags + html.slice(script);
}

// Rolldown can leave the browser to discover each level of the remote entry's
// static imports a round trip later. Append those imports after the original
// ones to preserve evaluation order. Dynamic imports stay lazy.
function hoistRemoteEntryImports(bundle: Rollup.OutputBundle, fileName: string) {
  const chunks = getChunksByFileName(bundle);
  const entry = chunks.get(fileName);
  if (!entry?.imports?.length) return;

  const direct = new Set([fileName, ...entry.imports]);
  const extra = collectPreloadChunkFiles(chunks, [entry], isRemoteWarmupExcluded).filter(
    (file) => !direct.has(file)
  );
  if (!extra.length) return;

  const directory = path.posix.dirname(fileName);
  for (const file of extra) {
    const relative = path.posix.relative(directory, file);
    const specifier = relative.startsWith('../') ? relative : './' + relative;
    entry.code += '\nimport ' + JSON.stringify(specifier) + ';';
  }
  entry.imports = [...entry.imports, ...extra];
}

// Init chunks are discovered one dynamic import at a time. The build knows
// every hash, so the entry injects modulepreload links for its init-critical
// chunks as soon as it evaluates. A remote entry needs this because consumers
// are cross-origin and cannot preload them; an entry bootstrap needs it when
// the HTML is rendered by a framework and never gets injectHostInitPreloads.
// Link-only: nothing is executed early, so load semantics are unchanged.
// With `stableNamesByFile`, the entry keeps its file name when one of these chunks changes, so it
// holds their stable names, which the page's import map resolves.
function appendInitWarmup(
  bundle: Rollup.OutputBundle,
  entryFileName: string,
  isSeed: (chunk: Rollup.OutputChunk) => boolean,
  excludeFromClosure?: (name: string) => boolean,
  stopAt?: string,
  stableNamesByFile: ReadonlyMap<string, string> = new Map()
) {
  const chunksByFileName = getChunksByFileName(bundle);
  const entryChunk = chunksByFileName.get(entryFileName);
  if (!entryChunk || entryChunk.code.includes('__mfWarmupPath')) return;
  // Only chunks reachable from THIS entry: with several federation configs in
  // one build the bundle holds each config's hostInit/localSharedImportMap chunks,
  // and a bundle-wide name match would warm the other configs' files too.
  const reachable = new Set<string>();
  const walk = [entryChunk];
  while (walk.length > 0) {
    const chunk = walk.pop()!;
    if (reachable.has(chunk.fileName)) continue;
    reachable.add(chunk.fileName);
    // The app's own dynamic imports (lazy routes) are not part of init.
    if (chunk.fileName === stopAt) continue;
    for (const imported of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
      const importedChunk = chunksByFileName.get(imported);
      if (importedChunk) walk.push(importedChunk);
    }
  }
  const seeds = Array.from(reachable)
    .map((file) => chunksByFileName.get(file)!)
    .filter((chunk) => chunk.fileName !== entryFileName && isSeed(chunk));
  const lastSlash = entryFileName.lastIndexOf('/');
  const entryDir = lastSlash !== -1 ? entryFileName.slice(0, lastSlash + 1) : '';
  // The entry's static imports are loaded before this code runs. Chromium ignores a
  // preload for them, but WebKit downloads them again and warns that they are unused.
  const loaded = new Set(collectPreloadChunkFiles(chunksByFileName, [entryChunk]));
  const files = collectPreloadChunkFiles(chunksByFileName, seeds, excludeFromClosure)
    .filter((file) => !loaded.has(file))
    .map((file) => rebaseImport(stableNamesByFile.get(file) ?? file, entryDir));
  if (files.length === 0) return;
  const url = 'new URL(__mfWarmupPath, import.meta.url).href';
  entryChunk.code += `
if (typeof document !== 'undefined' && document.head) {
  try {
    for (const __mfWarmupPath of ${JSON.stringify(files)}) {
      const __mfWarmupLink = document.createElement('link');
      __mfWarmupLink.rel = 'modulepreload';
      __mfWarmupLink.crossOrigin = '';
      __mfWarmupLink.href = ${stableNamesByFile.size ? `import.meta.resolve(${url})` : url};
      document.head.appendChild(__mfWarmupLink);
    }
  } catch (__mfWarmupError) {}
}
`;
}

// The manifest lists the remote entry's static imports with every expose, so the runtime preloads
// them on loadRemote(), when the entry has loaded them already. WebKit then downloads them again.
// Record them in the runtime's own list of requested files, which it checks before a preload.
function markRemoteEntryImportsAsPreloaded(bundle: Rollup.OutputBundle, fileName: string) {
  const chunks = getChunksByFileName(bundle);
  const entry = chunks.get(fileName);
  if (!entry) return;

  const directory = path.posix.dirname(fileName);
  const files = collectPreloadChunkFiles(chunks, [entry])
    .filter((file) => file !== fileName)
    .map((file) => path.posix.relative(directory, file));
  if (!files.length) return;

  entry.code += `
for (const __mfLoadedPath of ${JSON.stringify(files)}) {
  globalThis.__FEDERATION__?.__PRELOADED_ASSETS__?.add(new URL(__mfLoadedPath, import.meta.url).href);
}
`;
}

function getFirstHtmlEntryFile(entryFiles: string[]): string | undefined {
  return entryFiles.find((file) => file.endsWith('.html'));
}

function isReactRouterClientRouteInput(file: string) {
  return /[?&](?:__react-router-build-client-route(?:[=&]|$)|route-chunk=)/.test(file);
}

export function getBuildInput(config: {
  build?: UserConfig['build'];
}): Environment['config']['input'] {
  return config.build?.rollupOptions?.input ?? config.build?.rolldownOptions?.input;
}

function patchHashEntryFileName(
  output: Vite8OutputOptions,
  entryName: string,
  fileName: string,
  defaultFileNames: string
) {
  for (const option of ['entryFileNames', 'chunkFileNames'] as const) {
    const originalFileNames = output[option];
    output[option] = (chunkInfo) => {
      if (chunkInfo?.name === entryName) return fileName;
      if (typeof originalFileNames === 'function') {
        return originalFileNames(chunkInfo);
      }
      return originalFileNames || defaultFileNames;
    };
  }
}

function patchHashEntryFileNames(config: UserConfig, entryName: string, fileName?: string) {
  if (!fileName?.includes?.('[hash')) return;
  fileName = fileName.replace(/(\[hash(?::\d+)?\])$/, '$1.js');
  config.build ??= {};
  config.build.rollupOptions ??= {};
  config.build.rolldownOptions ??= {};
  const assetsDir = config.build.assetsDir ?? 'assets';
  const defaultFileNames = `${assetsDir ? `${assetsDir}/` : ''}[name]-[hash].js`;

  const patchOutput = (output: Vite8OutputOptions) =>
    patchHashEntryFileName(output, entryName, fileName, defaultFileNames);
  const patchBundlerOutput = (bundlerOptions: Pick<Rolldown.RolldownOptions, 'output'>) => {
    const output = bundlerOptions.output;
    if (Array.isArray(output)) {
      output.forEach(patchOutput);
      return;
    }
    patchOutput((bundlerOptions.output = output ?? {}));
  };

  patchBundlerOutput(config.build.rollupOptions);
  patchBundlerOutput(config.build.rolldownOptions);
  Object.values(config.environments ?? {}).forEach((environment) =>
    patchHashEntryFileNames(environment, entryName, fileName)
  );
}

const ROLLDOWN_RUNTIME_GLOBAL = '__rolldown_runtime__';

/**
 * Rolldown's dev runtime lives on `globalThis.__rolldown_runtime__`, and its
 * module registry is keyed by cwd-relative ids (`src/App.jsx`). A bundledDev
 * remote loaded into a bundledDev host would share the host's runtime, so the
 * remote's modules, hot contexts and HMR factories would collide with the
 * host's. Give each remote its own same-length global (sourcemaps stay valid)
 * in every chunk and HMR patch it serves.
 */
function renameBundledDevRuntime(
  req: { url?: string },
  res: { end: (...args: any[]) => unknown },
  remoteName: string
) {
  if (!req.url || !/\.m?js$/.test(stripQueryAndHash(req.url))) return;
  const hash = sha256(remoteName);
  const runtimeGlobal = `__mf_rt_${hash.slice(0, ROLLDOWN_RUNTIME_GLOBAL.length - 10)}__`;
  const end = res.end;
  res.end = function (this: unknown, chunk?: unknown, ...args: unknown[]) {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) {
      const code = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (code.includes(ROLLDOWN_RUNTIME_GLOBAL)) {
        chunk = code.replace(/\b__rolldown_runtime__\b/g, runtimeGlobal);
      }
    }
    return end.call(this, chunk, ...args);
  };
}

const addEntry = ({
  entryName,
  entryPath,
  fileName,
  inject = 'entry',
  forceClientInjected,
  skipTransformFor = [],
  federationOptions,
}: AddEntryOptions): VitePlugin[] => {
  const DEV_HTML_PROXY_PREFIX = 'virtual:mf-html-entry-proxy?';
  const ENTRY_BOOTSTRAP_PARAM = 'mf-entry-bootstrap';
  const ENTRY_BOOTSTRAP_QUERY = `?${ENTRY_BOOTSTRAP_PARAM}`;
  const waitsForInit = entryName === 'hostInit';
  // With no shared packages there are no deferred wrappers for this chunk to seed.
  const needsPendingShares = waitsForInit && hasShared(federationOptions);
  const getEntryPath = () => (typeof entryPath === 'function' ? entryPath() : entryPath);
  let devEntryPath = '';
  let entryFiles: string[] = [];
  let htmlFilePath: string | undefined;
  let _command: MfCommand;
  let emitFileId: string;
  let pendingSharesEmitId: string | undefined;
  let viteConfig: ViteConfig;
  let devServer: DevServer | undefined;
  // Producer remotes are consumed via federation entry URLs, not their index.html.
  // Skip only the broad dev HTML fallback — not isHydrationEntryFallback, which
  // SSR producer apps without index.html still need when hostInitInjectLocation is 'entry'.
  let skipHtmlDevFallback = forceClientInjected ?? false;
  let clientInjected = false;
  let emittedFileName: string | undefined;
  let skipTransformIds = new Set<string>();
  let injectedTransformIds = new Set<string>();
  const virtualEntryCode = new Map<string, string>();
  const ignoredHtmlScriptSources = new Set<string>();
  let bootstrapDir = '';
  // Vite bundledDev remote: remoteEntry is a bundle input whose generated
  // code is served at the configured filename once the first bundle exists.
  let isBundledDevRemote = false;
  let bundledDevRemoteEntryCode: Promise<string | undefined> | undefined;
  let resolveBundledDevRemoteEntryCode: ((code: string | undefined) => void) | undefined;

  function isBuildCommand() {
    return _command === 'build' || viteConfig?.command === 'build';
  }

  // One plugin instance can serve several environments, and `viteConfig` is then
  // the last one resolved: ask the hook's own environment whether it builds for a server.
  const isSsrBuild = (ctx: HookContext) => isServerBuildContext(ctx, viteConfig);

  function isLoadedFirstClientBuildFor(shareStrategy: ShareStrategy | undefined, isSsr: boolean) {
    return !isSsr && shareStrategy === 'loaded-first';
  }

  function skipSvelteKitSsrBuild(ctx: HookContext) {
    return isBuildCommand() && isSsrBuild(ctx) && hasPackageDependency('@sveltejs/kit');
  }

  function isSvelteKitServerModule(id: string) {
    return (
      hasPackageDependency('@sveltejs/kit') &&
      (id.includes('.svelte-kit/generated/') || id.includes('/@sveltejs/kit/src/runtime/server/'))
    );
  }

  function hasEntryBootstrapParam(id: string) {
    return id.includes(ENTRY_BOOTSTRAP_PARAM);
  }

  // Other pages of a multi-page app have their own entries. With entry injection
  // the app is a dynamic import of the entry in the page.
  function collectPageHostInitPreloads(bundle: Rollup.OutputBundle, html: string) {
    // The import map of `build.chunkImportMap` names every chunk, not only those of the page.
    const page = html.replace(/<script\b[^>]*\btype="importmap"[^>]*>.*?<\/script>/gs, '');
    const pageChunks = Array.from(getChunksByFileName(bundle).values()).filter((chunk) =>
      page.includes(chunk.fileName)
    );

    return collectHostInitPreloads(
      bundle,
      (chunk) =>
        pageChunks.includes(chunk) ||
        (hasEntryBootstrapParam(chunk.facadeModuleId ?? '') &&
          pageChunks.some(({ dynamicImports }) => dynamicImports.includes(chunk.fileName)))
    );
  }

  function rewriteSvelteKitInlineStart(html: string, initPath: string) {
    return html.replace(/<script>([\s\S]*?)<\/script>/gi, (scriptTag, body) => {
      if (!body.includes('kit.start(app, element);') || !body.includes('Promise.all([')) {
        return scriptTag;
      }
      // generateBundle and closeBundle both patch SvelteKit HTML; skip re-wrap.
      if (body.includes('initHost')) {
        return scriptTag;
      }

      const blockStart = body.indexOf('{');
      const blockEnd = body.lastIndexOf('}');
      if (blockStart === -1 || blockEnd <= blockStart) return scriptTag;

      const wrapped =
        body.slice(0, blockStart + 1) +
        `
const __mfCurrentScript = document.currentScript;
(async () => {
  await import(${JSON.stringify(initPath)}).then(({ initHost }) => initHost());
` +
        body
          .slice(blockStart + 1, blockEnd)
          .replaceAll('document.currentScript', '__mfCurrentScript') +
        `
})();
` +
        body.slice(blockEnd);

      return `<script>${wrapped}</script>`;
    });
  }

  function walkFiles(dir: string, predicate: (fileName: string) => boolean): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) return walkFiles(entryPath, predicate);
      return entry.isFile() && predicate(entry.name) ? [entryPath] : [];
    });
  }

  function walkHtmlFiles(dir: string): string[] {
    return walkFiles(dir, (fileName) => fileName.endsWith('.html'));
  }

  function patchSvelteKitStaticHtml() {
    const buildDir = path.resolve(viteConfig.root, 'build');
    let initFile = emittedFileName ? path.resolve(buildDir, emittedFileName) : undefined;
    if (!initFile || !fs.existsSync(initFile)) {
      initFile = walkFiles(buildDir, (fileName) => fileName.endsWith('.js')).find((file) => {
        const code = fs.readFileSync(file, 'utf-8');
        return code.includes('hostInitPromise') && code.includes('initHost');
      });
    }
    if (!initFile) return false;
    let patched = false;
    for (const htmlFile of walkHtmlFiles(buildDir)) {
      const html = fs.readFileSync(htmlFile, 'utf-8');
      const rewritten = rewriteSvelteKitInlineStart(html, toRelativeImport(htmlFile, initFile));
      if (rewritten !== html) {
        fs.writeFileSync(htmlFile, rewritten);
        patched = true;
      }
    }
    return patched;
  }

  // Absolute or root-relative module-type remote entry URLs that are safe to warm before host
  // init runs. Used both by the bootstrap's runtime prefetch and as HTML
  // modulepreload hints, so the fetch starts at HTML parse time instead of
  // after the bootstrap script downloads and evaluates.
  function getRemoteEntryPreloadUrls(isSsr = false, manifests = false): string[] {
    const normalizedOptions = federationOptions;
    const isLoadedFirstClientBuild = isLoadedFirstClientBuildFor(
      normalizedOptions.shareStrategy,
      isSsr
    );
    if (normalizedOptions.shareStrategy === 'loaded-first' && !isLoadedFirstClientBuild) return [];
    // Warm remote-entry URLs from registered remotes (keys), not imported
    // modules. Config registration must not loadRemote("."), but the entry
    // still needs to download for version-first share negotiation.
    const remoteSources = isLoadedFirstClientBuild
      ? Array.from(getPreloadRemotes(normalizedOptions))
      : Object.keys(getUsedRemotesMap(normalizedOptions));
    return Array.from(
      new Set(
        remoteSources.flatMap((remote) => {
          const { registration } = getRuntimeRemote(remote, federationOptions);

          return registration &&
            /^(?:https?:)?\//.test(registration.entry) &&
            (/\.json(?:[?#]|$)/i.test(registration.entry)
              ? manifests
              : !manifests && (registration.type === 'module' || registration.type === 'esm'))
            ? [registration.entry]
            : [];
        })
      )
    );
  }

  const stripBase = (src: string) => {
    const base = viteConfig.base.replace(/\/$/, '');
    return base && src.startsWith(base + '/') ? src.slice(base.length) : src;
  };
  const getDevInitSrc = () => sanitizeDevEntryPath(stripBase(devEntryPath));

  /** The init and entry URLs of a dev HTML proxy, which nests one proxy per federation instance. */
  function parseDevHtmlProxy(src: string) {
    const id = normalizeDevHtmlProxyId(src);
    if (!id.startsWith(DEV_HTML_PROXY_PREFIX)) return;
    const params = new URLSearchParams(id.slice(DEV_HTML_PROXY_PREFIX.length));
    const init = params.get('init');
    const entry = params.get('entry');
    return init && entry ? { init, entry } : undefined;
  }

  // Share usage is discovered while Vite transforms the entry graph. The dev
  // host init reads that usage when it serves the local shared import map, so a
  // cold browser must not reach it before the entry's source modules are
  // transformed (#1317). Walk the entry graph and await each source transform.
  async function warmupDevEntryGraph(entryUrl: string) {
    const server = devServer;
    if (!server || !hasShared(federationOptions)) return;

    const seen = new Set<string>();
    // Optimized deps must not be transformed here: on Vite 5 their load waits
    // for the optimizer, which waits for this very request to finish crawling.
    const cacheDir = normalizePathForImport(server.config?.cacheDir ?? '').replace(/\/$/, '') + '/';
    let proxy: ReturnType<typeof parseDevHtmlProxy>;
    while ((proxy = parseDevHtmlProxy(entryUrl))) entryUrl = proxy.entry;
    const visit = async (url: string): Promise<void> => {
      if (seen.has(url)) return;
      seen.add(url);
      try {
        await server.transformRequest(url);
      } catch {
        return;
      }
      const mod = await server.moduleGraph.getModuleByUrl(url);
      const deps = [...(mod?.importedModules ?? [])].filter((dep) => {
        if (!dep.file || dep.type !== 'js' || !path.isAbsolute(dep.file)) return false;
        const file = normalizePathForImport(dep.file);
        return !file.includes('/node_modules/') && !file.startsWith(cacheDir);
      });
      await Promise.all(deps.map((dep) => visit(dep.url)));
    };
    await visit(entryUrl).catch(() => {});
  }

  function getBootstrapSource(
    initSrc: string,
    entrySrc: string,
    useSystemImportFallback = false,
    options?: {
      skipRemotePreload?: boolean;
      pendingSharesSrc?: string;
      isBundled?: boolean;
      isSsr?: boolean;
    }
  ) {
    const isSsr = options?.isSsr ?? false;
    const importHelper = useSystemImportFallback
      ? `const __mfImport = (src) =>
  globalThis.System && typeof globalThis.System.import === 'function'
    ? globalThis.System.import(src)
    : import(src);
`
      : '';
    const importExpression = (src: string) =>
      useSystemImportFallback
        ? `__mfImport(${JSON.stringify(src)})`
        : `import(${JSON.stringify(src)})`;
    // Vite resolves literal dynamic imports during transform. An encoded virtual
    // module URL is already browser-resolvable through Vite's dev server, but
    // it is not resolvable relative to this in-memory proxy module. Preserve it
    // for the browser instead of asking Vite to resolve it a second time.
    // Under Vite bundledDev the bundler resolves it (e.g. a nested html proxy
    // from a second federation instance) and there is no runtime /@id/ URL.
    const isEncodedVirtualEntry =
      !options?.isBundled && entrySrc.startsWith(VITE_ENCODED_NULL_BYTE_PREFIX);
    const entryImportDeclaration = isEncodedVirtualEntry
      ? `const __mfEntryUrl = ${JSON.stringify(entrySrc)};
`
      : '';
    const entryImportExpression = isEncodedVirtualEntry
      ? 'import(/* @vite-ignore */ __mfEntryUrl)'
      : importExpression(entrySrc);

    const normalizedOptions = federationOptions;
    const isLoadedFirstClientBuild = isLoadedFirstClientBuildFor(
      normalizedOptions.shareStrategy,
      isSsr
    );

    // `version-first` eagerly loads every used remote, while `loaded-first`
    // normally defers loading until an export is read. A static ESM import is
    // different: its namespace must be ready before the importing entry is
    // evaluated. Preload only those statically imported remotes in the client
    // production host bootstrap so dynamic-only remotes remain on-demand.
    const shouldPreloadRemotes =
      !options?.skipRemotePreload &&
      (normalizedOptions.shareStrategy !== 'loaded-first' || isLoadedFirstClientBuild);

    const remoteSources = isLoadedFirstClientBuild
      ? Array.from(getPreloadRemotes(normalizedOptions))
      : Object.entries(getUsedRemotesMap(normalizedOptions))
          .flatMap(([, remotes]) => Array.from(remotes))
          .filter((remote) => !isDynamicOnlyRemote(remote, federationOptions));

    // Preload actually imported modules only. A configured remote alias is
    // registered for initializeSharing, but does not imply a root (`.`) expose.
    // Failures remain non-blocking for version-first through Promise.allSettled.
    const aliasCounts = new Map<string, number>();
    const preloads = shouldPreloadRemotes
      ? remoteSources.sort().map((remote) => {
          const { id, registration } = getRuntimeRemote(remote, federationOptions);
          if (isLoadedFirstClientBuild && registration) {
            const { alias } = registration;
            aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1);
          }
          return { remote, id, registration };
        })
      : [];
    const helpers = new Map<string, string>();
    const definitions: string[] = [];
    const remotePreloads = preloads
      .map(({ remote, id, registration }) => {
        // Share the code, but still pass a fresh registration for each static import.
        if (registration && (aliasCounts.get(registration.alias) ?? 0) > 1) {
          const { alias, name } = registration;
          if (!helpers.has(alias)) {
            const helper = `__mfLoad${helpers.size}`;
            helpers.set(alias, helper);
            definitions.push(
              `const ${helper} = path => __mfPreloadRemote(${JSON.stringify(name)} + path, ${JSON.stringify(alias)} + path, ${JSON.stringify(registration)});\n  `
            );
          }
          return `${helpers.get(alias)}(${JSON.stringify(remote.slice(alias.length))})`;
        }
        const args = [id, remote, isLoadedFirstClientBuild && registration].filter(Boolean);
        return `__mfPreloadRemote(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;
      })
      .join(',');

    // Ordinary remote entry fetches are independent of host init, but loadRemote() only
    // runs after `await initHost()` finishes its shared preloads, so remote
    // entries otherwise queue behind every shared chunk (staircase waterfall).
    // Warm the module-type entry URLs up front: the browser dedupes the
    // later loadRemote() import of the same URL against the in-flight request.
    const remoteEntryPrefetchUrls = shouldPreloadRemotes ? getRemoteEntryPreloadUrls(isSsr) : [];
    const remoteEntryPrefetchBlock =
      remoteEntryPrefetchUrls.length > 0
        ? `const __mfRemoteEntryPrefetchUrls = ${JSON.stringify(remoteEntryPrefetchUrls)};
for (const __mfRemoteEntryPrefetchUrl of __mfRemoteEntryPrefetchUrls) {
  import(/* @vite-ignore */ __mfRemoteEntryPrefetchUrl).catch(() => {});
}
`
        : '';
    // A manifest remote's entry URL is only known from the manifest, which the runtime reads after
    // host init. Read it here and hand the response over, so it is still requested once. A runtime
    // plugin can rewrite the request, and a providing host must not evaluate remotes yet (see below).
    const manifestPrefetchUrls =
      shouldPreloadRemotes &&
      isBuildCommand() &&
      !isSsr &&
      !normalizedOptions.experiments.provideExternalRuntime &&
      !filterRuntimePluginsForTarget(
        normalizedOptions.runtimePlugins,
        SSR_ONLY_RUNTIME_PLUGINS,
        false
      ).length
        ? getRemoteEntryPreloadUrls(isSsr, true)
        : [];
    // Exposes the host imports statically load right after init, so request their files as well.
    const staticExposes = remoteSources.flatMap((remote) => {
      const { registration } = getRuntimeRemote(remote, federationOptions);
      return registration && manifestPrefetchUrls.includes(registration.entry)
        ? registration.entry + remote.slice(registration.alias.length)
        : [];
    });
    // The runtime adds an expose's stylesheets itself, without CORS, but skips a file when any link
    // has its exact href. A CSS hint therefore needs the same mode and a differently written href.
    const manifestPrefetchBlock = manifestPrefetchUrls.length
      ? `for (const url of ${JSON.stringify(manifestPrefetchUrls)}) {
  const request = fetch(url).catch(() => {});
  (__mfModuleCache.manifestRequests ||= {})[url] = request;
  request.then((response) => response.clone().json()).then(({ metaData: { publicPath, remoteEntry }, exposes = [] }) => {
    if (typeof publicPath !== "string" || remoteEntry.type !== "module" || remoteEntry.path) return;
    const base = publicPath === "auto" ? url.replace(/[^/]*([?#].*)?$/, "") : publicPath;
    const preloaded = new Set();
    for (const { path, assets: { js, css } } of exposes)
      if (${JSON.stringify(staticExposes)}.includes(url + path.slice(1)))
        for (const file of [...js.sync, ...css.sync]) {
          if (preloaded.has(file)) continue;
          preloaded.add(file);
          document.head.append(Object.assign(document.createElement("link"), file.endsWith(".css") ? { rel: "preload", as: "style", href: base + "./" + file } : { rel: "modulepreload", crossOrigin: "", href: base + file }));
        }
    // The entry imports the runtime chunk. Requesting it here saves a round trip.
    const runtime = exposes[0]?.assets.js.sync.find((file) => file.includes("mf-runtime"));
    if (runtime) import(/* @vite-ignore */ base + runtime).catch(() => {});
    return import(/* @vite-ignore */ base + remoteEntry.name);
  }).catch(() => {});
}`
      : '';
    // import() also evaluates the remote. An external-runtime remote can read
    // its provider at module scope, so a providing host must finish initHost()
    // before warming entries. Awaiting the hostInit module alone is not enough:
    // it can publish the provider from an asynchronously imported container.
    const deferredRemoteEntryPrefetchBlock = normalizedOptions.experiments.provideExternalRuntime
      ? remoteEntryPrefetchBlock
      : '';

    const sharedPreloadSources =
      _command === 'serve' && waitsForInit && isRemoteOnlyContainer(normalizedOptions)
        ? Array.from(getUsedShares(federationOptions))
            .filter((pkg) => !pkg.endsWith('/'))
            .filter((pkg) => {
              const shareItem = getNormalizeShareItem(pkg, federationOptions);
              const isExplicitShare = Object.hasOwn(federationOptions.shared, pkg);
              return (
                shareItem?.shareConfig.singleton === true &&
                shareItem?.shareConfig.import !== false &&
                !shareItem?.shareConfig.treeShaking &&
                (isExplicitShare ||
                  typeof shareItem?.shareConfig.import === 'string' ||
                  Boolean(getProjectResolvedImportPath(pkg)))
              );
            })
            .map((pkg) => getLoadShareModulePath(pkg, federationOptions))
        : [];
    // Under Vite bundledDev there are no /@id/ URLs: the bundler must see the imports.
    const sharedPreloadBlock =
      sharedPreloadSources.length === 0
        ? ''
        : options?.isBundled
          ? `
  await Promise.all([${sharedPreloadSources
    .map((src) => `[${JSON.stringify(src)}, import(${JSON.stringify(src)})]`)
    .join(
      ', '
    )}].map(([src, load]) => load.catch((err) => console.warn("[module-federation] shared preload failed:", src, err))));`
          : `
  const __mfSharedPreloadUrls = ${JSON.stringify(sharedPreloadSources.map((src) => viteConfig.base + toViteEncodedId(src).slice(1)))};
  await Promise.all(__mfSharedPreloadUrls.map((src) => import(/* @vite-ignore */ src).catch((err) => console.warn("[module-federation] shared preload failed:", src, err))));`;
    const remoteCachePrefix = getRuntimeRemoteCachePrefix(federationOptions);
    const preloadRegistrationParameter = isLoadedFirstClientBuild ? ', registration' : '';
    const preloadRegistrationBlock = isLoadedFirstClientBuild
      ? `if (registration && typeof runtime.registerRemotes === "function") {
      runtime.registerRemotes([registration]);
    }`
      : '';

    const preloadBlock = remotePreloads
      ? `
  const runtime = await initHost();
  ${deferredRemoteEntryPrefetchBlock}
  const __mfPreloadRemote = (runtimeRemote, remote${preloadRegistrationParameter}) => {
    ${preloadRegistrationBlock}
    const remoteCacheKey = ${JSON.stringify(remoteCachePrefix)} + remote;
    const pendingKey = "__mf_pending__" + remoteCacheKey;
    if (!__mfModuleCache.remote[pendingKey]) {
      __mfModuleCache.remote[pendingKey] = runtime.loadRemote(runtimeRemote)
        .then((mod) => {
          __mfModuleCache.remote[remoteCacheKey] = mod;
          delete __mfModuleCache.remote[pendingKey];
          return mod;
        })
        .catch((error) => {
          delete __mfModuleCache.remote[pendingKey];
          throw error;
        });
    }
    return __mfModuleCache.remote[pendingKey];
  };
  ${definitions.join('')}const __mfRemotePreloads = [${remotePreloads}];
  await ${isLoadedFirstClientBuild ? 'Promise.all' : 'Promise.allSettled'}(__mfRemotePreloads);`
      : `await initHost();\n${deferredRemoteEntryPrefetchBlock}`;

    // The hostInit chunk's top-level await may be lowered to an emulated
    // `__tla` promise (e.g. by vite-plugin-top-level-await, or any build target
    // below es2022). Under that lowering the dynamic import resolves after the
    // module's *synchronous* evaluation — before its async init assigns
    // `initHost` — so destructuring `initHost` immediately races the init and
    // reads `undefined` in engines that settle the import microtask first
    // (notably Safari/JavaScriptCore; V8 happens to win the race). Await the
    // module's exported `__tla` promise before reading `initHost`. No-op under
    // native TLA, where `__tla` is undefined.
    // After initHost, also await any pending share loads queued by loadShare
    // modules during init(). When init() seeds the cache with the loadShare
    // module's _exports (getters returning undefined), the loadShare module
    // defers real value assignment to an initPromise.then() + ESM import
    // callback. Those promises are tracked in __mfModuleCache.pendingShareLoads
    // so the bootstrap can await them before importing the entry, preventing
    // a race where the entry renders before the ESM import resolves.
    const pendingShareLoadsAwait = `
  if (__mfModuleCache.pendingShareLoads) {
    await Promise.all(__mfModuleCache.pendingShareLoads);
  }
  const __mfReactServerModuleCache = globalThis[${JSON.stringify(getModuleCacheGlobalKey(['react-server']))}];
  if (__mfReactServerModuleCache?.pendingShareLoads) {
    await Promise.all(__mfReactServerModuleCache.pendingShareLoads);
  }`;

    // Still-unseeded share wrappers are evaluated after the remote preloads and before the pendingShareLoads
    // barrier, from a virtual module of their own so hostInit stays free of wrapper references.
    const pendingSharesBlock =
      needsPendingShares && isBuildCommand()
        ? `
  const __mfPendingShares = await ${importExpression(options?.pendingSharesSrc ?? getPendingSharesPath(federationOptions))}.catch(() => undefined);
  if (__mfPendingShares && typeof __mfPendingShares.preloadPendingShares === "function") await __mfPendingShares.preloadPendingShares();`
        : '';

    const importCode = `
(async () => {
  const __mfHostInit = await ${importExpression(initSrc)};
  await __mfHostInit.__tla;
  const { initHost } = __mfHostInit;
  ${preloadBlock}${pendingSharesBlock}${sharedPreloadBlock}${pendingShareLoadsAwait}
})().then(() => ${entryImportExpression});
`;

    return [
      getRuntimeModuleCacheBootstrapCode(),
      importHelper,
      entryImportDeclaration,
      deferredRemoteEntryPrefetchBlock ? '' : remoteEntryPrefetchBlock,
      manifestPrefetchBlock,
      importCode,
    ].join('\n');
  }

  function getSystemBootstrapSource(
    initSrc: string,
    entrySrc: string,
    pendingSharesSrc: string | undefined,
    isSsr: boolean
  ) {
    return getBootstrapSource(initSrc, entrySrc, true, { pendingSharesSrc, isSsr });
  }

  function injectHtml() {
    return inject === 'html' && (htmlFilePath || hasPackageDependency('@sveltejs/kit'));
  }

  function injectEntry() {
    if (inject === 'html' && hasPackageDependency('@sveltejs/kit')) return false;
    return inject === 'entry' || !htmlFilePath;
  }

  function normalizeDevHtmlProxyId(id: string) {
    return decodeViteId(id).replace(/^\0/, '');
  }

  function normalizeModuleId(id: string) {
    return normalizePathForImport(id.split('?')[0]);
  }

  function isReactRouterClientEntry(id: string) {
    const normalized = normalizeModuleId(decodeViteId(id).replace(/^\0+/, ''));
    return /(?:^|\/)entry\.client\.(?:[cm]?[jt]sx?)$/.test(normalized);
  }

  function resolveProjectId(id: string) {
    if (id.startsWith('\0') || id.startsWith('virtual:')) return normalizeModuleId(id);
    return normalizeModuleId(path.isAbsolute(id) ? id : path.resolve(viteConfig.root, id));
  }

  function isFederationInternalVirtualId(id: string) {
    const normalized = decodeViteId(id).replace(/^\0+/, '');
    return (
      normalized.includes('virtual:mf:') ||
      normalized.startsWith('virtual:mf-') ||
      /__(?:loadShare|prebuild|loadRemote)__/.test(normalized)
    );
  }

  function isWorkspaceSourceId(id: string) {
    const decoded = decodeViteId(id);
    const normalized = normalizeModuleId(decoded);
    if (normalized.startsWith('\0') || normalized.startsWith('virtual:')) return false;

    const filePath = stripQueryAndHash(normalized);
    // /@fs/ is Vite's own marker for "this id is a real filesystem path", so unlike
    // the branch below it needs no existsSync check — a virtual/framework id would
    // never carry this prefix in the first place.
    if (filePath.startsWith('/@fs/')) return true;
    if (!path.isAbsolute(filePath)) return false;

    const root = normalizePathForImport(path.resolve(viteConfig.root));
    const absolutePath = normalizePathForImport(path.resolve(filePath));
    const relativePath = normalizePathForImport(path.relative(root, absolutePath));
    const isOutsideRoot =
      relativePath === '..' || relativePath.startsWith('../') || path.isAbsolute(relativePath);

    // Vite transform IDs for workspace imports are absolute paths. Only classify
    // existing files outside the app root so virtual/framework IDs remain eligible
    // for the SSR hydration fallback.
    return isOutsideRoot && fs.existsSync(absolutePath);
  }

  function addEntryFile(file: string) {
    const normalized = normalizeModuleId(file);
    if (!entryFiles.includes(normalized)) entryFiles.push(normalized);
  }

  function addHtmlScriptEntries(htmlPath: string) {
    if (!fs.existsSync(htmlPath)) return;
    const htmlContent = fs.readFileSync(htmlPath, 'utf-8');
    const scriptRegex =
      /<script\b(?=[^>]*\btype=["']module["'])(?=[^>]*\bsrc=["']([^"']+)["'])[^>]*>/gi;
    let match: RegExpExecArray | null;

    while ((match = scriptRegex.exec(htmlContent)) !== null) {
      if (/\svite-ignore(?:\s|=|\/?>)/i.test(match[0])) {
        ignoredHtmlScriptSources.add(match[1]);
        continue;
      }
      const scriptSrc = stripQueryAndHash(match[1]);
      if (/^(?:[a-z]+:)?\/\//i.test(scriptSrc)) continue;
      addEntryFile(scriptSrc);
      const scriptPath = scriptSrc.startsWith('/')
        ? path.resolve(viteConfig.root, scriptSrc.slice(1))
        : path.resolve(path.dirname(htmlPath), scriptSrc);
      addEntryFile(scriptPath);
    }
  }

  function addEntryRemoteImports(entrySrc: string) {
    if (/^(?:[a-z]+:)?\/\//i.test(entrySrc)) return;
    const file = path.resolve(viteConfig.root, stripQueryAndHash(entrySrc).replace(/^\//, ''));
    if (!fs.existsSync(file)) return;
    const code = fs.readFileSync(file, 'utf-8');
    for (const source of findModuleImportSources(code)) {
      const remote = findRemoteName(source, Object.keys(federationOptions.remotes));
      if (remote) {
        addUsedRemote(remote, source, federationOptions);
      }
    }
  }

  return [
    {
      name: 'add-entry',
      apply: 'serve',
      config(_config, { command }) {
        _command = command;
      },
      configResolved(config) {
        viteConfig = config;
        const resolvedEntryPath = getEntryPath();
        if (resolvedEntryPath.startsWith('virtual:mf')) {
          // The HTML proxy bypasses Vite's import analysis. Match the resolved
          // host init URL used by loadRemote so browsers reuse the same module.
          const entryUrl = waitsForInit
            ? toViteEncodedId(resolvedEntryPath)
            : VITE_ID_PREFIX + resolvedEntryPath;
          devEntryPath = config.base + entryUrl.slice(1);
        } else {
          // Convert absolute filesystem path to root-relative URL path.
          // On Windows, naive drive-letter stripping leaves the full directory
          // tree in the URL (e.g. /Repositories/.../node_modules/...) causing 404s.
          // Instead, compute the path relative to Vite's project root.
          const normalized = normalizePathForImport(resolvedEntryPath);
          const root = normalizePathForImport(config.root).replace(/\/$/, '');
          const relativePath = normalized.startsWith(root + '/')
            ? normalized.slice(root.length)
            : '/' + normalized.replace(/^[A-Za-z]:[\\/]/, '');
          devEntryPath = config.base + relativePath.replace(/^\//, '');
        }
        skipTransformIds = new Set(skipTransformFor.map(resolveProjectId));
        isBundledDevRemote =
          config.command === 'serve' &&
          entryName === 'remoteEntry' &&
          isRemoteContainer(federationOptions) &&
          config.environments?.client?.isBundled === true;
        if (isBundledDevRemote) {
          bundledDevRemoteEntryCode = new Promise((resolve) => {
            resolveBundledDevRemoteEntryCode = resolve;
          });
        }
      },
      configureServer(server) {
        devServer = server;
        const getDevBootstrapSource = bindContainerScope(getBootstrapSource);
        server.middlewares.use((req, res, next) => {
          const rawUrl = req.url?.split('#')[0] ?? '';
          const proxy = parseDevHtmlProxy(stripBase(rawUrl));
          // Only the instance that is initialized knows which remotes to preload.
          if (proxy?.init === getDevInitSrc()) {
            const withBase = (src: string) => viteConfig.base + src.replace(/^\//, '');
            const source = getDevBootstrapSource(withBase(proxy.init), withBase(proxy.entry));
            warmupDevEntryGraph(proxy.entry).finally(() => {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/javascript');
              res.end(source);
            });
            return;
          }
          if (!fileName) {
            next();
            return;
          }
          const devFileName = resolveHashPlaceholderFileName(fileName);
          if (devFileName !== fileName && isDevFileRequest(req.url, viteConfig.base, devFileName)) {
            req.url = req.url.replace(devFileName, fileName);
          }
          if (isBundledDevRemote) {
            renameBundledDevRuntime(req, res, federationOptions.name);
          }
          if (isDevFileRequest(req.url, viteConfig.base, fileName)) {
            if (isBundledDevRemote) {
              // The facade imports the generated chunk, which Vite serves from
              // memory only once the initial bundle is stored.
              const bundledDev = (
                server.environments?.client as
                  | { bundledDev?: { waitForInitialBuildFinish?(): Promise<void> } }
                  | undefined
              )?.bundledDev;
              void Promise.all([
                bundledDevRemoteEntryCode,
                bundledDev?.waitForInitialBuildFinish?.(),
              ]).then(([code]) => {
                if (code === undefined) return next();
                res.setHeader('Content-Type', 'text/javascript');
                res.setHeader('Cache-Control', 'no-cache');
                res.end(code);
              }, next);
              return;
            }
            req.url = devEntryPath;
            req.headers['sec-fetch-dest'] = 'script';
            // Vite only serves modules to GET; Node still omits the body for HEAD.
            if (req.method === 'HEAD') req.method = 'GET';
          }
          next();
        });
      },
      transformIndexHtml: {
        // Run before Vite's devHtmlHook so we see the original HTML.
        // devHtmlHook converts inline <script type="module"> tags into
        // external proxy modules; if we ran after it, rewriteEntryScripts
        // would mistakenly rewrite those proxied inline scripts too (#571).
        order: 'pre',
        handler(c) {
          const shouldWrapEntryHtml = _command === 'serve' && inject === 'entry' && waitsForInit;
          if (!injectHtml() && !shouldWrapEntryHtml) return;
          clientInjected = true;
          // Normalize all paths to root-relative (without base) before storing
          // in query params. devHtmlHook runs after pre hooks and prepends base
          // to script src attributes automatically, and Vite's server-side import
          // resolver also handles base — so query params must be base-free.
          // Note: originalSrc may or may not include the base depending on the
          // user's HTML (#590), so we normalize both directions uniformly.
          const createProxySrc = (init: string, entry: string) =>
            toViteEncodedId(`${DEV_HTML_PROXY_PREFIX}${new URLSearchParams({ init, entry })}`);
          const wrapEntrySrc = (originalSrc: string): string => {
            // Go inside the proxy of an earlier instance, which has to initialize first.
            const outer = parseDevHtmlProxy(originalSrc);
            if (outer) return createProxySrc(outer.init, wrapEntrySrc(outer.entry));
            const entrySrc = stripBase(originalSrc);
            addEntryRemoteImports(entrySrc);
            // `virtual:` is a Vite plugin identifier, not a browser-supported
            // URL scheme. The bootstrap runs in the browser, so route virtual
            // entries through Vite's encoded module URL before dynamic import.
            const resolvedEntrySrc = entrySrc.startsWith('virtual:')
              ? toViteEncodedId(entrySrc)
              : entrySrc;
            return createProxySrc(getDevInitSrc(), sanitizeDevEntryPath(resolvedEntrySrc));
          };
          const html = rewriteEntryScripts(c, wrapEntrySrc);
          return injectHostInitPreloads(
            html === c ? injectEntryScript(c, stripBase(devEntryPath)) : html,
            {
              hostInit: [],
              remoteEntries: [],
              remoteManifests: waitsForInit ? getRemoteEntryPreloadUrls(false, true) : [],
            },
            (fileName) => fileName
          );
        },
      },
      resolveId: {
        cache: true,
        handler(id) {
          const normalizedId = normalizeDevHtmlProxyId(id);
          if (normalizedId.startsWith(DEV_HTML_PROXY_PREFIX)) {
            return id;
          }
        },
      },
      load: {
        cache: true,
        handler(id) {
          const proxy = parseDevHtmlProxy(id);
          if (proxy?.init !== getDevInitSrc()) return;
          const source = getBootstrapSource(proxy.init, proxy.entry, false, {
            isBundled: this.environment?.config?.isBundled === true,
          });
          return warmupDevEntryGraph(proxy.entry).then(() => source);
        },
      },
      transform: {
        cache: true,
        handler(code, id) {
          if (id.includes('node_modules') || inject !== 'html' || htmlFilePath) {
            return;
          }

          if (id.includes('.svelte-kit') && id.includes('internal.js')) {
            return code.replace(
              /<head>/g,
              '<head><script type=\\"module\\" src=\\"' +
                sanitizeDevEntryPath(devEntryPath) +
                '\\"></script>'
            );
          }
        },
      },
    },
    {
      name: 'add-entry',
      enforce: 'post',
      // In Vite 8 multi-environment setups (e.g. TanStack Start via Vinxi),
      // each environment has its own plugin pipeline. Without applyToEnvironment,
      // this plugin only runs in the default environment and the transform hook
      // never fires for modules in the client or ssr environments. Returning
      // true makes this plugin active in all environments so the transform (and
      // therefore bootstrap injection) fires wherever the client entry is processed.
      applyToEnvironment() {
        return true;
      },
      config(config) {
        patchHashEntryFileNames(config, entryName, fileName);
      },
      configResolved(config) {
        viteConfig = config;
        skipTransformIds = new Set(skipTransformFor.map(resolveProjectId));

        // configResolved has no environment context, so combine every client environment's input.
        const clientEnvironmentInputs: string[] = [];
        for (const environment of Object.values(config.environments ?? {})) {
          if (environment.consumer !== 'client') continue;
          const input = getBuildInput(environment);
          if (!input) {
            htmlFilePath ??= path.resolve(config.root, 'index.html');
            continue;
          }
          if (typeof input === 'string') clientEnvironmentInputs.push(input);
          else if (Array.isArray(input)) clientEnvironmentInputs.push(...input);
          else clientEnvironmentInputs.push(...Object.values(input));
        }
        const inputOptions =
          clientEnvironmentInputs.length > 0 ? clientEnvironmentInputs : getBuildInput(config);

        if (!inputOptions) {
          htmlFilePath = path.resolve(config.root, 'index.html');
        } else if (typeof inputOptions === 'string') {
          entryFiles = [resolveProjectId(inputOptions)];
        } else if (Array.isArray(inputOptions)) {
          entryFiles = inputOptions
            // React Router framework mode exposes route modules as bundler
            // inputs so it can preserve their exports. They are code-split
            // routes, not browser bootstrap entries, and wrapping them leaks
            // server-only route code into client requests (#976).
            .filter((input) => !isReactRouterClientRouteInput(String(input)))
            .map(resolveProjectId);
        } else if (typeof inputOptions === 'object') {
          entryFiles = Object.values(inputOptions)
            .filter((input) => !isReactRouterClientRouteInput(String(input)))
            .map((input) => resolveProjectId(String(input)));
        }

        if (entryFiles.length > 0) {
          htmlFilePath = getFirstHtmlEntryFile(entryFiles) ?? htmlFilePath;
        }

        // Build input may be non-HTML and does not determine the page served in dev.
        // Fall back to root index.html so transformIndexHtml can inject host init.
        if (config.command === 'serve' && !htmlFilePath) {
          const rootIndexHtml = path.resolve(config.root, 'index.html');
          if (fs.existsSync(rootIndexHtml)) {
            htmlFilePath = rootIndexHtml;
          }
        }

        if (htmlFilePath) {
          addHtmlScriptEntries(htmlFilePath);
        }
      },
      options(inputOptions) {
        inputOptions = addCacheKeyInput(inputOptions, () => [
          getFederationScopeKey(federationOptions),
          getLocalOwnerId(federationOptions),
          entryFiles,
          !!htmlFilePath && fs.existsSync(htmlFilePath),
        ]);
        if (!isBundledDevRemote || !isClientEnvironment(this)) return inputOptions;
        const input = inputOptions.input;
        if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
          return { ...inputOptions, input: { ...input, [entryName]: getEntryPath() } };
        }
        return {
          ...inputOptions,
          input: [...(input === undefined ? [] : [input].flat()), getEntryPath()],
        };
      },
      buildEnd(error) {
        // A failed bundle has no remoteEntry; let the request fall through.
        if (error && isBundledDevRemote) resolveBundledDevRemoteEntryCode?.(undefined);
      },
      async buildStart() {
        // Inputs aliased by another plugin (TanStack Start's
        // `virtual:tanstack-start-client-entry`) never match the resolved ids
        // seen in transform, so also record what they resolve to (#1413).
        // `\0` ids are only re-importable in dev, through the load hook below.
        if (inject === 'entry' && waitsForInit && isClientEnvironment(this)) {
          for (const entry of [...entryFiles]) {
            if (path.isAbsolute(entry)) continue;
            const resolved = await this.resolve(entry, undefined, { skipSelf: true }).catch(
              () => null
            );
            if (
              resolved &&
              !resolved.external &&
              (_command === 'serve' || !resolved.id.startsWith('\0'))
            ) {
              addEntryFile(resolveProjectId(resolved.id));
            }
          }
        }
        if (_command === 'serve') return;
        if (
          entryName === 'hostInit' &&
          !hasRemotes(federationOptions) &&
          isServerBuildContext(this, viteConfig)
        )
          return;
        if (skipSvelteKitSsrBuild(this)) return;
        // Skip Nitro's "ssr" environment — it reads all emitted entry chunks to
        // detect the SSR request handler, and picks up hostInit / remoteEntry
        // instead of the real framework SSR entry, causing
        // "mod.fetch is not a function". Other SSR environments (e.g. Vinext's
        // RSC environments) must still emit their entry chunks normally.
        const environmentName = getPluginEnvironmentName(this);
        if (environmentName === 'ssr') return;
        // The dedicated SSR remote entry build holds only the published SSR graph.
        if (isDedicatedSsrEnvironment(this, federationOptions)) return;
        const hasHash = fileName?.includes?.('[hash');
        const emitFileOptions: Rollup.EmittedChunk = {
          name: entryName,
          type: 'chunk',
          id: getEntryPath(),
          preserveSignature: 'strict',
        };
        if (!hasHash) {
          emitFileOptions.fileName = fileName;
        }
        emitFileId = this.emitFile(emitFileOptions);
        if (needsPendingShares) {
          // The still-unseeded share wrappers list lives in its own chunk so hostInit stays free of wrapper references.
          pendingSharesEmitId = this.emitFile({
            name: 'pendingShares',
            type: 'chunk',
            id: getPendingSharesPath(federationOptions),
            preserveSignature: 'strict',
          });
        }
        if (htmlFilePath) {
          addHtmlScriptEntries(htmlFilePath);
        }
      },
      generateBundle(_options, bundle) {
        if (isBundledDevRemote && _command === 'serve') {
          const remoteEntryChunk = Object.values(bundle).find(
            (output) =>
              output.type === 'chunk' && output.isEntry && output.facadeModuleId === getEntryPath()
          );
          if (remoteEntryChunk?.type === 'chunk') {
            // Vite >= 8.3 defines the dev runtime in its HTML-injected client
            // instead of a chunk; a host page never loads the remote's HTML.
            const definesRuntime = Object.values(bundle).some(
              (output) => output.type === 'chunk' && output.code.includes('new ViteDevRuntime(')
            );
            const runtimeImport = definesRuntime
              ? ''
              : `import ${JSON.stringify(`${viteConfig.base}bundledDevClient.mjs`)};\n`;
            const code = `${runtimeImport}export { ${remoteEntryChunk.exports.join(', ')} } from ${JSON.stringify(
              `./${remoteEntryChunk.fileName}`
            )};\n`;
            bundledDevRemoteEntryCode = Promise.resolve(code);
            resolveBundledDevRemoteEntryCode?.(code);
          }
          return;
        }
        if (skipSvelteKitSsrBuild(this)) return;
        const isSsr = isSsrBuild(this);
        // Build options are per environment too: React Router enables `build.manifest`
        // in its environments, never at the root. Vite 5 hooks have no environment.
        const buildOptions = this.environment?.config?.build ?? viteConfig.build;
        if (
          entryName === 'remoteEntry' &&
          emitFileId &&
          fileName &&
          !isSsr &&
          _options?.format === 'es' &&
          buildOptions?.modulePreload !== false
        ) {
          // Not this.getFileName(emitFileId): with several federation configs
          // in one build, rolldown dedupes the emitted-chunk refs (all named
          // 'remoteEntry') and every instance would resolve to the last
          // config's file. The configured filename identifies this instance.
          const remoteEntryFile = findRemoteEntryFile(fileName, bundle);
          if (remoteEntryFile) {
            // Rolldown omits hoistTransitiveImports from normalized output options.
            const output = buildOptions?.rollupOptions?.output;
            if (![output].flat().some((config) => config?.hoistTransitiveImports === false)) {
              hoistRemoteEntryImports(bundle, remoteEntryFile);
            }
            appendInitWarmup(
              bundle,
              remoteEntryFile,
              (chunk) => REMOTE_ENTRY_WARMUP_CHUNKS.some((match) => match(chunk.name)),
              isRemoteWarmupExcluded
            );
            if (federationOptions.manifest) {
              markRemoteEntryImportsAsPreloaded(bundle, remoteEntryFile);
            }
          }
        }

        const isExpose = createExposeMatcher(
          Object.values(federationOptions.exposes).map((expose) => expose.import),
          viteConfig.root
        );

        // The app entry is the HTML entry chunk, not any chunk named 'index': Rollup
        // also names a lazy chunk 'index' when its facade module is an `index.tsx`
        // file, and preloading those defeats code splitting. MF's own entry chunks
        // are already marked non-entry by `mf:normalize-entry-chunks`. React Router
        // builds every route module as an entry and preloads each document's own
        // routes, so its route entries are not part of host init. Exposes are entries
        // that only hosts load.
        const isAppEntry = ({ isEntry, facadeModuleId }: Rollup.OutputChunk) => {
          const id = facadeModuleId ?? '';

          return (
            hasEntryBootstrapParam(id) ||
            (isEntry && !isReactRouterClientRouteInput(id) && !isExpose(id))
          );
        };

        // Server-rendered documents have no HTML asset to rewrite. Expose the
        // same targets without a base so their renderer can resolve the URLs.
        const preloads =
          waitsForInit && !isSsr && buildOptions?.modulePreload !== false
            ? {
                hostInit: collectHostInitPreloads(bundle, isAppEntry),
                remoteEntries: getRemoteEntryPreloadUrls(isSsr),
                remoteManifests: getRemoteEntryPreloadUrls(isSsr, true),
              }
            : undefined;

        // Opt in through Vite's own manifest flag: renderers that compute
        // preloads already enable it, other builds get no extra file.
        if (preloads && buildOptions?.manifest) {
          const manifestFileName = '.vite/mf-preload.json';
          const existing = bundle[manifestFileName];
          if (existing?.type === 'asset') {
            // Several federation configs can share one client output. Preserve
            // every config's remote URLs without emitting conflicting assets.
            const previous = JSON.parse(existing.source.toString()) as typeof preloads;
            existing.source = JSON.stringify(
              {
                hostInit: [...new Set([...previous.hostInit, ...preloads.hostInit])],
                remoteEntries: [...new Set([...previous.remoteEntries, ...preloads.remoteEntries])],
                remoteManifests: [
                  ...new Set([...previous.remoteManifests, ...preloads.remoteManifests]),
                ],
              },
              null,
              2
            );
          } else {
            this.emitFile({
              type: 'asset',
              fileName: manifestFileName,
              source: JSON.stringify(preloads, null, 2),
            });
          }
        }
        // Without an HTML entry (React Router, SSR renderers) the hints below
        // never reach the document, so the entry bootstrap warms itself.
        const hasHtmlEntry = Object.keys(bundle).some(
          (name) => name.endsWith('.html') && this.getModuleInfo?.(resolveProjectId(name)) !== null
        );
        if (
          preloads &&
          isBuildCommand() &&
          injectEntry() &&
          !hasHtmlEntry &&
          _options.format === 'es'
        ) {
          const chunks = Object.values(bundle).filter((o) => o.type === 'chunk');
          const stableNamesByFile = readStableNamesByFile(this, bundle);
          for (const app of chunks) {
            if (!app.facadeModuleId || !hasEntryBootstrapParam(app.facadeModuleId)) continue;
            for (const bootstrap of chunks) {
              if (!bootstrap.dynamicImports.includes(app.fileName)) continue;
              appendInitWarmup(
                bundle,
                bootstrap.fileName,
                (chunk) =>
                  chunk === app || HOST_INIT_PRELOAD_CHUNKS.some((match) => match(chunk.name)),
                undefined,
                app.fileName,
                stableNamesByFile
              );
            }
          }
        }
        // Entry injection leaves the HTML script alone, but still adds hints.
        const preloadsEntryHtml = inject === 'entry' && !!preloads;
        if (!injectHtml() && !preloadsEntryHtml) return;
        if (!emitFileId) return;
        // Only HTML entries are in the module graph. An HTML asset another
        // plugin emits is not this app's page and keeps its own scripts (#1609).
        const htmlFileNames = Object.keys(bundle).filter(
          (fileName) =>
            fileName.endsWith('.html') && this.getModuleInfo?.(resolveProjectId(fileName)) !== null
        );
        if (htmlFileNames.length === 0) return;
        const file = this.getFileName(emitFileId);
        emittedFileName = file;
        const pendingSharesFile = pendingSharesEmitId
          ? this.getFileName(pendingSharesEmitId)
          : undefined;
        // Derive bootstrapDir from the emitted hostInit file path.
        // entryFileNames is normalized away by Vite/Rolldown before plugins
        // can read it, so we extract the directory from the actual output path.
        const lastSlash = file.lastIndexOf('/');
        bootstrapDir = lastSlash !== -1 ? file.slice(0, lastSlash + 1) : '';
        // Helper to resolve path with proper renderBuiltUrl handling
        const resolvePath = (builtFileName: string, htmlFileName: string): string => {
          if (!viteConfig.experimental?.renderBuiltUrl) {
            return viteConfig.base + builtFileName;
          }

          const result = viteConfig.experimental.renderBuiltUrl(builtFileName, {
            hostId: htmlFileName,
            hostType: 'html',
            type: 'asset',
            ssr: false,
          });

          // Handle return types
          if (typeof result === 'string') {
            return result;
          }

          if (result && typeof result === 'object') {
            if ('runtime' in result) {
              // Runtime code cannot be used in <script src="">
              mfWarn(
                'renderBuiltUrl returned runtime code for HTML injection. ' +
                  'Runtime code cannot be used in <script src="">. Falling back to base path.'
              );
              return viteConfig.base + builtFileName;
            }
            if (result.relative) {
              return builtFileName;
            }
          }

          // Fallback for undefined or unexpected values
          return viteConfig.base + builtFileName;
        };

        // Strip Vite base before rebasing — paths in HTML include the base
        // prefix (e.g. "/app/static/js/hostInit.js" with base="/app/"),
        // but rebaseImport works against the output directory structure
        // (e.g. "static/js/"), which is relative to the build root.
        const basePrefix = viteConfig.base?.replace(/\/$/, '') ?? '';
        const stripBase = (p: string) =>
          basePrefix && p.startsWith(basePrefix + '/') ? p.slice(basePrefix.length) : p;

        if (!injectHtml()) {
          for (const fileName of htmlFileNames) {
            const htmlAsset = bundle[fileName];
            if (htmlAsset.type === 'chunk') continue;

            const html = htmlAsset.source.toString();
            htmlAsset.source = injectHostInitPreloads(
              html,
              { ...preloads!, hostInit: collectPageHostInitPreloads(bundle, html) },
              (builtFileName) => resolvePath(builtFileName, fileName)
            );
          }
          return;
        }

        let bootstrapIndex = 0;
        let entryBootstraps = entryBootstrapsByConfig.get(viteConfig);
        if (!entryBootstraps)
          entryBootstrapsByConfig.set(viteConfig, (entryBootstraps = new Map()));
        // Process each HTML file
        for (const fileName of htmlFileNames) {
          let htmlAsset = bundle[fileName];
          if (htmlAsset.type === 'chunk') continue;

          let htmlContent = htmlAsset.source.toString() || '';
          const hostInit = collectPageHostInitPreloads(bundle, htmlContent);
          const initPath = resolvePath(file, fileName);
          const scriptRegex =
            /<script\b(?=[^>]*\btype=["']module["'])(?=[^>]*\bsrc=["']([^"']+)["'])[^>]*>\s*<\/script>/gi;
          let rewritten = false;
          htmlContent = htmlContent.replace(scriptRegex, (scriptTag, entrySrc) => {
            if (ignoredHtmlScriptSources.has(entrySrc)) return scriptTag;
            rewritten = true;
            const strippedInit = stripBase(initPath);
            const rebasedInitPath = bootstrapDir
              ? rebaseImport(strippedInit, bootstrapDir)
              : initPath;
            const pendingSharesPath = pendingSharesFile
              ? resolvePath(pendingSharesFile, fileName)
              : undefined;
            const rebasedPendingSharesPath =
              pendingSharesPath && bootstrapDir
                ? rebaseImport(stripBase(pendingSharesPath), bootstrapDir)
                : pendingSharesPath;
            const index = bootstrapIndex++;
            const createBootstrap = (nextSrc: string) => {
              const source = getSystemBootstrapSource(
                rebasedInitPath,
                bootstrapDir ? rebaseImport(stripBase(nextSrc), bootstrapDir) : nextSrc,
                rebasedPendingSharesPath,
                isSsr
              );
              // Content-hash the bootstrap filename so browsers/CDNs invalidate
              // the cache on deploy. Without a hash the file ships as
              // `mf-entry-bootstrap-0.js` and stale caches serve the old
              // bootstrap, breaking app load after a deploy.
              const hash = sha256(source).slice(0, 8);
              return {
                fileName: `${bootstrapDir}mf-entry-bootstrap-${index}-${hash}.js`,
                source,
              };
            };
            // Another federation instance already bootstraps this entry. Its share wrappers serve
            // the app and this instance's shares, so it must initialize first: chain after it.
            const previous = entryBootstraps.get(entrySrc);
            for (const emitted of previous?.fileNames ?? []) delete bundle[emitted];
            const chain: EntryBootstrapChain = {
              entrySrc: previous?.entrySrc ?? entrySrc,
              bootstraps: [...(previous?.bootstraps ?? []), createBootstrap],
              fileNames: [],
            };
            const bootstrapPath = chain.bootstraps.reduceRight((nextSrc, create) => {
              const { fileName, source } = create(nextSrc);
              this.emitFile({ type: 'asset', fileName, source });
              chain.fileNames.push(fileName);
              return viteConfig.base + fileName;
            }, chain.entrySrc);
            entryBootstraps.set(bootstrapPath, chain);
            return scriptTag.replace(entrySrc, bootstrapPath);
          });

          if (!rewritten) {
            const svelteKitHtml = rewriteSvelteKitInlineStart(htmlContent, initPath);
            if (svelteKitHtml !== htmlContent) {
              htmlContent = svelteKitHtml;
            } else {
              const scriptContent = `
          <script type="module" src="${initPath}"></script>
        `;
              htmlContent = htmlContent.replace('<head>', `<head>${scriptContent}`);
              // Vite puts the import map before the first script of the app, but it has no effect
              // when a module, such as hostInit, comes before it.
              if (findChunkImportMap(this, bundle)) {
                htmlContent = htmlContent.replace(
                  /(<head>)(.*?)((?:<script\b[^>]*\btype="importmap"[^>]*>.*?<\/script>\s*)+)/s,
                  '$1$3$2'
                );
              }
            }
          }
          if (preloads) {
            htmlContent = injectHostInitPreloads(
              htmlContent,
              { ...preloads, hostInit },
              (builtFileName) => resolvePath(builtFileName, fileName)
            );
          }
          htmlAsset.source = htmlContent;
        }
      },
      closeBundle() {
        if (
          _command === 'serve' ||
          !hasPackageDependency('@sveltejs/kit') ||
          skipSvelteKitSsrBuild(this)
        ) {
          return;
        }

        let attempts = 0;
        const retry = () => {
          attempts += 1;
          if (!patchSvelteKitStaticHtml() && attempts < 20) setTimeout(retry, 50);
        };
        setTimeout(retry, 0);
      },
      load: {
        filter: { id: new RegExp(escapeRegExp(ENTRY_BOOTSTRAP_PARAM)) },
        handler(id) {
          return virtualEntryCode.get(id);
        },
      },
      transform: {
        cache: true,
        handler(code, id, transformOptions) {
          if (skipSvelteKitSsrBuild(this)) return;
          // The remoteEntry chunk is emitted in buildStart and reached through a
          // dynamic import, so a build never needs the side-effect import in the
          // app entry. Worse, that static import makes Rolldown move the entry
          // module into a shared chunk and leave a re-export facade behind as
          // `remoteEntry.js`: one extra request on a remote's critical path
          // (#1292). Only hostInit still injects.
          if (viteConfig?.command === 'build' && !waitsForInit) return;
          if (isSvelteKitServerModule(id)) return;
          // The re-imported entry is reached only through a dynamic import, so a
          // package `sideEffects: false` would tree-shake its body (#1414).
          const reimported = hasEntryBootstrapParam(id)
            ? { code, map: null, moduleSideEffects: true as const }
            : undefined;
          const projectId = resolveProjectId(id);
          const wrappers = entryWrappersByConfig.get(viteConfig)?.get(projectId) ?? [];
          // Only another federation instance can still have to wrap the re-imported entry.
          if (
            reimported &&
            (!waitsForInit || wrappers.every((options) => options === federationOptions))
          )
            return reimported;
          if (normalizeModuleId(id).endsWith('.html')) return;
          if (skipTransformIds.has(projectId)) return;
          // Only inject into client-side modules. In Vite 8 multi-environment mode
          // this transform also runs for ssr/server environments — injecting there
          // would set clientInjected=true and prevent the real client injection.
          if (isServerBuildContext(this, viteConfig) || transformOptions?.ssr) return;
          const isVinext = hasPackageDependency('vinext');
          if (
            isVinext &&
            inject === 'html' &&
            id.includes('virtual:vite-rsc/remove-duplicate-server-css')
          ) {
            const namespaceReactImport = `import * as React from 'react';`;
            if (code.includes(namespaceReactImport)) return;
            const rewritten = code.replace(
              /import\s+React\s+from\s+['"]react['"];?/,
              namespaceReactImport
            );
            return rewritten === code ? undefined : mapCodeToCodeWithSourcemap(rewritten);
          }

          if (
            isVinext &&
            inject === 'html' &&
            (id.includes('virtual:vite-rsc/entry-browser') ||
              id.includes('virtual:vinext-app-browser-entry'))
          ) {
            const injection = `import ${JSON.stringify(getEntryPath())};\n`;
            if (code.includes(injection.trim())) {
              clientInjected = true;
              return;
            }
            clientInjected = true;
            return insertWithSourcemap(code, 0, injection, id);
          }

          const isNuxtMountEntry =
            _command === 'serve' &&
            inject === 'entry' &&
            waitsForInit &&
            !clientInjected &&
            /(?:^|\/)nuxt\/dist\/app\/entry\.js(?:\?|$)/.test(id) &&
            code.includes('vueApp.mount(vueAppRootContainer);');
          if (isNuxtMountEntry) {
            markNotCacheable(this);
            clientInjected = true;
            const injection = `await import(${JSON.stringify(getEntryPath())}).then(({ initHost }) => initHost());\n      `;
            const mountIndex = code.indexOf('vueApp.mount(vueAppRootContainer);');
            return insertWithSourcemap(code, mountIndex, injection, id);
          }

          // SSR hosts without index.html (Nitro, TanStack Start) and
          // hostInitInjectLocation:'entry' have no rollup input in dev. Match the
          // client module that hydrates/mounts the app so host init runs before
          // hydrateRoot / app.mount — required for @module-federation/bridge-*
          // remotes that call getInstance() on first render. Covers React
          // (hydrateRoot / createRoot / ReactDOM.render) and Vue clients. Vue
          // entries frequently mount via `app.mount('#app')` while the
          // createApp/createSSRApp call lives in a separate module, so match a
          // selector-string mount on its own as well as a co-located createApp.
          const isReactRouterEntry = isReactRouterClientEntry(id);
          const isHydrationEntryCandidate =
            inject === 'entry' &&
            entryFiles.length === 0 &&
            (!htmlFilePath || !fs.existsSync(htmlFilePath)) &&
            !isFederationInternalVirtualId(id) &&
            !id.includes('node_modules') &&
            (!code.includes('HydratedRouter') || isReactRouterEntry) &&
            (id.startsWith('\0') || /\.(js|ts|mjs|vue|jsx|tsx)(\?|$)/.test(id)) &&
            (/hydrateRoot|createRoot|ReactDOM\.render/.test(code) ||
              /\.mount\s*\(\s*['"#]/.test(code) ||
              (/\.mount\s*\(/.test(code) && /createSSRApp|createApp/.test(code))) &&
            // Cheapest-last: this can do a synchronous fs.existsSync, so only pay
            // for it once every other, cheaper candidacy check has already passed.
            !isWorkspaceSourceId(id);
          const isHydrationEntryFallback = isHydrationEntryCandidate && !clientInjected;

          const isNuxtEntryAsyncModule =
            /(?:^|\/)nuxt\/dist\/app\/entry\.async\.js(?:\?|$)/.test(id) &&
            code.includes('entry();');
          const isNuxtClientEntryFallback =
            _command === 'serve' &&
            inject === 'entry' &&
            (!htmlFilePath || !fs.existsSync(htmlFilePath)) &&
            !clientInjected &&
            !hasEntryBootstrapParam(id) &&
            !id.includes('node_modules/.vite') &&
            isNuxtEntryAsyncModule &&
            !entryFiles.some((file) => projectId === file);

          // Nuxt dev loads entry.async.js as the HTML module script; wrapping it in
          // the async host-init bootstrap sets clientInjected before entry.js is
          // processed, so the mount-time init injection never runs and Vue stays inert.
          const skipNuxtDevEntryAsyncInject = _command === 'serve' && isNuxtEntryAsyncModule;

          const shouldInject =
            !skipNuxtDevEntryAsyncInject &&
            // Stylesheet inputs (e.g. an Angular theme) and single-file component styles cannot run JS.
            !isCSSRequest(id) &&
            (injectedTransformIds.has(projectId) ||
              (injectEntry() && entryFiles.some((file) => projectId === file)) ||
              // Fallback for SSR frameworks (e.g. Nuxt) that bypass transformIndexHtml.
              (_command === 'serve' &&
                inject === 'html' &&
                !isVinext &&
                !clientInjected &&
                !skipHtmlDevFallback &&
                !id.startsWith('\0') &&
                !id.includes('node_modules') &&
                /\.(js|ts|mjs|vue|jsx|tsx)(\?|$)/.test(id)) ||
              // Fallback for frameworks (e.g. TanStack Start) that manage their own
              // client entry and never populate rollupOptions.input in dev. Inject
              // into the module that mounts/hydrates the React app — identified by
              // the presence of hydrateRoot, createRoot, or ReactDOM.render calls.
              // TanStack Start inlines client.tsx into a virtual entry module, so
              // we also match virtual IDs (id.startsWith('\0')) that contain the
              // hydration call.
              isHydrationEntryFallback ||
              // React Router v8 hides its framework client entry from bundler
              // inputs. Match the documented entry filename in dev and build;
              // source matching can select an imported helper and erase exports.
              (inject === 'entry' && waitsForInit && isReactRouterEntry) ||
              isNuxtClientEntryFallback);
          if (shouldInject || isHydrationEntryCandidate) markNotCacheable(this);
          if (shouldInject) {
            clientInjected = true;
            injectedTransformIds.add(projectId);
            // Non-hostInit injections only need a side-effect import. Host-init
            // bootstrap must await initHost() before the app entry runs — in both
            // build and serve — so bridge-react remotes do not hit
            // "Module Federation runtime is not initialized" on first paint.
            if (!waitsForInit) {
              // The code is already another instance's bootstrap.
              if (wrappers.length > 0) return;
              const injection = `import ${JSON.stringify(getEntryPath())};\n`;
              return insertWithSourcemap(code, 0, injection, id);
            }
            // Replacing another instance's bootstrap would drop it: wrap the entry it re-imports,
            // so that the instances initialize in plugin order.
            if (!wrappers.includes(federationOptions)) {
              wrappers.push(federationOptions);
              const entryWrappers = entryWrappersByConfig.get(viteConfig) ?? new Map();
              entryWrappersByConfig.set(viteConfig, entryWrappers.set(projectId, wrappers));
            }
            // Every wrapping instance adds the param once.
            const depth = id.split(ENTRY_BOOTSTRAP_PARAM).length - 1;
            if (wrappers.indexOf(federationOptions) !== depth) return reimported;
            let entrySrc = id.includes('?')
              ? `${id}&${ENTRY_BOOTSTRAP_QUERY.slice(1)}`
              : `${id}${ENTRY_BOOTSTRAP_QUERY}`;
            // A `\0` entry's own load hook only matches its exact id, so serve
            // the re-imported copy from here (#1413).
            if (entrySrc.startsWith('\0')) {
              virtualEntryCode.set(entrySrc, code);
              entrySrc = toViteEncodedId(entrySrc.slice(1));
            }
            const bootstrap = getBootstrapSource(getEntryPath(), entrySrc, false, {
              skipRemotePreload: _command === 'serve' && isNuxtEntryAsyncModule,
              isBundled: _command === 'serve' && this.environment?.config?.isBundled === true,
            });
            return mapCodeToCodeWithSourcemap(bootstrap);
          }
          return reimported;
        },
      },
    },
  ];
};

export default addEntry;
