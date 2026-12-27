import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  ConfigPluginContext,
  MinimalPluginContextWithoutEnvironment,
  Plugin,
  ResolvedConfig,
  Rollup,
  UserConfig,
  ViteDevServer,
} from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import { pkg, writeFiles } from '../../utils/__tests__/tempProject';
import { buildApp, startDevServer } from '../../utils/__tests__/viteHarness';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import { addUsedShares, generateHostAutoInitCode, getHostAutoInitPath } from '../../virtualModules';
import type { ParseCompletion } from '../pluginModuleParseEnd';
import pluginProxyRemoteEntry from '../pluginProxyRemoteEntry';

const EXPOSES_ID = 'virtual:mf-exposes:__mfe_internal__app__remoteEntry_js';
const TYPES_PACKAGE = '@graphql-typed-document-node/core';

const remotes = Object.fromEntries(
  ['remoteA', 'remoteB'].map((name) => [
    name,
    {
      name,
      type: 'module',
      entry: `http://localhost:3001/${name}/remoteEntry.js`,
      entryGlobalName: name,
      shareScope: 'default',
    },
  ])
);

function startRemote(
  expose: string,
  files: Record<string, string | object>,
  federation: Parameters<typeof startDevServer>[0]['federation'] = {},
  vite: UserConfig = {}
) {
  return startDevServer({
    files,
    federation: {
      filename: 'remoteEntry.js',
      exposes: { './expose': expose },
      remotes,
      ...federation,
    },
    vite,
  });
}

async function loadExposes(server: ViteDevServer) {
  return (await server.transformRequest(EXPOSES_ID))!.code;
}

/** The entry of a page starts the host init module, whose URL is part of the entry's query. */
async function getHostInit(server: ViteDevServer) {
  const html = await server.transformIndexHtml(
    '/',
    '<script type="module" src="/main.js"></script>'
  );
  const entryUrl = /src="([^"]*mf-html-entry-proxy[^"]*)"/.exec(html)![1].replace(/&amp;/g, '&');
  return { entryUrl, initUrl: new URL(entryUrl, 'http://localhost').searchParams.get('init')! };
}

// The dev server serves the host init module under an id that this hook skips, so Vite can't reach it.
async function transformHostInit(
  federation: Parameters<typeof getDefaultMockOptions>[0],
  config: UserConfig = {}
) {
  const options = getDefaultMockOptions(federation);
  const plugin = pluginProxyRemoteEntry({
    options,
    remoteEntryId: 'virtual:mf-remote-entry',
    virtualExposesId: 'virtual:mf-exposes',
  });
  callHook(plugin.config, {} as ConfigPluginContext, config, {
    command: 'serve',
    mode: 'development',
  });
  callHook(
    plugin.configResolved,
    {} as MinimalPluginContextWithoutEnvironment,
    {
      root: '/repo',
      base: '/',
      server: { host: 'localhost', port: 4173 },
      ...config,
    } as unknown as ResolvedConfig
  );
  const result = (await callHook(
    plugin.transform,
    {} as Rollup.TransformPluginContext,
    '',
    getHostAutoInitPath(options)
  )) as { code: string };
  return result.code;
}

function recordResolvedSources(): { sources: string[]; plugin: Plugin } {
  const sources: string[] = [];
  return {
    sources,
    plugin: {
      name: 'record-resolved-sources',
      enforce: 'pre',
      resolveId(source) {
        sources.push(source);
      },
    },
  };
}

describe('pluginProxyRemoteEntry', () => {
  it.each([
    ['a package root', '', true, true, false],
    ['a nested root without a leaf manifest', 'app', true, false, false],
    ['a child package without Start', 'app', false, true, true],
    ['a non-Start app in a package that lists Start', '', false, true, true],
  ] as const)(
    'preserves the correct expose-entry behavior for %s',
    async (_name, root, activeStart, leafManifest, shouldEmit) => {
      const output = await buildApp({
        files: {
          ...(root && leafManifest ? { 'app/package.json': { name: 'plain-vite-app' } } : {}),
          'package.json': { dependencies: { '@tanstack/react-start': '1.169.4' } },
          [join(root, 'index.html')]: '<script type="module" src="/main.js"></script>',
          [join(root, 'main.js')]: `import('./widget.js');`,
          [join(root, 'widget.js')]: 'export default "widget";',
        },
        root,
        federation: { exposes: { './Widget': './widget.js' } },
        vite: { plugins: activeStart ? [{ name: 'tanstack-start-core:config' }] : [] },
      });

      const widget = output.find(
        (file) => file.type === 'chunk' && file.facadeModuleId?.endsWith('/widget.js')
      );

      expect(widget).toMatchObject({ isEntry: shouldEmit });
    }
  );

  it('does not treat an HTML proxy query containing host auto-init as the init module', async () => {
    const server = await startDevServer({ files: { 'main.js': '' } });
    const { entryUrl, initUrl } = await getHostInit(server);

    const entry = await server.transformRequest(entryUrl);
    const init = await server.transformRequest(initUrl);

    expect(init?.code).toContain('virtual:mf-REMOTE_ENTRY_ID');
    expect(entry?.code).not.toContain('virtual:mf-REMOTE_ENTRY_ID');
    expect(entry?.code).toContain('import("/main.js")');
  });

  it('resolves bare imports from the SSR host auto-init module from the plugin package', async () => {
    const server = await startDevServer({});
    const { initUrl } = await getHostInit(server);
    const init = await server.pluginContainer.resolveId(initUrl);
    const runtimePlugin = '@module-federation/dts-plugin/dynamic-remote-type-hints-plugin';

    const resolved = await server.pluginContainer.resolveId(runtimePlugin, init!.id);

    expect(resolved?.id).toMatch(/dts-plugin\/.*dynamic-remote-type-hints-plugin/);
  });

  it('does not re-resolve bare imports from another instance host auto-init module', async () => {
    const server = await startDevServer({ federation: { name: 'owner-host' } });
    const otherServer = await startDevServer({ federation: { name: 'other-host' } });
    const { initUrl } = await getHostInit(otherServer);
    const otherInit = await otherServer.pluginContainer.resolveId(initUrl);

    const resolved = await server.pluginContainer.resolveId(
      '@module-federation/dts-plugin/dynamic-remote-type-hints-plugin',
      otherInit!.id
    );

    expect(resolved).toBeNull();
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
    const server = await startRemote('./widget.js', {
      'widget.js': `export { value } from './store.js';`,
      'store.js': `export { helper as value } from 'remoteA/helpers';`,
    });
    expect(await loadExposes(server)).toMatch(
      /__loadRemote__remoteA_mf_1_helpers__mf_owner__\d+__loadRemote__/
    );

    writeFiles(server.config.root, {
      'store.js': `export { helper as value } from 'remoteA/changed';`,
    });
    server.moduleGraph.invalidateAll();
    expect(await loadExposes(server)).not.toContain('__loadRemote__remoteA_mf_1_changed');

    server.watcher.emit('change', join(server.config.root, 'store.js'));
    await vi.waitFor(async () => {
      server.moduleGraph.invalidateAll();
      expect(await loadExposes(server)).toContain('__loadRemote__remoteA_mf_1_changed');
    });
  });

  it.each([
    ['version-first', true],
    ['loaded-first', false],
  ] as const)(
    'reads nested remote dependencies from the build graph under %s',
    async (shareStrategy, followsDynamicImports) => {
      const output = await buildApp({
        files: {
          'index.html': '<script type="module" src="/main.js"></script>',
          'main.js': 'console.log("app");',
          'widget.js': `
            import store from './store.js';
            import dep from 'dep';
            export default [store, dep, () => import('./page.js'), () => import('remoteA/lazy')];
          `,
          'store.js': `import './widget.js'; export default 'store';`,
          'page.js': `export { default } from 'remoteA/page';`,
          ...pkg(
            'dep',
            { type: 'module', main: 'index.js' },
            { 'index.js': `export { default } from 'remoteA/dep';` }
          ),
        },
        federation: {
          filename: 'remoteEntry.js',
          shareStrategy,
          exposes: { './widget': './widget.js' },
          remotes,
        },
        vite: {
          plugins: [
            {
              // Added while building, so only the build graph knows this import.
              name: 'add-remote-import',
              transform: (code, id) =>
                id.endsWith('/store.js') ? `import 'remoteA/helpers';${code}` : undefined,
            },
          ],
        },
      });

      const exposes = output
        .flatMap((file) => (file.type === 'chunk' ? Object.entries(file.modules) : []))
        .find(([id]) => id === EXPOSES_ID)![1].code;

      expect(exposes).toContain('__loadRemote__remoteA_mf_1_helpers__mf_owner__');
      expect(exposes).not.toContain('__loadRemote__remoteA_mf_1_lazy');
      expect(exposes).not.toContain('__loadRemote__remoteA_mf_1_dep');
      expect(exposes!.includes('__loadRemote__remoteA_mf_1_page')).toBe(followsDynamicImports);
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
    const server = await startRemote('./widget.js', {
      'widget.js': `
        import { helper } from 'remoteA/shared/helpers';
        export const eager = helper;
        export const lazy = () => import('remoteB/heavy');
        export const alsoLazy = () => import('remoteA/shared/helpers');
      `,
    });

    const exposes = await loadExposes(server);

    expect(exposes).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
    expect(exposes).not.toContain('__loadRemote__remoteB_mf_1_heavy');
  });

  it.each([
    ['loaded-first', false],
    ['version-first', true],
  ] as const)(
    'under %s, preflights remotes behind a local import() only when the lazy chunk cannot wait for them itself',
    async (shareStrategy, preflightsLazyRemote) => {
      const server = await startRemote(
        './route.js',
        {
          'route.js': `export default () => import('./page.js');`,
          'page.js': `export { helper } from 'remoteA/shared/helpers';`,
        },
        { shareStrategy }
      );

      const exposes = await loadExposes(server);

      expect(exposes.includes('__loadRemote__remoteA_mf_1_shared_mf_1_helpers')).toBe(
        preflightsLazyRemote
      );
    }
  );

  it('does not resolve type-only imports while collecting remote dependencies', async () => {
    const { sources, plugin } = recordResolvedSources();
    const server = await startRemote(
      './document.ts',
      {
        'document.ts': `
          import type { TypedDocumentNode } from '${TYPES_PACKAGE}';
          import { helper } from 'remoteA/shared/helpers';
          export const document = helper as unknown as TypedDocumentNode;
        `,
      },
      {},
      { plugins: [plugin] }
    );

    const exposes = await loadExposes(server);

    expect(exposes).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
    expect(sources).not.toContain(TYPES_PACKAGE);
  });

  it('does not scan expose dependencies when no remotes are configured', async () => {
    const { sources, plugin } = recordResolvedSources();
    const server = await startRemote(
      './widget.js',
      { 'widget.js': `import './store.js';`, 'store.js': '' },
      { remotes: {} },
      { plugins: [plugin] }
    );

    const exposes = await loadExposes(server);

    expect(exposes).not.toContain('__loadRemote__');
    expect(exposes).toContain('/widget.js');
    expect(sources).not.toContain('./store.js');
  });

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
    const server = await startRemote('./document.ts', {
      ...pkg(TYPES_PACKAGE, { exports: { './types': './index.d.ts' } }),
      'document.ts': `
        import { TypedDocumentNode } from '${TYPES_PACKAGE}';
        import { helper } from 'remoteA/shared/helpers';
        export const document = helper as unknown as TypedDocumentNode;
      `,
    });
    await expect(
      server.pluginContainer.resolveId(TYPES_PACKAGE, join(server.config.root, 'document.ts'))
    ).rejects.toThrow('is not exported');

    expect(await loadExposes(server)).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
  });

  it.each(['component.vue', 'component.svelte'])(
    'only scans script blocks of %s for remote dependencies',
    async (component) => {
      const server = await startRemote(`./${component}`, {
        [component]: readFileSync(
          `integration/fixtures/nested-remote-transitive/${component}`,
          'utf-8'
        ),
      });

      const exposes = await loadExposes(server);

      expect(exposes).toContain('__loadRemote__remoteA_mf_1_shared_mf_1_helpers');
      expect(exposes).toContain('__loadRemote__remoteA_mf_1_module_mf_2_setup');
      expect(exposes).not.toContain('__loadRemote__remoteB');
    }
  );

  it('uses an inlined data-URL origin for dev host init in SSR/module-runner contexts, protocol relative fallback origin otherwise', async () => {
    const code = await transformHostInit(
      { filename: 'remoteEntry.js' },
      { server: { host: '0.0.0.0', port: 4173 } }
    );

    expect(code).toContain(
      `const origin = typeof window !== 'undefined' && (true) ? window.origin : "//localhost:4173"`
    );
    expect(code).toContain(
      `const remoteEntryImport = typeof window !== 'undefined' ? origin + "/remoteEntry.js" : "data:text/javascript,export%20async%20function%20init()%7Breturn%20%7BloadRemote%3Aasync()%3D%3E(%7B%7D)%2CloadShare%3Aasync()%3D%3E(%7B%7D)%7D%7D"`
    );
  });

  it.each([
    ['::', '//localhost:4173'],
    ['::1', '//[::1]:4173'],
  ] as const)(
    'uses a valid protocol-relative fallback origin when server.host is %s',
    async (host, expectedOrigin) => {
      const code = await transformHostInit({}, { server: { host, port: 4173 } });

      expect(code).toContain(
        `const origin = typeof window !== 'undefined' && (true) ? window.origin : ${JSON.stringify(expectedOrigin)}`
      );
    }
  );

  it('uses a dev-safe filename for hash-pattern host init remote entry imports', async () => {
    const code = await transformHostInit({ filename: 'remoteEntry-[hash]', publicPath: '/cdn' });

    expect(code).toContain('origin + "/cdn/remoteEntry.js"');
    expect(code).not.toContain('remoteEntry-[hash]');
  });

  it.each([
    ['/cdn', 'origin + "/cdn/remoteEntry.js"'],
    ['/cdn/', 'origin + "/cdn/remoteEntry.js"'],
    ['/', 'origin + "/remoteEntry.js"'],
    ['https://cdn.example.com/assets', '"https://cdn.example.com/assets/remoteEntry.js"'],
    ['https://cdn.example.com/assets/', '"https://cdn.example.com/assets/remoteEntry.js"'],
  ])('resolves publicPath %s for dev host init', async (publicPath, expected) => {
    const code = await transformHostInit({ filename: 'remoteEntry.js', publicPath });

    expect(code).toContain(`const remoteEntryImport = typeof window !== 'undefined' ? ${expected}`);
  });

  it('uses an explicitly configured Vite base for dev host init', async () => {
    const code = await transformHostInit({ filename: 'remoteEntry.js' }, { base: '/bbb/' });

    expect(code).toContain('origin + "/bbb/remoteEntry.js"');
  });
});
