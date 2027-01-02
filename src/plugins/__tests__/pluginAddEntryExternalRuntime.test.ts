import { createContext, runInContext, SyntheticModule } from 'node:vm';
import type { MinimalPluginContextWithoutEnvironment, ResolvedConfig, Rollup } from 'vite';
import { describe, expect, it } from 'vitest';
import { createTempProject } from '../../utils/__tests__/tempProject';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import type { NormalizedModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import {
  addUsedRemote,
  ensureUsedRemote,
  markPreloadRemote,
  markStaticRemote,
} from '../../virtualModules/virtualRemotes';
import addEntry from '../pluginAddEntry';

const HOST_INIT = '/virtual/hostInit.js';
const REMOTE_ENTRY = 'https://remote.test/remoteEntry.js';
const REMOTE_MODULE = 'remote/Value';

async function generateBootstrap(
  shareStrategy: 'version-first' | 'loaded-first',
  provideExternalRuntime: boolean,
  importsRemote = true
) {
  const root = createTempProject();
  const federationOptions = {
    internalName: 'host',
    name: 'host',
    shareStrategy,
    shared: {},
    exposes: {},
    experiments: { provideExternalRuntime },
    runtimePlugins: [],
    remotes: {
      remote: {
        entry: REMOTE_ENTRY,
        entryGlobalName: 'remote',
        name: 'remote',
        type: 'module',
        shareScope: 'default',
      },
    },
  } as unknown as NormalizedModuleFederationOptions;
  ensureUsedRemote('remote', federationOptions);
  if (importsRemote) {
    addUsedRemote('remote', REMOTE_MODULE, federationOptions);
    markStaticRemote(REMOTE_MODULE, federationOptions);
    markPreloadRemote(REMOTE_MODULE, federationOptions);
  }
  const plugin = addEntry({
    entryName: 'hostInit',
    entryPath: HOST_INIT,
    inject: 'entry',
    federationOptions,
  })[1];
  callHook(
    plugin.configResolved!,
    {} as MinimalPluginContextWithoutEnvironment,
    {
      root,
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: '/src/main.ts' } },
    } as ResolvedConfig
  );
  const result = await callHook(
    plugin.transform!,
    {} as Rollup.TransformPluginContext,
    'export const app = true;',
    '/src/main.ts'
  );
  expect(result).toHaveProperty('code');
  const rendered = await callHook(
    plugin.renderChunk as never,
    {} as Rollup.PluginContext,
    (result as { code: string }).code,
    { fileName: 'main.js' } as Rollup.RenderedChunk,
    { sourcemap: false } as Rollup.NormalizedOutputOptions
  );
  return (rendered as unknown as { code: string }).code;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function executeBootstrap(code: string, requiresProvider: boolean, initFailure?: Error) {
  const context = createContext({});
  const initStarted = deferred();
  const finishInit = deferred();
  const imports: string[] = [];
  const remoteValues: unknown[] = [];
  const modules = new Map<string, Promise<SyntheticModule>>();
  let remoteEvaluations = 0;

  const initHost = async () => {
    initStarted.resolve();
    await finishInit.promise;
    if (initFailure) throw initFailure;
    // The real hostInit can asynchronously import its container before its
    // runtime plugin publishes the provider. Resolving the hostInit MODULE is
    // therefore insufficient; its initHost() promise is the required barrier.
    context._FEDERATION_RUNTIME_CORE = {};
    return {
      registerRemotes() {},
      async loadRemote() {
        const module = await importModule(REMOTE_ENTRY);
        const value = (module.namespace as { value: number }).value;
        remoteValues.push(value);
        return { value };
      },
    };
  };

  function importModule(specifier: string): Promise<SyntheticModule> {
    const existing = modules.get(specifier);
    if (existing) return existing;
    imports.push(specifier);
    const pending = (async () => {
      const exports =
        specifier === HOST_INIT ? { initHost } : specifier === REMOTE_ENTRY ? { value: 42 } : {};
      const module = new SyntheticModule(
        Object.keys(exports),
        function () {
          if (specifier === REMOTE_ENTRY) {
            remoteEvaluations++;
            // A public runtime import calls its external-core setter at module
            // scope. Failed ESM evaluation stays cached even after publication.
            if (requiresProvider && !context._FEDERATION_RUNTIME_CORE) {
              throw new Error('External runtime provider is missing during remote evaluation');
            }
          }
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        },
        { context, identifier: specifier }
      );
      await module.link(() => {
        throw new Error('Unexpected static import');
      });
      await module.evaluate();
      return module;
    })();
    modules.set(specifier, pending);
    return pending;
  }

  const completed = runInContext(code, context, {
    importModuleDynamically: importModule,
  }) as Promise<unknown>;
  return {
    completed,
    imports,
    initStarted: initStarted.promise,
    finishInit: finishInit.resolve,
    remoteValues,
    get remoteEvaluations() {
      return remoteEvaluations;
    },
    // Configured-only entry warming is intentionally fire-and-forget. Wait for
    // the recorded module evaluations, without a timer, when checking it.
    settleImports: () => Promise.allSettled(modules.values()),
  };
}

describe('external runtime provider bootstrap ordering', () => {
  it.each(['version-first', 'loaded-first'] as const)(
    'waits for provider publication before evaluating %s remote entries',
    async (strategy) => {
      const run = executeBootstrap(await generateBootstrap(strategy, true), true);
      await run.initStarted;
      const beforePublication = [...run.imports];
      run.finishInit();
      await run.completed;
      expect(beforePublication).toEqual([HOST_INIT]);
      expect(run.remoteValues).toEqual([42]);
      expect(run.remoteEvaluations).toBe(1);
    }
  );

  it.each(['version-first', 'loaded-first'] as const)(
    'keeps %s entry warming concurrent with ordinary host initialization',
    async (strategy) => {
      const run = executeBootstrap(await generateBootstrap(strategy, false), false);
      await run.initStarted;
      const beforeInitialization = [...run.imports];
      run.finishInit();
      await run.completed;
      expect(beforeInitialization).toEqual([REMOTE_ENTRY, HOST_INIT]);
      expect(run.remoteValues).toEqual([42]);
      expect(run.remoteEvaluations).toBe(1);
    }
  );

  it.each(['version-first', 'loaded-first'] as const)(
    'preserves %s host initialization failure without evaluating remote or application entries',
    async (strategy) => {
      const failure = new Error('Host initialization failed');
      const run = executeBootstrap(await generateBootstrap(strategy, true), true, failure);
      const rejected = expect(run.completed).rejects.toBe(failure);
      await run.initStarted;
      run.finishInit();
      await rejected;
      expect(run.imports).toEqual([HOST_INIT]);
      expect(run.remoteEvaluations).toBe(0);
    }
  );

  it('defers configured-only entry warming without loading an unimported root expose', async () => {
    const run = executeBootstrap(await generateBootstrap('version-first', true, false), true);
    await run.initStarted;
    const beforePublication = [...run.imports];
    run.finishInit();
    await run.completed;
    await run.settleImports();
    expect(beforePublication).toEqual([HOST_INIT]);
    expect(run.remoteValues).toEqual([]);
    expect(run.remoteEvaluations).toBe(1);
  });
});
