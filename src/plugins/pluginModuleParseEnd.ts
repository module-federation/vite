/**
 * Dynamic shared modules, such as the "react/" namespace prefix, can only be
 * parsed during the build process. Trailing-slash `react-dom/` keys collapse to
 * the package root after #1158, so they are not a dynamic prefix.
 * This plugin waits until all modules are built, then exposes them together.
 */
import type { Rollup } from 'vite';
import { bundledOnly } from '../virtualModules/targetEnvironment';
import { resolveExposeImport } from '../utils/buildPaths';
import { mfWarn } from '../utils/logger';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { resolveInternally } from '../utils/sharedSource';
import { LOAD_SHARE_TAG } from '../virtualModules';
import { isTanStackStart } from '../utils/tanstackStart';
import type { ModuleInfo, ModuleResolution, VitePlugin } from '../utils/viteTypes';

export type ParseCompletion =
  | { complete: true; reason: 'graph-complete' }
  | {
      complete: false;
      reason: 'initial' | 'timeout' | 'idle-timeout' | 'unparsed-module' | 'build-end';
    };

/** Quiet time after which pending modules are checked for failures. */
const FAILURE_PROBE_DELAY = 200;

export function createModuleParseController() {
  return {
    resolve: null as ((value: ParseCompletion) => void) | null,
    parseTimeout: null as ReturnType<typeof setTimeout> | null,
    settleTimeout: null as ReturnType<typeof setTimeout> | null,
    failureTimeout: null as ReturnType<typeof setTimeout> | null,
    parsePromise: Promise.resolve<ParseCompletion>({
      complete: false,
      reason: 'initial',
    }),
    // Settles in buildEnd with whether the build failed.
    buildFailed: Promise.resolve(false),
    resolveBuildFailed: null as ((failed: boolean) => void) | null,
    parseStartSet: new Set<string>(),
    parseEndSet: new Set<string>(),
    // Modules that reached our load hook, and those already checked for failures.
    loadedSet: new Set<string>(),
    failureProbed: new Set<string>(),
    // Rollup loads chunks other plugins emit while `buildStart` is still resolving
    // the entries below; the barrier must not complete on those alone.
    entriesSeeded: false,
    // One discard warning per build, however many shared consumers ask for the
    // analysis after the barrier gave up.
    discardWarned: false,
    externalSet: new Set<string>(),
    // Ids already sent through `this.resolve` to determine externality, so each
    // one is probed at most once per build.
    resolutionProbed: new Set<string>(),
    pendingProbes: new Map<string, () => void>(),
    // Modules the build graph reaches from an entry. Rollup's `this.load` (the
    // CommonJS plugin calls it to inspect every possible CJS import) parses a
    // module without loading its imports, so its imports only count once a
    // reached module imports it; until then they wait in `deferredImports`.
    reached: new Set<string>(),
    deferredImports: new Map<string, () => void>(),
    sharedRequireSignals: new Map<string, { promise: Promise<void>; resolve: () => void }>(),
    lastLoadedModule: '',
    lastParsedModule: '',
  };
}

export type ModuleParseController = ReturnType<typeof createModuleParseController>;

/**
 * Settles once a file requires `source`. Vite 5-7's CommonJS plugin loads a required module before
 * it finishes parsing the importer, so a wrapper that waits for `parsePromise` would deadlock.
 */
export function getSharedRequireSignal(controller: ModuleParseController, source: string) {
  let signal = controller.sharedRequireSignals.get(source);
  if (!signal) {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => (resolve = settle));
    signal = { promise, resolve };
    controller.sharedRequireSignals.set(source, signal);
  }
  return signal;
}

function clearParseTimeout(controller: ModuleParseController) {
  if (controller.parseTimeout) {
    clearTimeout(controller.parseTimeout);
    controller.parseTimeout = null;
  }
}

function clearSettleTimeout(controller: ModuleParseController) {
  if (controller.settleTimeout) {
    clearTimeout(controller.settleTimeout);
    controller.settleTimeout = null;
  }
}

function clearFailureTimeout(controller: ModuleParseController) {
  if (controller.failureTimeout) {
    clearTimeout(controller.failureTimeout);
    controller.failureTimeout = null;
  }
}

function resetParseState(controller: ModuleParseController) {
  clearParseTimeout(controller);
  clearSettleTimeout(controller);
  clearFailureTimeout(controller);
  controller.parseStartSet = new Set();
  controller.parseEndSet = new Set();
  controller.loadedSet = new Set();
  controller.failureProbed = new Set();
  controller.entriesSeeded = false;
  controller.externalSet = new Set();
  controller.resolutionProbed = new Set();
  controller.pendingProbes = new Map();
  controller.reached = new Set();
  controller.deferredImports = new Map();
  controller.sharedRequireSignals = new Map();
  controller.discardWarned = false;
  controller.lastLoadedModule = '';
  controller.lastParsedModule = '';
  controller.buildFailed = new Promise((resolve) => (controller.resolveBuildFailed = resolve));
  controller.parsePromise = new Promise<ParseCompletion>((resolve) => {
    controller.resolve = (result) => {
      clearParseTimeout(controller);
      clearSettleTimeout(controller);
      clearFailureTimeout(controller);
      resolve(result);
    };
  });
}

function setParseTimeout(controller: ModuleParseController, timeout: number) {
  if (!controller.parseTimeout) {
    controller.parseTimeout = setTimeout(() => {
      mfWarn(`Parse timeout (${timeout}s) - forcing resolve`);
      controller.resolve?.({ complete: false, reason: 'timeout' });
    }, timeout * 1000);
  }
}

function resetIdleTimeout(controller: ModuleParseController, timeout: number) {
  clearParseTimeout(controller);
  controller.parseTimeout = setTimeout(() => {
    const pendingModules = Array.from(controller.parseStartSet).filter(
      (moduleId) => !controller.parseEndSet.has(moduleId)
    );
    mfWarn(
      `moduleParseIdleTimeout: no module activity for ${timeout}s, forcing resolve. ` +
        'Some shared/remote dependencies may be missing. Consider increasing moduleParseIdleTimeout.' +
        ` Tracked modules: ${controller.parseEndSet.size}/${controller.parseStartSet.size}.` +
        (controller.lastLoadedModule ? ` Last loaded: ${controller.lastLoadedModule}.` : '') +
        (controller.lastParsedModule ? ` Last parsed: ${controller.lastParsedModule}.` : '') +
        (pendingModules.length ? ` Pending modules: ${pendingModules.slice(0, 10).join(', ')}` : '')
    );
    controller.resolve?.({ complete: false, reason: 'idle-timeout' });
  }, timeout * 1000);
}

interface FailureProbeContext {
  meta?: { rolldownVersion?: string };
  load(options: { id: string }): Promise<unknown>;
}

/**
 * Rolldown reports a failed module only after all other modules are loaded, including the ones
 * that wait for this barrier. No hook tells us about the failure, so every build error would be
 * held back until the idle timeout.
 *
 * `this.load` settles once a module is done, whether it succeeded or not. When the build goes
 * quiet, ask for the modules that are still pending: one that settles without a `moduleParsed`
 * has most likely failed, unless another plugin's `moduleParsed` hook is slow. A module that is only
 * slow to load keeps its promise, and the barrier, open.
 *
 * Without any module of the app, its entry is missing, which bundled dev only reports at the end.
 */
function scheduleFailureProbe(controller: ModuleParseController, ctx: FailureProbeContext) {
  // Rollup (Vite 5-7) aborts the build on the first error.
  if (!ctx.meta?.rolldownVersion) return;
  clearFailureTimeout(controller);
  const { parsePromise } = controller;
  controller.failureTimeout = setTimeout(() => {
    controller.failureTimeout = null;
    if (controller.entriesSeeded && !controller.parseStartSet.size) {
      controller.resolve?.({ complete: false, reason: 'unparsed-module' });
      return;
    }
    for (const id of controller.loadedSet) {
      if (controller.parseEndSet.has(id) || controller.failureProbed.has(id)) continue;
      controller.failureProbed.add(id);
      const settled = () => {
        const check = () => {
          const rebuilt = controller.parsePromise !== parsePromise;
          if (rebuilt || controller.parseEndSet.has(id)) return;
          controller.resolve?.({ complete: false, reason: 'unparsed-module' });
        };
        // `moduleParsed` can arrive just after the promise settles. When a hook blocks the event loop
        // in between, the timer is due first, and only `setImmediate` lets the pending calls run.
        setTimeout(() => setImmediate(check), FAILURE_PROBE_DELAY);
      };
      ctx.load({ id }).then(settled, settled);
    }
  }, FAILURE_PROBE_DELAY);
}

function scheduleParseCompletionCheck(controller: ModuleParseController) {
  clearSettleTimeout(controller);
  // Give Rollup/Vite a short scheduling window to load child modules after
  // parsing an importer. Some environments report moduleParsed before the
  // child load, without exposing resolution metadata on the module object.
  controller.settleTimeout = setTimeout(() => {
    controller.settleTimeout = null;
    // Vite/Rolldown can report moduleParsed for cached or internally loaded
    // modules that did not pass through this plugin's load hook. Completion is
    // therefore a subset check: every tracked load must have parsed; additional
    // parsed modules do not keep the barrier open.
    const parseCompleted =
      controller.entriesSeeded &&
      controller.parseStartSet.size > 0 &&
      Array.from(controller.parseStartSet).every((moduleId) =>
        controller.parseEndSet.has(moduleId)
      );
    if (parseCompleted) {
      controller.resolve?.({ complete: true, reason: 'graph-complete' });
      return;
    }

    const probes = [...controller.pendingProbes.values()];
    controller.pendingProbes.clear();
    for (const probe of probes) probe();
  }, 10);
}

interface ModuleParseOptions extends Pick<
  NormalizedModuleFederationOptions,
  'moduleParseTimeout' | 'moduleParseIdleTimeout'
> {
  exposedModuleImports?: string[];
}

function matchesExternal(
  external: Rollup.ExternalOption | undefined,
  id: string,
  importer: string
): boolean {
  if (!external) return false;
  if (typeof external === 'function') return external(id, importer, true) === true;
  const entries = Array.isArray(external) ? external : [external];
  return entries.some((entry) => {
    if (typeof entry === 'string') return entry === id;
    entry.lastIndex = 0;
    return entry.test(id);
  });
}

/** Loads a module with all its imports, without making it an entry. */
async function loadModuleGraph(
  ctx: { load(options: { id: string; resolveDependencies: true }): Promise<ModuleInfo> },
  id: string,
  requested: Set<string>
): Promise<void> {
  if (requested.has(id)) return;
  requested.add(id);
  const info = await ctx.load({ id, resolveDependencies: true });
  // Vite 5-7 compatibility: Rolldown loads the imports by itself and reports no resolutions.
  if (!info.importedIdResolutions) return;
  await Promise.all(
    [...info.importedIdResolutions, ...info.dynamicallyImportedIdResolutions]
      .filter((resolution) => !resolution.external)
      .map((resolution) => loadModuleGraph(ctx, resolution.id, requested))
  );
}

export function getConfiguredInputImports(input: unknown): string[] {
  if (typeof input === 'string') return [input];
  if (Array.isArray(input))
    return input.filter((entry): entry is string => typeof entry === 'string');
  if (!input || typeof input !== 'object') return [];
  return Object.values(input).filter((entry): entry is string => typeof entry === 'string');
}

export default function (
  excludeFn: (id: string) => boolean,
  options: ModuleParseOptions,
  controller = createModuleParseController()
): VitePlugin[] {
  // Large builds can exceed a fixed total timeout while still making progress.
  // Default to an idle timeout so we only force-resolve after parsing stalls.
  const idleTimeout = options.moduleParseIdleTimeout ?? options.moduleParseTimeout;
  let configuredExternal: Rollup.ExternalOption | undefined;
  let root: string | undefined;
  let exposesAreEntries = true;
  let unloadedExposes: string[] = [];
  return [
    {
      enforce: 'pre',
      name: 'parseStart',
      ...bundledOnly,
      configResolved(config) {
        root = config.root;
        exposesAreEntries = !isTanStackStart(config);
        const buildOptions = config.build;
        configuredExternal =
          buildOptions.rollupOptions.external ?? buildOptions.rolldownOptions?.external;
      },
      async buildStart(inputOptions) {
        resetParseState(controller);
        unloadedExposes = [];
        // The idle timer is armed by the first load: Vite finishes every
        // plugin's buildStart before loading, so time spent there is not idle.
        if (!idleTimeout && options.moduleParseTimeout) {
          setParseTimeout(controller, options.moduleParseTimeout);
        }
        // Exposed modules and Rollup inputs can be scheduled
        // independently. Seed every known entry before loading starts so one
        // fast entry cannot finalize shared export usage ahead of the others.
        const exposedImports = new Set(options.exposedModuleImports);
        const entryImports = new Set([
          ...exposedImports,
          ...getConfiguredInputImports(inputOptions?.input),
        ]);
        for (const importSource of entryImports) {
          // Relative exposes resolve from the project root, as in proxyRemoteEntry.
          const resolved =
            (await this.resolve(importSource)) ??
            (await this.resolve(resolveExposeImport(importSource, root)));
          if (resolved && !resolved.external && !excludeFn(resolved.id)) {
            controller.parseStartSet.add(resolved.id);
            controller.reached.add(resolved.id);
            if (!exposesAreEntries && exposedImports.has(importSource)) {
              unloadedExposes.push(resolved.id);
            }
          }
        }
        controller.entriesSeeded = true;
        scheduleParseCompletionCheck(controller);
      },
      load: {
        // Before other plugins, which may load a module themselves and fail.
        order: 'pre',
        cache: true,
        handler(id) {
          // Only the remote entry imports these exposes, and it waits for the barrier. They are
          // loaded from here because Rolldown ignores `this.load` in buildStart. If one fails, the
          // remote entry's import reports it.
          const requested = new Set([id]);
          for (const expose of unloadedExposes.splice(0)) {
            loadModuleGraph(this, expose, requested).catch(() => {});
          }
          controller.lastLoadedModule = id;
          if (excludeFn(id)) {
            return;
          }
          clearSettleTimeout(controller);
          if (idleTimeout) resetIdleTimeout(controller, idleTimeout);
          controller.parseStartSet.add(id);
          controller.loadedSet.add(id);
          scheduleFailureProbe(controller, this);
        },
      },
    },
    {
      enforce: 'post',
      name: 'parseEnd',
      ...bundledOnly,
      moduleParsed(module) {
        clearSettleTimeout(controller);
        const id = module.id;
        controller.lastParsedModule = id;
        if (idleTimeout) {
          // Reset idle timer on every module — any activity means the build is still progressing.
          resetIdleTimeout(controller, idleTimeout);
        }
        // Rollup reports moduleParsed for an importer before it necessarily
        // loads/parses that importer's dependencies. Seed the pending set from
        // the resolved graph now; otherwise an entry can make start/end sizes
        // equal and resolve parsePromise before child modules contribute shared
        // export usage.
        const addPendingResolutions = (resolutions: ModuleResolution[] | undefined) => {
          for (const resolution of resolutions || []) {
            if (resolution.external) continue;
            if (excludeFn(resolution.id)) reach(resolution.id);
            else addPending(resolution.id);
          }
        };
        // Rolldown returns ModuleInfo stubs for externals and exposes no field
        // that separates them from modules the build has not loaded yet, so the
        // resolution has to be repeated. `this.resolve` replays the whole
        // resolveId chain, which means an external produced by a plugin ordered
        // before this one is still observed — watching our own resolveId hook
        // cannot see those, because resolution is first-wins. The probe is an
        // internal resolve: it replays an already-resolved id, which the share
        // hooks would otherwise take for a fresh import and register as a used
        // share (an absolute node_modules path under a prefix share, say).
        const probeExternal = (pendingId: string) => {
          if (typeof this.resolve !== 'function') return;
          if (controller.resolutionProbed.has(pendingId)) return;
          controller.resolutionProbed.add(pendingId);
          controller.pendingProbes.set(pendingId, () => {
            void resolveInternally(this, pendingId, id)
              .then((resolved) => {
                const isExternal =
                  resolved && !resolved.id.includes(LOAD_SHARE_TAG)
                    ? resolved.external
                    : !controller.loadedSet.has(pendingId);
                if (!isExternal) return;
                controller.externalSet.add(pendingId);
                controller.parseStartSet.delete(pendingId);
                // The dropped id may have been the last one the barrier waited on.
                scheduleParseCompletionCheck(controller);
              })
              .catch(() => {});
          });
        };
        const addPendingIds = (ids: string[] | undefined) => {
          for (const pendingId of ids || []) {
            // No ModuleInfo check here: Rolldown has none for an import it has
            // resolved but not loaded yet, and that child's load may never reach
            // parseStart (an earlier plugin can answer it). Externals are dropped
            // below or by probeExternal.
            if (
              controller.externalSet.has(pendingId) ||
              matchesExternal(configuredExternal, pendingId, id)
            ) {
              continue;
            }
            if (excludeFn(pendingId)) {
              reach(pendingId);
              continue;
            }
            addPending(pendingId);
            // Until the resolution answers, the id keeps the barrier open —
            // waiting is the safe direction.
            if (!controller.parseEndSet.has(pendingId)) probeExternal(pendingId);
          }
        };
        const seedImports = (resolutions: ModuleResolution[] | undefined, ids: string[]) => {
          if (resolutions === undefined) addPendingIds(ids);
          else addPendingResolutions(resolutions);
        };
        // A reached importer pulls in a module parsed earlier by `this.load`:
        // its imports are now part of the graph and Rollup will load them.
        const reach = (moduleId: string) => {
          if (controller.reached.has(moduleId)) return;
          controller.reached.add(moduleId);
          const seedDeferred = controller.deferredImports.get(moduleId);
          controller.deferredImports.delete(moduleId);
          seedDeferred?.();
        };
        const addPending = (pendingId: string) => {
          controller.parseStartSet.add(pendingId);
          reach(pendingId);
        };
        const seedAllImports = () => {
          seedImports(module.importedIdResolutions, module.importedIds);
          seedImports(module.dynamicallyImportedIdResolutions, module.dynamicallyImportedIds);
        };
        // `isEntry` is only false on a real ModuleInfo; nothing reached imports
        // this module yet, so it was parsed by `this.load` alone.
        if (module.isEntry === false && !controller.reached.has(id)) {
          controller.deferredImports.set(id, seedAllImports);
        } else {
          controller.reached.add(id);
          seedAllImports();
        }
        if (!excludeFn(id)) {
          controller.parseEndSet.add(id);
          controller.pendingProbes.delete(id);
        }
        scheduleParseCompletionCheck(controller);
        scheduleFailureProbe(controller, this);
      },
      buildEnd(error) {
        controller.resolve?.({ complete: false, reason: 'build-end' });
        controller.resolveBuildFailed?.(!!error);
      },
    },
  ];
}
