/**
 * Splits the bundle so that starting federation cannot deadlock.
 *
 * The runtime, the wrapper of each share and Vite's preload helper get their own chunks. In a chunk
 * with app code, a wrapper that waits for the share scope would also block the code that fills it.
 * User chunk groups are kept, but only get the modules that federation leaves over.
 *
 * Applies to builds and to Vite's bundled dev (`experimental.bundledDev`), which bundles in
 * `serve`.
 */
import type { UserConfig } from 'vite';
import { bundledOnly } from '../virtualModules/targetEnvironment';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { sha256 } from '../utils/hash';
import { mfWarn } from '../utils/logger';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { getIsRolldown, supportsCodeSplittingGroupDebugName } from '../utils/packageUtils';
import {
  PENDING_SHARES_TAG,
  LOAD_REMOTE_TAG,
  LOAD_SHARE_TAG,
  PREBUILD_TAG,
  LOCAL_SHARED_IMPORT_MAP_ID,
  REMOTE_ENTRY_ID,
  TREE_SHAKING_PROVIDER_TAG,
} from '../virtualModules';
import { HOST_AUTO_INIT_TAG } from '../virtualModules/virtualRemoteEntry';
import { getRuntimeInitStatusImportId } from '../virtualModules/virtualRuntimeInitStatus';
import { getSharedChunkName, isSharedCacheHelpersId } from '../virtualModules/loadShareSharedChunk';
import {
  getCachedLoadSharePkg,
  isCoalescableLoadShareWrapper,
} from '../virtualModules/virtualShared_preBuild';
import { getFederationScopeKey } from '../virtualModules/virtualModuleScope';
import type {
  ChunkingContext,
  CodeSplittingGroup,
  HookContext,
  ModuleInfo,
  Vite7OutputOptions,
  Vite8OutputOptions,
  VitePlugin,
} from '../utils/viteTypes';
import { getRuntimeHelpersImplementation } from '../utils/runtimeHelpers';

const patchedManualChunks = new WeakMap<Function, { options: NormalizedModuleFederationOptions }>();
// Plugin-created codeSplitting groups, tracked by object identity so a user group
// that happens to share a federation group's name (e.g. `vite-preload-helper`)
// isn't mistaken for one of ours and dropped.
const federationGroups = new WeakSet<object>();

// Rolldown injects the `__vite_preload` helper as a special runtime module and,
// left to automatic chunking, hoists it into whichever loadShare chunk first uses
// it. When that shared singleton's source statically imports another shared
// singleton, the resulting cross-loadShare static import closes a top-level-await
// cycle and the host deadlocks on bootstrap. Isolate the helper into its own
// dependency-free, TLA-free chunk so no loadShare chunk imports it from a sibling.
const PRELOAD_HELPER_CHUNK = 'vite-preload-helper';
// Matches Rolldown's injected helper module id (`\0vite/preload-helper.js`).
// Anchored on the `vite/` segment so a user module merely named "preload-helper"
// isn't pulled into this chunk; the leading virtual-module NUL is optional.
const PRELOAD_HELPER_TEST = /\0?vite\/preload-helper/;

export const HTML_PREAMBLE_SCRIPTS_CHUNK = 'mf-html-preamble-scripts';

type FederationChunkReachability = {
  hasBootstrap: boolean;
  fallbackRoots: string[];
  hasNonFederationRoot: boolean;
};

function safeGetChunkModuleInfo(graph: ChunkingContext | undefined, id: string): ModuleInfo | null {
  if (typeof graph?.getModuleInfo !== 'function') return null;
  try {
    return graph.getModuleInfo(id);
  } catch {
    // Rolldown 1.2.0 throws for some internal ids.
    return null;
  }
}

function isFederationBootstrapModule(id: string, runtimeInitId: string): boolean {
  return (
    id.includes(REMOTE_ENTRY_ID) ||
    id.includes('virtual:mf-exposes') ||
    id.includes(HOST_AUTO_INIT_TAG) ||
    id.includes(PENDING_SHARES_TAG) ||
    id.includes(LOCAL_SHARED_IMPORT_MAP_ID) ||
    id.includes(runtimeInitId) ||
    id.includes('__mf_v__runtimeInit__mf_v__') ||
    isSharedCacheHelpersId(id) ||
    id.includes(LOAD_SHARE_TAG) ||
    id.includes(LOAD_REMOTE_TAG)
  );
}

function isFederationFallbackDynamicImporter(importer: string): boolean {
  return importer.includes(LOCAL_SHARED_IMPORT_MAP_ID) || importer.includes(LOAD_SHARE_TAG);
}

function hashChunkKey(key: string): string {
  return sha256(key).slice(0, 8);
}

function getFederationReachability(
  id: string,
  graph: ChunkingContext,
  runtimeInitId: string,
  cache: Map<string, FederationChunkReachability>
): FederationChunkReachability {
  const existing = cache.get(id);
  if (existing) return existing;

  let hasBootstrap = false;
  let hasNonFederationRoot = false;
  const fallbackRoots = new Set<string>();
  const visited = new Set<string>();
  const stack = [id] satisfies string[];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);

    if (cur !== id) {
      const cached = cache.get(cur);
      if (cached) {
        if (cached.hasBootstrap) hasBootstrap = true;
        if (cached.hasNonFederationRoot) hasNonFederationRoot = true;
        for (const root of cached.fallbackRoots) fallbackRoots.add(root);
        continue;
      }
    }

    // A wrapper may import its fallback statically (host without exposes,
    // non-singleton share). That fallback still belongs to the share, not to the
    // runtime: in `mf-runtime` it would close a cycle with the wrapper chunk.
    if (cur.includes(LOAD_SHARE_TAG)) continue;
    if (isFederationBootstrapModule(cur, runtimeInitId)) {
      hasBootstrap = true;
      continue;
    }

    const info = safeGetChunkModuleInfo(graph, cur);
    if (
      cur.includes(PREBUILD_TAG) ||
      cur.includes(TREE_SHAKING_PROVIDER_TAG) ||
      info?.dynamicImporters?.some(isFederationFallbackDynamicImporter)
    ) {
      fallbackRoots.add(cur);
    }

    const importers = info?.importers ?? [];
    const hasNonFedDynamic = Boolean(
      info?.dynamicImporters?.some((imp) => !isFederationFallbackDynamicImporter(imp))
    );
    const hasImplicit = Boolean(info?.implicitlyLoadedAfterOneOf?.length);
    if (info?.isEntry || hasNonFedDynamic || hasImplicit || (!info && cur !== id)) {
      hasNonFederationRoot = true;
    }

    for (const importer of importers) {
      if (!visited.has(importer)) {
        stack.push(importer);
      }
    }
  }

  const result = {
    hasBootstrap,
    fallbackRoots: [...fallbackRoots].sort(),
    hasNonFederationRoot,
  } satisfies FederationChunkReachability;
  cache.set(id, result);
  return result;
}

// Keep modules statically required by the federation runtime or any shared
// fallback out of user vendor chunks. Otherwise loading the runtime or a share
// fallback during init evaluates unrelated vendor libraries before loadShare
// bindings are populated.
function getFederationDependencyChunkName(
  id: string,
  graph: ChunkingContext | undefined,
  runtimeInitId: string,
  cache: Map<string, FederationChunkReachability>
): string | null {
  if (typeof graph?.getModuleInfo !== 'function') return null;
  if (isFederationBootstrapModule(id, runtimeInitId)) return null;

  const { hasBootstrap, fallbackRoots, hasNonFederationRoot } = getFederationReachability(
    id,
    graph,
    runtimeInitId,
    cache
  );

  if (hasBootstrap) {
    return 'mf-runtime';
  }
  if (fallbackRoots.length === 0) {
    return null;
  }
  if (hasNonFederationRoot) {
    return `mf-shared-deps-${hashChunkKey(fallbackRoots.join('\0'))}`;
  }
  if (fallbackRoots.length === 1) {
    const match = fallbackRoots[0].match(/([^/\\]+__prebuild__[^/\\]+)/);
    return match
      ? match[1]
          .replace(/^\0+/, '')
          .replace(/\.js$/, '')
          .replace(/[^a-zA-Z0-9._-]/g, '_')
      : `${PREBUILD_TAG}${hashChunkKey(fallbackRoots[0])}`;
  }
  return `${PREBUILD_TAG}shared-${hashChunkKey(fallbackRoots.join('\0'))}`;
}

// Federation groups must always outrank user-provided codeSplitting groups so a
// user group can never capture a runtimeInit/loadShare wrapper or the preload
// helper (Rolldown assigns each module to the highest-priority matching group).
// User group priorities are clamped below this value.
const MF_GROUP_PRIORITY = 1_000_000;
const USER_GROUP_MAX_PRIORITY = MF_GROUP_PRIORITY - 1;

const isInlineScript = (id: string) => id.includes('?html-proxy');

/** The inline scripts that a page runs before its entry, as long as they do not need federation. */
function getHtmlPreambleScripts(html: string, ctx: ChunkingContext, runtimeInitId: string) {
  const needsFederation = (id: string, seen = new Set<string>()): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    return (
      isFederationBootstrapModule(id, runtimeInitId) ||
      !!safeGetChunkModuleInfo(ctx, id)?.importedIds?.some((child) => needsFederation(child, seen))
    );
  };
  const scripts = (safeGetChunkModuleInfo(ctx, html)?.importedIds ?? []).filter(
    (id) => !id.startsWith('\0')
  );
  const end = scripts.findIndex((id) => needsFederation(id));
  return end < 0 ? scripts : scripts.slice(0, end);
}

function getBundledDevHtmlPreambleChunk(
  id: string,
  ctx: ChunkingContext,
  runtimeInitId: string
): string | null {
  const importers = safeGetChunkModuleInfo(ctx, id)?.importers ?? [];
  if (isInlineScript(id)) {
    const html = importers.find((page) =>
      getHtmlPreambleScripts(page, ctx, runtimeInitId).includes(id)
    );
    return html ? `${HTML_PREAMBLE_SCRIPTS_CHUNK}-${hashChunkKey(html)}` : null;
  }
  return importers.some(isInlineScript) ? 'mf-html-preamble' : null;
}

export default function pluginFederationChunks(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const { shared } = options;
  // Rolldown up to 1.2.5 hands every `name()` call a new chunking context, so
  // the cache lives here and is cleared per output instead of per context.
  const federationReachability = new Map<string, FederationChunkReachability>();

  // Isolates runtimeInit, loadShare wrappers and the preload helper in their own
  // chunks so no shared init barrier closes a top-level-await cycle. Applied to
  // the build and to the Vite bundledDev client bundle.
  function applyFederationChunking(
    config: Pick<UserConfig, 'build'>,
    ctx: HookContext | undefined,
    isBuild: boolean
  ) {
    const runtimeInitId = getRuntimeInitStatusImportId(options);
    config.build = config.build || {};
    let warnedAboutCodeSplitting = false;
    const ensureCodeSplitting = (output: Pick<Vite8OutputOptions, 'codeSplitting'>) => {
      if (output?.codeSplitting !== false) return;
      delete output.codeSplitting;
      if (warnedAboutCodeSplitting) return;
      warnedAboutCodeSplitting = true;
      mfWarn(
        'Ignoring `output.codeSplitting = false` because module federation requires chunk splitting.'
      );
    };

    // Groups installed by applyManualChunks, matched by object identity (not
    // name) so a user group named like a federation group isn't filtered out.
    const isFederationGroup = (group: CodeSplittingGroup): boolean =>
      typeof group === 'object' && group !== null && federationGroups.has(group);

    let warnedAboutGroupPriority = false;
    // Keep user groups, but clamp their priority below the federation groups so
    // they can only claim modules the federation groups didn't.
    const clampUserGroup = (group: CodeSplittingGroup): CodeSplittingGroup => {
      if (typeof group?.priority !== 'number') return group;
      if (group.priority <= USER_GROUP_MAX_PRIORITY) return group;
      if (!warnedAboutGroupPriority) {
        warnedAboutGroupPriority = true;
        mfWarn(
          `Clamping \`output.codeSplitting.groups\` priority to ${USER_GROUP_MAX_PRIORITY} — ` +
            'module federation groups must keep the highest priority so shared dependency init ' +
            'wrappers stay isolated in their own chunks.'
        );
      }
      return { ...group, priority: USER_GROUP_MAX_PRIORITY };
    };

    // Gives the federation `name()` group a label in Rolldown's timing report.
    const federationGroupDebugName = supportsCodeSplittingGroupDebugName(ctx)
      ? { debugName: 'module-federation' }
      : {};

    let warnedAboutManualChunks = false;
    let warnedAboutObjectManualChunks = false;
    // `useCodeSplitting` selects the bundler-appropriate isolation mechanism:
    // Rolldown (Vite 8+) supports `codeSplitting` (and needs it to relocate the
    // injected preload helper), while Rollup (Vite 5–7) only understands
    // `manualChunks` and rejects `codeSplitting` as an unknown output option.
    const applyManualChunks: (
      ...args:
        | [output: Vite8OutputOptions, useCodeSplitting: true]
        // Vite 5-7 compatibility: Rollup chunks with `manualChunks`.
        | [output: Vite7OutputOptions, useCodeSplitting: false]
    ) => void = (output, useCodeSplitting) => {
      ensureCodeSplitting(output);
      const instance = { options };
      const mfChunkName = function (id: string): string | null {
        // Keep runtimeInitStatus in its own chunk to break init deadlock
        if (id.includes(runtimeInitId) || id.includes('__mf_v__runtimeInit__mf_v__')) {
          return 'runtimeInit';
        }
        if (isSharedCacheHelpersId(id)) return getSharedChunkName(id);
        if (id.includes(LOAD_SHARE_TAG)) {
          const pkg = getCachedLoadSharePkg(id);
          const key = pkg && findSharedKey(pkg, shared);
          if (key && shared[key].shareConfig.eager === true) {
            return 'loadShare-eager';
          }
          // A consume-only share's wrapper holds no fallback, so nothing in it can close a
          // cycle across wrappers: isolating it only turns each such share into a request
          // of its own. Leave those to the bundler's own chunking.
          if (key && shared[key].shareConfig.import === false) return null;
          // CommonJS proxies keep their own chunks (Vite 5-7 compatibility): another
          // CommonJS plugin can put helpers in them that the local copies import.
          // Eligibility is recorded by the instance that owns the wrapper, so it
          // holds even when another instance's callback runs here.
          if (
            pkg &&
            !id.includes('commonjs-proxy') &&
            isCoalescableLoadShareWrapper(pkg, instance.options, id)
          ) {
            return getSharedChunkName(id);
          }
          // Use the virtual module path as the chunk name
          const match = id.match(/([^/\\]+__loadShare__[^/\\]+)/);
          return match ? match[1] : 'loadShare';
        }
        return null;
      };

      if (!useCodeSplitting) {
        // Rollup (Vite 5–7): `codeSplitting` is rejected as an unknown output
        // option, so isolate runtimeInit, loadShare, and the preload helper with
        // `manualChunks`. A user-provided manualChunks function is composed in as
        // a fallback: federation modules are claimed first, everything else falls
        // through to the user's function.
        const patchedBy =
          typeof output.manualChunks === 'function'
            ? patchedManualChunks.get(output.manualChunks)
            : undefined;
        if (patchedBy) {
          // A later build with the same config can reuse the output object, e.g. SSR after client.
          if (getFederationScopeKey(patchedBy.options) === getFederationScopeKey(options)) {
            patchedBy.options = options;
          }
          return;
        }
        const userManualChunks = output.manualChunks;
        if (
          userManualChunks &&
          typeof userManualChunks !== 'function' &&
          !warnedAboutObjectManualChunks
        ) {
          warnedAboutObjectManualChunks = true;
          mfWarn(
            'Ignoring the object form of `output.manualChunks` because module federation cannot ' +
              'safely compose with it. Use the function form instead: federation modules are claimed ' +
              'first and your function runs for everything else.'
          );
        }
        const mfManualChunks = function (id, ...rest) {
          if (PRELOAD_HELPER_TEST.test(id)) return PRELOAD_HELPER_CHUNK;
          const mfChunk = mfChunkName(id);
          if (mfChunk) return mfChunk;
          if (typeof userManualChunks === 'function') {
            if (isFederationBootstrapModule(id, runtimeInitId)) {
              return undefined;
            }
            // Skip modules that are in Rollup's graph only because something called `this.load()`
            // on them. Vite 5–7's CommonJS plugin does that from resolveId for every CommonJS
            // candidate, including the subpaths shared entry lookups probe (react/jsx-runtime,
            // react-dom/profiling, ...) when the app never imports them. Rollup never links such
            // a module but still offers it to manualChunks, and rendering it in a manual chunk
            // crashes.
            const meta = rest[0];
            const info = safeGetChunkModuleInfo(meta, id);
            if (
              info &&
              !info.isEntry &&
              (info.importers?.length ?? 0) === 0 &&
              (info.dynamicImporters?.length ?? 0) === 0 &&
              !info.implicitlyLoadedAfterOneOf?.length
            ) {
              return undefined;
            }
            const federationDepChunk = getFederationDependencyChunkName(
              id,
              meta,
              runtimeInitId,
              federationReachability
            );
            if (federationDepChunk) return federationDepChunk;
            return userManualChunks(id, ...rest) ?? undefined;
          }
          return undefined;
        } satisfies Vite8OutputOptions['manualChunks'];
        patchedManualChunks.set(mfManualChunks, instance);
        output.manualChunks = mfManualChunks;
        return;
      }

      // Rolldown (Vite 8+): `manualChunks` cannot relocate the injected preload
      // helper (Rolldown ignores its placement), so use `codeSplitting` instead:
      // a dynamic `name()` group reproduces the runtimeInit/loadShare isolation,
      // and a higher-priority `test` group pulls the preload helper into its own
      // chunk (the helper is only matched by `test`, never the `name()` fn).
      // User groups are kept, clamped below the federation priorities, so they
      // can only claim modules the federation groups leave behind.
      if (output.manualChunks && !warnedAboutManualChunks) {
        warnedAboutManualChunks = true;
        mfWarn(
          'Ignoring `output.manualChunks` for the Rolldown build because module federation manages ' +
            'chunking with `output.codeSplitting.groups`. Move your grouping there — user groups are ' +
            'kept below the federation groups.'
        );
      }
      const userCodeSplitting =
        typeof output.codeSplitting === 'object' ? output.codeSplitting : undefined;
      const existingGroups = userCodeSplitting?.groups;
      const userGroups = Array.isArray(existingGroups)
        ? existingGroups.filter((group) => !isFederationGroup(group)).map(clampUserGroup)
        : [];
      const isolateFederationDeps = userGroups.length > 0;
      const mfPreloadGroup = {
        name: PRELOAD_HELPER_CHUNK,
        test: PRELOAD_HELPER_TEST,
        priority: MF_GROUP_PRIORITY + 1,
      };
      // Keep the stock runtime, its helpers and the preload helper in one cacheable
      // chunk. Otherwise Rolldown can emit a separate request for each tiny file.
      const runtimeHelpers = getRuntimeHelpersImplementation(options.implementation);
      const groupRuntime = options.implementation.endsWith(
        '/@module-federation/runtime/dist/index.js'
      );
      const mfRuntimeGroup = {
        name: 'mf-runtime',
        test: (id: string) =>
          id === options.implementation || id === runtimeHelpers || PRELOAD_HELPER_TEST.test(id),
        priority: MF_GROUP_PRIORITY + 2,
      };
      const mfNameGroup = {
        name: isolateFederationDeps
          ? (id: string, ctx?: ChunkingContext) =>
              mfChunkName(id) ??
              getFederationDependencyChunkName(id, ctx, runtimeInitId, federationReachability)
          : mfChunkName,
        priority: MF_GROUP_PRIORITY,
        ...federationGroupDebugName,
      };
      federationGroups.add(mfPreloadGroup);
      federationGroups.add(mfNameGroup);
      const groups: CodeSplittingGroup[] = [mfPreloadGroup, mfNameGroup];
      if (groupRuntime) {
        federationGroups.add(mfRuntimeGroup);
        groups.push(mfRuntimeGroup);
      }
      if (!isBuild) {
        // bundledDev: framework dev preambles (`/@react-refresh`) are imported by
        // index.html inline scripts and by exposed modules. Left in the html
        // entry chunk, loading an expose from a host would run the app entry.
        const htmlPreambleGroup = {
          name: (id: string, ctx: ChunkingContext) =>
            getBundledDevHtmlPreambleChunk(id, ctx, runtimeInitId),
          // Above the loadShare group, which would otherwise pull the preamble
          // runtime into a shared chunk as a dependency of its consumers.
          priority: MF_GROUP_PRIORITY + 2,
        };
        federationGroups.add(htmlPreambleGroup);
        groups.push(htmlPreambleGroup);
      }
      groups.push(...userGroups);
      output.codeSplitting = { ...userCodeSplitting, groups };
      delete output.manualChunks;
    };

    if (getIsRolldown(ctx)) {
      const bundlerOptions = (config.build.rolldownOptions ??= {});
      for (const output of [(bundlerOptions.output ??= {})].flat()) applyManualChunks(output, true);
    } else {
      // Vite 5-7 compatibility
      const bundlerOptions = (config.build.rollupOptions ??= {});
      for (const output of [(bundlerOptions.output ??= {})].flat())
        applyManualChunks(output, false);
    }
  }

  return {
    name: 'module-federation-chunks',
    enforce: 'pre',
    ...bundledOnly,
    renderStart() {
      federationReachability.clear();
    },
    config(config, { command }) {
      // Force loadShare modules and runtimeInitStatus into separate chunks.
      //
      // For Vite 8+: loadShare chunks need separate async init barriers
      // so the generateBundle hook can patch generated CJS factories.
      //
      // For Rollup (standard vite): runtimeInitStatus MUST be in its own chunk
      // to break init deadlock: loadShare waits for initPromise, remoteEntry
      // resolves initPromise via initResolve. If both are in the same chunk,
      // loadShare blocks remoteEntry from ever executing.
      applyFederationChunking(config, this, command === 'build');
    },
    configEnvironment(name, config, { command }) {
      if (name === 'client') applyFederationChunking(config, this, command === 'build');
    },
  };
}
