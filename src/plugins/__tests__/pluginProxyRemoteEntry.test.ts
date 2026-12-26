import type {
  ConfigPluginContext,
  MinimalPluginContextWithoutEnvironment,
  ResolvedConfig,
  Rollup,
} from 'vite';
import { resolve, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import {
  addUsedShares,
  generateHostAutoInitCode,
  getHostAutoInitPath,
  getRemoteVirtualModule,
} from '../../virtualModules';
import type { ParseCompletion } from '../pluginModuleParseEnd';
import pluginProxyRemoteEntry from '../pluginProxyRemoteEntry';

describe('pluginProxyRemoteEntry', () => {
  it.each([
    ['a package root', '.', true, true, false],
    ['a nested root without a leaf manifest', 'app', true, false, false],
    ['a child package without Start', 'app', false, true, true],
    ['a non-Start app in a package that lists Start', '.', false, true, true],
  ] as const)(
    'preserves the correct expose-entry behavior for %s',
    async (_name, rootPath, activeStart, leafManifest, shouldEmit) => {
      const packageRoot = mkdtempSync(join(tmpdir(), 'mf-start-root-'));
      const root = resolve(packageRoot, rootPath);
      mkdirSync(root, { recursive: true });
      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({ dependencies: { '@tanstack/react-start': '1.169.4' } })
      );
      if (root !== packageRoot && leafManifest) {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'plain-vite-app' }));
      }
      const options = normalizeModuleFederationOptions({
        name: 'remote',
        exposes: { './Widget': './src/Widget.tsx' },
      });
      const plugin = pluginProxyRemoteEntry({
        options,
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
      });
      const emitted: unknown[] = [];
      const exposedId = join(root, 'src/Widget.tsx');
      const context = {
        resolve: async () => ({ id: exposedId }),
        emitFile: (file: unknown) => {
          emitted.push(file);
          return 'expose';
        },
      } as unknown as Rollup.PluginContext;
      try {
        callHook(
          plugin.config,
          {} as ConfigPluginContext,
          {},
          { command: 'build', mode: 'production' }
        );
        callHook(
          plugin.configResolved,
          {} as MinimalPluginContextWithoutEnvironment,
          {
            root,
            base: '/',
            plugins: activeStart ? [{ name: 'tanstack-start-core:config' }] : [],
          } as unknown as ResolvedConfig
        );

        await callHook(plugin.buildStart, context, {} as Rollup.NormalizedInputOptions);

        expect(emitted).toEqual(shouldEmit ? [{ type: 'chunk', id: exposedId }] : []);
      } finally {
        rmSync(packageRoot, { recursive: true, force: true });
      }
    }
  );

  it('does not treat an HTML proxy query containing host auto-init as the init module', async () => {
    normalizeModuleFederationOptions({ name: 'test' });
    const options = getDefaultMockOptions();
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });
    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );

    const proxyId = `\0virtual:mf-html-entry-proxy?init=${encodeURIComponent(getHostAutoInitPath(options))}&entry=%2Fsrc%2Fmain.jsx`;
    expect(
      await callHook(plugin.resolveId, {} as Rollup.PluginContext, proxyId, undefined, {
        isEntry: false,
      })
    ).toBeUndefined();
    expect(await callHook(plugin.load, {} as Rollup.PluginContext, proxyId)).toBeUndefined();
  });

  it('resolves bare imports from the SSR host auto-init module from the plugin package', async () => {
    const options = getDefaultMockOptions();
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });
    const resolve = vi.fn(async (source: string) => ({ id: `resolved:${source}` }));
    const context = { resolve } as unknown as Rollup.PluginContext;
    const runtimePlugin = '@module-federation/dts-plugin/dynamic-remote-type-hints-plugin';

    await expect(
      callHook(plugin.resolveId, context, runtimePlugin, getHostAutoInitPath(options), {
        isEntry: false,
      })
    ).resolves.toEqual({ id: `resolved:${runtimePlugin}` });
    expect(resolve).toHaveBeenCalledWith(
      runtimePlugin,
      expect.stringContaining('pluginProxyRemoteEntry'),
      { skipSelf: true }
    );
  });

  it('does not re-resolve bare imports from another instance host auto-init module', async () => {
    const options = normalizeModuleFederationOptions({ name: 'owner-host' } as any);
    const otherOptions = normalizeModuleFederationOptions({ name: 'other-host' } as any);
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });
    const resolve = vi.fn(async (source: string) => ({ id: `resolved:${source}` }));
    const context = { resolve } as unknown as Rollup.PluginContext;

    await expect(
      callHook(
        plugin.resolveId,
        context,
        'some-runtime-plugin',
        getHostAutoInitPath(otherOptions),
        {
          isEntry: false,
        }
      )
    ).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('keeps dev host-init shared seeds bound to their owning options', () => {
    const optionsA = normalizeModuleFederationOptions({
      name: 'tenant-a',
      shared: { react: { import: false } },
    });
    addUsedShares('react', optionsA);
    const optionsB = normalizeModuleFederationOptions({
      name: 'tenant-b',
      shared: { vue: { import: false } },
    });
    addUsedShares('vue', optionsB);

    const codeA = generateHostAutoInitCode('remoteEntryImport', 'serve', optionsA);

    expect(codeA).toContain('"tenant-a"');
    expect(codeA).toMatch(/await import\("[^"]*\/react\/index\.js"\)/);
    expect(codeA).not.toContain('"tenant-b"');
    expect(codeA).not.toContain('import("vue")');
  });

  it('keeps an equal-version singleton seed instead of splitting its dependency graph', () => {
    const options = normalizeModuleFederationOptions({
      name: 'host',
      shared: { react: { singleton: true } },
    });
    addUsedShares('react', options);

    const code = generateHostAutoInitCode('remoteEntryImport', 'build', options);

    expect(code).toContain('(version) => version !== share.version');
    expect(code).toContain(
      `!__mfHasAlternativeSharedVersion(pkg, share) &&
                        (share.shareConfig?.singleton ||`
    );
  });

  it('refreshes nested remote dependencies before generating virtual exposes', async () => {
    normalizeModuleFederationOptions({ name: 'test' });
    const expose = resolve('integration/fixtures/nested-remote-transitive/exposed-widget.js');
    const store = resolve('integration/fixtures/nested-remote-transitive/store.js');
    const plugin = pluginProxyRemoteEntry({
      options: getDefaultMockOptions({
        exposes: { './widget': { import: expose } as any },
        remotes: {
          remoteA: {
            name: 'remoteA',
            entry: 'http://localhost:3001/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteA',
            shareScope: 'default',
          },
        },
      }),
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });

    let exposeResolveCalls = 0;
    const context = {
      resolve: async (source: string) => {
        if (source === expose) {
          exposeResolveCalls += 1;
          return { id: expose };
        }
        if (source === './store.js') return { id: store };
        return undefined;
      },
    } as any;

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

    expect(generated).toMatch(
      /__loadRemote__remoteA_mf_1_shared_mf_1_helpers__mf_owner__\d+__loadRemote__/
    );
    await callHook(plugin.load, context, 'virtual:mf-exposes');
    expect(exposeResolveCalls).toBe(1);

    callHook(plugin.watchChange, context, store, { event: 'update' });
    await callHook(plugin.transform, context, '', 'virtual:mf-exposes');
    expect(exposeResolveCalls).toBe(2);
  });

  it.each([
    ['version-first', true],
    ['loaded-first', false],
  ] as const)(
    'reads nested remote dependencies from the build graph under %s',
    async (shareStrategy, followsDynamicImports) => {
      const options = getDefaultMockOptions({
        shareStrategy,
        exposes: { './widget': { import: '/src/widget.js' } as any },
        remotes: {
          remoteA: {
            name: 'remoteA',
            entry: 'http://localhost:3001/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteA',
            shareScope: 'default',
          },
        },
      });
      const remoteId = (request: string) =>
        getRemoteVirtualModule(request, 'build', false, 'unified', options).getResolvedId();

      const graph: Record<string, { importedIds: string[]; dynamicallyImportedIds: string[] }> = {
        '/src/widget.js': {
          importedIds: ['/src/store.js', '/node_modules/dep/index.js'],
          dynamicallyImportedIds: ['/src/page.js', remoteId('remoteA/lazy')],
        },
        '/src/store.js': {
          importedIds: ['/src/widget.js', remoteId('remoteA/helpers')],
          dynamicallyImportedIds: [],
        },
        '/src/page.js': { importedIds: [remoteId('remoteA/page')], dynamicallyImportedIds: [] },
        '/node_modules/dep/index.js': {
          importedIds: [remoteId('remoteA/dep')],
          dynamicallyImportedIds: [],
        },
      };

      const resolvedSources: string[] = [];
      const context = {
        resolve: async (source: string) => {
          resolvedSources.push(source);
          return { id: source };
        },
        getModuleInfo: (id: string) => graph[id] ?? null,
      } as any;

      const plugin = pluginProxyRemoteEntry({
        options,
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
        getParsePromise: async () => ({ complete: true, reason: 'graph-complete' }),
      });

      callHook(
        plugin.config,
        {} as ConfigPluginContext,
        {},
        { command: 'build', mode: 'production' }
      );
      const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

      expect(generated).toContain('__loadRemote__remoteA_mf_1_helpers__mf_owner__');
      expect(generated).not.toContain('__loadRemote__remoteA_mf_1_lazy');
      expect(generated).not.toContain('__loadRemote__remoteA_mf_1_dep');
      expect(String(generated).includes('__loadRemote__remoteA_mf_1_page')).toBe(
        followsDynamicImports
      );
      expect(resolvedSources).toEqual(['/src/widget.js']);
    }
  );

  it.each<[string, ParseCompletion]>([
    ['the build graph is incomplete', { complete: false, reason: 'idle-timeout' }],
    ['the build graph does not contain them', { complete: true, reason: 'graph-complete' }],
  ])('scans expose sources when %s', async (_condition, completion) => {
    const expose = resolve('integration/fixtures/nested-remote-transitive/mixed-imports.js');
    const plugin = pluginProxyRemoteEntry({
      options: getDefaultMockOptions({
        exposes: { './widget': { import: expose } as any },
        remotes: {
          remoteA: {
            name: 'remoteA',
            entry: 'http://localhost:3001/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteA',
            shareScope: 'default',
          },
        },
      }),
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
      getParsePromise: async () => completion,
    });

    const context = {
      resolve: async (source: string) => (source === expose ? { id: expose } : undefined),
      getModuleInfo: () => null,
    } as any;

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'build', mode: 'production' }
    );
    const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

    expect(generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
  });

  it('preflights static remote imports but leaves dynamic remote imports lazy', async () => {
    const expose = resolve('integration/fixtures/nested-remote-transitive/mixed-imports.js');
    const plugin = pluginProxyRemoteEntry({
      options: getDefaultMockOptions({
        exposes: { './widget': { import: expose } as any },
        remotes: {
          remoteA: {
            name: 'remoteA',
            entry: 'http://localhost:3001/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteA',
            shareScope: 'default',
          },
          remoteB: {
            name: 'remoteB',
            entry: 'http://localhost:3002/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteB',
            shareScope: 'default',
          },
        },
      }),
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });
    const context = {
      resolve: async (source: string) => (source === expose ? { id: expose } : undefined),
    } as any;

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

    expect(generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
    expect(generated).not.toContain('__loadRemote__remoteB_mf_1_heavy');
  });

  it.each([
    ['loaded-first', false],
    ['version-first', true],
  ] as const)(
    'under %s, preflights remotes behind a local import() only when the lazy chunk cannot wait for them itself',
    async (shareStrategy, preflightsLazyRemote) => {
      const expose = resolve('integration/fixtures/nested-remote-transitive/lazy-route-expose.js');
      const page = resolve('integration/fixtures/nested-remote-transitive/lazy-page.js');
      const plugin = pluginProxyRemoteEntry({
        options: getDefaultMockOptions({
          shareStrategy,
          exposes: { './route': { import: expose } as any },
          remotes: {
            remoteA: {
              name: 'remoteA',
              entry: 'http://localhost:3001/remoteEntry.js',
              type: 'module',
              entryGlobalName: 'remoteA',
              shareScope: 'default',
            },
          },
        }),
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
      });
      const context = {
        resolve: async (source: string) => {
          if (source === expose) return { id: expose };
          if (source === './lazy-page.js') return { id: page };
          return undefined;
        },
      } as any;

      callHook(
        plugin.config,
        {} as ConfigPluginContext,
        {},
        { command: 'serve', mode: 'development' }
      );
      const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

      const lazyRemote = '__loadRemote__remoteA_mf_1_shared_mf_1_helpers';
      if (preflightsLazyRemote) expect(generated).toContain(lazyRemote);
      else expect(generated).not.toContain(lazyRemote);
    }
  );

  it('does not resolve type-only imports while collecting remote dependencies', async () => {
    const expose = resolve('integration/fixtures/nested-remote-transitive/type-only-import.ts');
    const resolvedSources: string[] = [];
    const plugin = pluginProxyRemoteEntry({
      options: getDefaultMockOptions({
        exposes: { './document': { import: expose } as any },
        remotes: {
          remoteA: {
            name: 'remoteA',
            entry: 'http://localhost:3001/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteA',
            shareScope: 'default',
          },
        },
      }),
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });
    const context = {
      resolve: async (source: string) => {
        resolvedSources.push(source);
        return source === expose ? { id: expose } : undefined;
      },
    } as any;

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

    expect(generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
    expect(resolvedSources).not.toContain('@graphql-typed-document-node/core');
  });

  it.each(['buildStart', 'load'] as const)(
    'does not scan expose dependencies from %s when no remotes are configured',
    async (hook) => {
      const expose = resolve('integration/fixtures/nested-remote-transitive/type-only-import.ts');
      const resolvedSources: string[] = [];
      const plugin = pluginProxyRemoteEntry({
        options: getDefaultMockOptions({
          exposes: { './document': { import: expose } as any },
          remotes: {},
        }),
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
      });
      const context = {
        resolve: async (source: string) => {
          resolvedSources.push(source);
          return source === expose ? { id: expose } : undefined;
        },
      } as any;

      callHook(
        plugin.config,
        {} as ConfigPluginContext,
        {},
        { command: 'serve', mode: 'development' }
      );
      if (hook === 'buildStart') {
        await callHook(plugin.buildStart, context, {} as any);
        expect(resolvedSources).toStrictEqual([]);
      }
      const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

      expect(generated).not.toContain('__loadRemote__');
      expect(resolvedSources).toStrictEqual([]);
    }
  );

  describe('collecting remote dependencies while the dev server starts', () => {
    const expose = resolve('integration/fixtures/nested-remote-transitive/type-only-import.ts');

    const createServePlugin = () => {
      const plugin = pluginProxyRemoteEntry({
        options: getDefaultMockOptions({
          exposes: { './document': { import: expose } as any },
          remotes: {
            remoteA: {
              name: 'remoteA',
              entry: 'http://localhost:3001/remoteEntry.js',
              type: 'module',
              entryGlobalName: 'remoteA',
              shareScope: 'default',
            },
          },
        }),
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
      });
      callHook(
        plugin.config,
        {} as ConfigPluginContext,
        {},
        { command: 'serve', mode: 'development' }
      );
      return plugin;
    };

    it('lets the server start and makes the exposes module wait', async () => {
      const plugin = createServePlugin();
      let releaseResolve = () => {};
      const resolveReleased = new Promise<void>((release) => {
        releaseResolve = release;
      });
      const context = {
        resolve: async (source: string) => {
          await resolveReleased;
          return source === expose ? { id: expose } : undefined;
        },
      } as any;

      await callHook(plugin.buildStart, context, {} as any);
      const generated = callHook(plugin.load, context, 'virtual:mf-exposes');
      releaseResolve();

      expect(await generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
    });

    it('retries in the exposes module after a failure', async () => {
      const plugin = createServePlugin();
      const resolveExpose = vi
        .fn(async (source: string) => (source === expose ? { id: expose } : undefined))
        .mockRejectedValueOnce(new Error('server closed'));
      const context = { resolve: resolveExpose } as any;

      await callHook(plugin.buildStart, context, {} as any);
      await new Promise((settled) => setTimeout(settled));
      const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

      expect(generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
    });
  });

  it('skips imports the resolver throws on while collecting remote dependencies', async () => {
    const expose = resolve(
      'integration/fixtures/nested-remote-transitive/value-style-type-only-import.ts'
    );
    const plugin = pluginProxyRemoteEntry({
      options: getDefaultMockOptions({
        exposes: { './document': { import: expose } as any },
        remotes: {
          remoteA: {
            name: 'remoteA',
            entry: 'http://localhost:3001/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remoteA',
            shareScope: 'default',
          },
        },
      }),
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });
    const context = {
      resolve: async (source: string) => {
        if (source === expose) return { id: expose };
        if (source === '@graphql-typed-document-node/core') {
          throw new Error(
            'Failed to resolve entry for package "@graphql-typed-document-node/core"'
          );
        }
        return undefined;
      },
    } as any;

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

    expect(generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
  });

  it.each(['component.vue', 'component.svelte'])(
    'only scans script blocks of %s for remote dependencies',
    async (component) => {
      const expose = resolve(`integration/fixtures/nested-remote-transitive/${component}`);
      const plugin = pluginProxyRemoteEntry({
        options: getDefaultMockOptions({
          exposes: { './component': { import: expose } as any },
          remotes: {
            remoteA: {
              name: 'remoteA',
              entry: 'http://localhost:3001/remoteEntry.js',
              type: 'module',
              entryGlobalName: 'remoteA',
              shareScope: 'default',
            },
            remoteB: {
              name: 'remoteB',
              entry: 'http://localhost:3002/remoteEntry.js',
              type: 'module',
              entryGlobalName: 'remoteB',
              shareScope: 'default',
            },
          },
        }),
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
      });
      const context = {
        resolve: async (source: string) => (source === expose ? { id: expose } : undefined),
      } as any;

      callHook(
        plugin.config,
        {} as ConfigPluginContext,
        {},
        { command: 'serve', mode: 'development' }
      );
      const generated = await callHook(plugin.load, context, 'virtual:mf-exposes');

      expect(generated).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
      expect(generated).toContain('__loadRemote__remoteA_mf_1_module_mf_2_setup');
      expect(generated).not.toContain('__loadRemote__remoteB');
    }
  );

  it('uses an inlined data-URL origin for dev host init in SSR/module-runner contexts, protocol relative fallback origin otherwise', async () => {
    normalizeModuleFederationOptions({ name: 'test' });
    const options = getDefaultMockOptions({ filename: 'remoteEntry.js' });
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    callHook(
      plugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        root: '/repo',
        base: '/',
        server: { host: '0.0.0.0', port: 4173 },
      } as unknown as ResolvedConfig
    );

    const result = (await callHook(
      plugin.transform,
      {} as Rollup.TransformPluginContext,
      '',
      getHostAutoInitPath(options)
    )) as {
      code: string;
    };

    expect(result.code).toContain(
      `const origin = typeof window !== 'undefined' && (true) ? window.origin : "//localhost:4173"`
    );
    expect(result.code).toContain(
      `const remoteEntryImport = typeof window !== 'undefined' ? origin + "/remoteEntry.js" : "data:text/javascript,export%20async%20function%20init()%7Breturn%20%7BloadRemote%3Aasync()%3D%3E(%7B%7D)%2CloadShare%3Aasync()%3D%3E(%7B%7D)%7D%7D"`
    );
  });

  it.each([
    ['::', '//localhost:4173'],
    ['::1', '//[::1]:4173'],
  ] as const)(
    'uses a valid protocol-relative fallback origin when server.host is %s',
    async (host, expectedOrigin) => {
      normalizeModuleFederationOptions({ name: 'test' });
      const options = getDefaultMockOptions({ filename: 'remoteEntry.js' });
      const plugin = pluginProxyRemoteEntry({
        options,
        remoteEntryId: 'virtual:mf-remote-entry',
        virtualExposesId: 'virtual:mf-exposes',
      });

      callHook(
        plugin.config,
        {} as ConfigPluginContext,
        {},
        { command: 'serve', mode: 'development' }
      );
      callHook(
        plugin.configResolved,
        {} as MinimalPluginContextWithoutEnvironment,
        {
          root: '/repo',
          base: '/',
          server: { host, port: 4173 },
        } as unknown as ResolvedConfig
      );

      const result = (await callHook(
        plugin.transform,
        {} as Rollup.TransformPluginContext,
        '',
        getHostAutoInitPath(options)
      )) as {
        code: string;
      };

      expect(result.code).toContain(
        `const origin = typeof window !== 'undefined' && (true) ? window.origin : ${JSON.stringify(expectedOrigin)}`
      );
    }
  );

  it('uses a dev-safe filename for hash-pattern host init remote entry imports', async () => {
    normalizeModuleFederationOptions({ name: 'test' });
    const options = getDefaultMockOptions({ filename: 'remoteEntry-[hash]', publicPath: '/cdn' });
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    callHook(
      plugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        root: '/repo',
        base: '/',
        server: { host: '0.0.0.0', port: 4173 },
      } as unknown as ResolvedConfig
    );

    const result = (await callHook(
      plugin.transform,
      {} as Rollup.TransformPluginContext,
      '',
      getHostAutoInitPath(options)
    )) as {
      code: string;
    };

    expect(result.code).toContain('origin + "/cdn/remoteEntry.js"');
    expect(result.code).not.toContain('remoteEntry-[hash]');
  });

  it.each([
    ['/cdn', 'origin + "/cdn/remoteEntry.js"'],
    ['/cdn/', 'origin + "/cdn/remoteEntry.js"'],
    ['/', 'origin + "/remoteEntry.js"'],
    ['https://cdn.example.com/assets', '"https://cdn.example.com/assets/remoteEntry.js"'],
    ['https://cdn.example.com/assets/', '"https://cdn.example.com/assets/remoteEntry.js"'],
  ])('resolves publicPath %s for dev host init', async (publicPath, expected) => {
    normalizeModuleFederationOptions({ name: 'test' });
    const options = getDefaultMockOptions({ publicPath });
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    callHook(
      plugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        root: '/repo',
        base: '/',
        server: { host: '0.0.0.0', port: 4173 },
      } as unknown as ResolvedConfig
    );

    const result = (await callHook(
      plugin.transform,
      {} as Rollup.TransformPluginContext,
      '',
      getHostAutoInitPath(options)
    )) as { code: string };

    expect(result.code).toContain(
      `const remoteEntryImport = typeof window !== 'undefined' ? ${expected}`
    );
  });

  it('uses an explicitly configured Vite base for dev host init', async () => {
    const options = getDefaultMockOptions({ filename: 'remoteEntry.js' });
    const plugin = pluginProxyRemoteEntry({
      options,
      remoteEntryId: 'virtual:mf-remote-entry',
      virtualExposesId: 'virtual:mf-exposes',
    });

    callHook(
      plugin.config,
      {} as ConfigPluginContext,
      { base: '/bbb/' },
      { command: 'serve', mode: 'development' }
    );
    callHook(
      plugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        root: '/repo',
        base: '/bbb/',
        server: { host: 'localhost', port: 4173 },
      } as unknown as ResolvedConfig
    );

    const result = (await callHook(
      plugin.transform,
      {} as Rollup.TransformPluginContext,
      '',
      getHostAutoInitPath(options)
    )) as { code: string };

    expect(result.code).toContain('origin + "/bbb/remoteEntry.js"');
  });
});
