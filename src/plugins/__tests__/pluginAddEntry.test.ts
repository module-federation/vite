import fs from 'fs';
import { SourceMap, type SourceMapPayload } from 'module';
import os from 'os';
import path from 'path';
import { escapeRegExp } from '../../utils/regexEscape';
import type {
  ConfigEnv,
  ConfigPluginContext,
  Environment,
  IndexHtmlTransformContext,
  IndexHtmlTransformResult,
  MinimalPluginContextWithoutEnvironment,
  ResolvedConfig,
  Rollup,
  UserConfig,
  ViteDevServer,
} from 'vite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toSafeJsLiteral } from '../../utils/serializeRuntimeOptions';
import { toViteEncodedId, VITE_ID_PREFIX } from '../../utils/VirtualModule';

const mockHasPackageDependency = vi.hoisted(() => vi.fn((_pkg: string) => true));

vi.mock('../../utils/packageUtils', async () => {
  const actual = await vi.importActual<typeof import('../../utils/packageUtils')>(
    '../../utils/packageUtils'
  );
  return {
    ...actual,
    hasPackageDependency: mockHasPackageDependency,
    packageNameEncode: (name: string) => name,
  };
});

const mockMfOptions = vi.hoisted(() => ({
  shareStrategy: 'version-first' as 'version-first' | 'loaded-first',
}));
// One object for the whole file: used-remote state is keyed by the options object.
const mockNormalizedOptions: NormalizedModuleFederationOptions = {
  ...getDefaultMockOptions({ internalName: 'host', name: 'host' }),
  get shareStrategy() {
    return mockMfOptions.shareStrategy;
  },
};

import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import {
  addUsedRemote,
  ensureUsedRemote,
  getUsedRemotesMap,
  markDynamicRemote,
  markPreloadRemote,
  markStaticRemote,
} from '../../virtualModules/virtualRemotes';
import { addUsedShares } from '../../virtualModules/virtualRemoteEntry';
import type { NormalizedModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import addEntry from '../pluginAddEntry';

type AddEntryPlugin = ReturnType<typeof addEntry>[number];
type EnvironmentHookContext = {
  environment?: Pick<Environment, 'name'> & {
    config: Pick<Environment['config'], 'consumer'>;
  };
};

function runConfig(
  plugin: AddEntryPlugin,
  ctx: ConfigPluginContext,
  config: UserConfig,
  env: ConfigEnv
): void {
  callHook(plugin.config, ctx, config, env);
}

function runConfigResolved(plugin: AddEntryPlugin, config: ResolvedConfig): void {
  if (!plugin.configResolved) throw new Error(`${plugin.name} configResolved hook not found`);
  callHook(plugin.configResolved, {} as MinimalPluginContextWithoutEnvironment, config);
}

async function runTransform(
  plugin: AddEntryPlugin,
  code: string,
  id: string,
  ctx: EnvironmentHookContext = {}
) {
  if (!plugin.transform) throw new Error(`${plugin.name} transform hook not found`);
  return await callHook(plugin.transform, ctx as Rollup.TransformPluginContext, code, id);
}

async function runTransformIndexHtml(
  plugin: AddEntryPlugin,
  html: string,
  ctx: IndexHtmlTransformContext
): Promise<void | IndexHtmlTransformResult> {
  if (!plugin.transformIndexHtml)
    throw new Error(`${plugin.name} transformIndexHtml hook not found`);
  return await callHook(
    plugin.transformIndexHtml,
    {} as MinimalPluginContextWithoutEnvironment,
    html,
    ctx
  );
}

async function runLoad(plugin: AddEntryPlugin, id: string) {
  if (!plugin.load) throw new Error(`${plugin.name} load hook not found`);
  return await callHook(plugin.load, {} as Rollup.PluginContext, id);
}

function runConfigureServer(plugin: AddEntryPlugin, server: ViteDevServer): void {
  if (!plugin.configureServer) throw new Error(`${plugin.name} configureServer hook not found`);
  callHook(plugin.configureServer, {} as MinimalPluginContextWithoutEnvironment, server);
}

function runBuildStart(
  plugin: AddEntryPlugin,
  ctx: Rollup.PluginContext,
  options: Rollup.NormalizedInputOptions
): void {
  if (!plugin.buildStart) throw new Error(`${plugin.name} buildStart hook not found`);
  callHook(plugin.buildStart, ctx, options);
}

function runCloseBundle(plugin: AddEntryPlugin): void {
  if (!plugin.closeBundle) throw new Error(`${plugin.name} closeBundle hook not found`);
  callHook(plugin.closeBundle, {} as Rollup.PluginContext);
}

function runGenerateBundle(
  plugin: AddEntryPlugin,
  ctx: Rollup.PluginContext,
  outputOptions: Rollup.NormalizedOutputOptions,
  bundle: Rollup.OutputBundle,
  isWrite = false
): void {
  if (!plugin.generateBundle) throw new Error(`${plugin.name} generateBundle hook not found`);
  callHook(plugin.generateBundle, ctx, outputOptions, bundle, isWrite);
}

function hostOptions() {
  return mockNormalizedOptions as unknown as NormalizedModuleFederationOptions;
}

function clearUsedRemotes() {
  const usedRemotesMap = getUsedRemotesMap(hostOptions());
  for (const remoteKey of Object.keys(usedRemotesMap)) {
    delete usedRemotesMap[remoteKey];
  }
}

describe('pluginAddEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHasPackageDependency.mockImplementation(() => true);
    mockMfOptions.shareStrategy = 'version-first';
    clearUsedRemotes();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const testCase of [
    {
      name: 'injects host init into vinext browser entry during build',
      id: 'virtual:vinext-app-browser-entry',
      shouldInject: true,
    },
    {
      name: 'does not inject host init into unrelated virtual entries during build',
      id: 'virtual:some-other-entry',
      shouldInject: false,
    },
  ]) {
    it(testCase.name, async () => {
      const plugins = addEntry({
        entryName: 'hostInit',
        entryPath: '/virtual/hostInit.js',
        inject: 'html',
        federationOptions: mockNormalizedOptions,
      });

      const buildPlugin = plugins[1];
      const result = (await runTransform(
        buildPlugin,
        'export const browserEntry = true;',
        testCase.id
      )) as { code: string } | undefined;

      if (testCase.shouldInject) {
        expect(result?.code).toContain('import "/virtual/hostInit.js";');
        expect(result?.code).toContain('export const browserEntry = true;');
        return;
      }

      expect(result).toBeUndefined();
    });
  }

  it('does not inject twice when the import already exists', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const originalCode = 'import "/virtual/hostInit.js";\nexport const browserEntry = true;';
    const result = await runTransform(
      buildPlugin,
      originalCode,
      'virtual:vinext-app-browser-entry'
    );

    expect(result).toBeUndefined();
  });

  it('injects host init into a custom client environment among multiple clients', async () => {
    const root = '/repo';
    const entry = path.join(root, 'src/main.tsx');
    const plugin = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    })[1];
    const environment = {
      environment: { name: 'federation', config: { consumer: 'client' } },
    } satisfies EnvironmentHookContext;

    runConfigResolved(plugin, {
      root,
      base: '/',
      command: 'build',
      build: { rollupOptions: {} },
      environments: {
        client: {
          consumer: 'client',
          build: { rollupOptions: { input: path.join(root, 'src/client.tsx') } },
        },
        federation: {
          consumer: 'client',
          build: { rollupOptions: { input: entry } },
        },
      },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(plugin, 'export const app = true;', entry, environment)) as
      | { code: string }
      | undefined;

    expect(result?.code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
  });

  it('serves stable remoteEntry.js for hash-pattern dev entries', () => {
    const plugins = addEntry({
      entryName: 'remoteEntry',
      entryPath: 'virtual:mf-remote-entry',
      fileName: 'remoteEntry-[hash]',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const handlers: Function[] = [];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      root: '/',
      base: '/',
    } as unknown as ResolvedConfig);
    runConfigureServer(servePlugin, {
      middlewares: { use: (handler: Function) => handlers.push(handler) },
    } as unknown as ViteDevServer);

    const req = { url: '/remoteEntry.js?cache=1', headers: { 'sec-fetch-dest': 'document' } };
    const next = vi.fn();
    handlers[0](req, {}, next);

    expect(req.url).toBe('/@id/virtual:mf-remote-entry');
    expect(req.headers['sec-fetch-dest']).toBe('script');
    expect(next).toHaveBeenCalledOnce();
  });

  it('serves the dev remoteEntry.js to HEAD requests', () => {
    const servePlugin = addEntry({
      entryName: 'remoteEntry',
      entryPath: 'virtual:mf-remote-entry',
      fileName: 'remoteEntry.js',
      federationOptions: mockNormalizedOptions,
    })[0];
    const handlers: Function[] = [];
    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, { root: '/', base: '/' } as unknown as ResolvedConfig);
    runConfigureServer(servePlugin, {
      middlewares: { use: (handler: Function) => handlers.push(handler) },
    } as unknown as ViteDevServer);

    const req = { method: 'HEAD', url: '/remoteEntry.js', headers: {} };
    handlers[0](req, {}, vi.fn());

    expect(req.url).toBe('/@id/virtual:mf-remote-entry');
    expect(req.method).toBe('GET');
  });

  for (const command of ['build', 'serve'] as const) {
    it(`does not inject host init into stylesheet inputs (${command})`, async () => {
      const root = '/repo';
      const main = path.join(root, 'src/main.ts');
      const theme = path.join(root, 'src/theme.scss');
      const plugin = addEntry({
        entryName: 'hostInit',
        entryPath: '/virtual/hostInit.js',
        inject: 'entry',
        federationOptions: mockNormalizedOptions,
      })[1];
      const config = { root, base: '/', build: { rollupOptions: { input: [main, theme] } } };
      runConfig(plugin, {} as ConfigPluginContext, config, { command, mode: 'development' });
      runConfigResolved(plugin, { ...config, command } as unknown as ResolvedConfig);

      expect(await runTransform(plugin, '$color: red;', theme)).toBeUndefined();
      const result = (await runTransform(plugin, 'export {};', main)) as
        | { code: string }
        | undefined;
      expect(result?.code).toContain('/virtual/hostInit.js');
    });
  }

  it('applies hash-pattern remote filenames to Rolldown chunks', () => {
    const plugins = addEntry({
      entryName: 'remoteEntry',
      entryPath: 'virtual:mf-remote-entry',
      fileName: 'remote-entry-[hash].js',
      federationOptions: mockNormalizedOptions,
    });
    const config = {
      environments: {
        federation: {
          build: {
            assetsDir: 'static',
            rolldownOptions: { input: './index.ts' },
          },
        },
      },
    } as any;

    runConfig(plugins[1], {} as ConfigPluginContext, config, {
      command: 'build',
      mode: 'production',
    });

    const output = config.environments.federation.build.rolldownOptions
      .output as Rollup.OutputOptions;
    const chunkFileNames = output.chunkFileNames as Function;
    expect(chunkFileNames({ name: 'remoteEntry' })).toBe('remote-entry-[hash].js');
    expect(chunkFileNames({ name: 'other' })).toBe('static/[name]-[hash].js');
  });

  it('preserves the implicit js extension for hash-pattern filenames', () => {
    const plugins = addEntry({
      entryName: 'remoteEntry',
      entryPath: 'virtual:mf-remote-entry',
      fileName: 'remoteEntry-[hash]',
      federationOptions: mockNormalizedOptions,
    });
    const config = {} as UserConfig;

    runConfig(plugins[1], {} as ConfigPluginContext, config, {
      command: 'build',
      mode: 'production',
    });

    const output = config.build!.rolldownOptions!.output as Rollup.OutputOptions;
    const chunkFileNames = output.chunkFileNames as Function;
    expect(chunkFileNames({ name: 'remoteEntry' })).toBe('remoteEntry-[hash].js');
  });

  it('serves html proxy imports with the configured base', async () => {
    const [servePlugin] = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const handlers: Function[] = [];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      root: '/repo',
      base: '/subpath/',
    } as unknown as ResolvedConfig);
    runConfigureServer(servePlugin, {
      middlewares: { use: (handler: Function) => handlers.push(handler) },
    } as unknown as ViteDevServer);

    const end = vi.fn();
    handlers[0](
      {
        url: `${toViteEncodedId('virtual:mf-html-entry-proxy')}?init=%2F%40id%2Fvirtual%3Amf-host-init&entry=%2Fsrc%2Fmain.tsx`,
      },
      { setHeader: vi.fn(), end },
      vi.fn()
    );
    await vi.waitFor(() => expect(end).toHaveBeenCalled());

    const code = end.mock.calls[0][0] as string;
    expect(code).toContain('import("/subpath/@id/virtual:mf-host-init")');
    expect(code).toContain('import("/subpath/src/main.tsx")');
  });

  it('transforms the entry source graph before serving the html proxy', async () => {
    const [servePlugin] = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'html',
      federationOptions: {
        shared: { react: {} },
        exposes: {},
        remotes: {},
        experiments: {},
        runtimePlugins: [],
      } as any,
    });
    const handlers: Function[] = [];
    const graph: Record<string, { file: string | null; type: string; deps: string[] }> = {
      '/src/main.tsx': {
        file: '/repo/src/main.tsx',
        type: 'js',
        deps: [
          '/src/App.tsx',
          '/@id/__x00__virtual:mf:share',
          'virtual:mf-REMOTE_ENTRY_ID:remoteEntry',
          '/node_modules/.vite/deps/react.js',
          '/@fs/tmp/cache/deps/react-dom.js',
        ],
      },
      '/src/App.tsx': { file: '/repo/src/App.tsx', type: 'js', deps: ['/src/App.css'] },
      '/src/App.css': { file: '/repo/src/App.css', type: 'css', deps: [] },
      '/@id/__x00__virtual:mf:share': { file: null, type: 'js', deps: [] },
      // Vite 5 sets `file` for virtual ids too.
      'virtual:mf-REMOTE_ENTRY_ID:remoteEntry': {
        file: 'virtual:mf-REMOTE_ENTRY_ID:remoteEntry',
        type: 'js',
        deps: [],
      },
      '/node_modules/.vite/deps/react.js': {
        file: '/repo/node_modules/.vite/deps/react.js',
        type: 'js',
        deps: [],
      },
      '/@fs/tmp/cache/deps/react-dom.js': {
        file: '/tmp/cache/deps/react-dom.js',
        type: 'js',
        deps: [],
      },
    };
    const transformRequest = vi.fn(async (_url: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { code: '' };
    });
    const getModuleByUrl = vi.fn(async (url: string) => {
      const node = graph[url];
      return {
        url,
        file: node.file,
        type: node.type,
        importedModules: new Set(node.deps.map((dep) => ({ url: dep, ...graph[dep] }))),
      };
    });

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, { root: '/repo', base: '/' } as unknown as ResolvedConfig);
    runConfigureServer(servePlugin, {
      config: { cacheDir: '/tmp/cache' },
      middlewares: { use: (handler: Function) => handlers.push(handler) },
      transformRequest,
      moduleGraph: { getModuleByUrl },
    } as unknown as ViteDevServer);

    const end = vi.fn();
    handlers[0](
      {
        url: `${toViteEncodedId('virtual:mf-html-entry-proxy')}?init=%2F%40id%2Fvirtual%3Amf-host-init&entry=%2Fsrc%2Fmain.tsx`,
      },
      { setHeader: vi.fn(), end },
      vi.fn()
    );

    expect(end).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(end).toHaveBeenCalled());
    expect(transformRequest.mock.calls.map(([url]) => url)).toEqual([
      '/src/main.tsx',
      '/src/App.tsx',
    ]);
    expect(end.mock.calls[0][0]).toContain('import("/src/main.tsx")');
  });

  it('serves the html proxy without transforming the entry when nothing is shared', async () => {
    const [servePlugin] = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'html',
      federationOptions: {
        shared: {},
        exposes: {},
        remotes: {},
        experiments: {},
        runtimePlugins: [],
      } as any,
    });
    const use = vi.fn();
    const transformRequest = vi.fn();
    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, { root: '/repo', base: '/' } as unknown as ResolvedConfig);
    runConfigureServer(servePlugin, {
      middlewares: { use },
      transformRequest,
    } as unknown as ViteDevServer);

    const end = vi.fn();
    use.mock.calls[0][0](
      {
        url: `${toViteEncodedId('virtual:mf-html-entry-proxy')}?init=%2F%40id%2Fvirtual%3Amf-host-init&entry=%2Fsrc%2Fmain.tsx`,
      },
      { setHeader: vi.fn(), end },
      vi.fn()
    );
    await vi.waitFor(() => expect(end).toHaveBeenCalled());

    expect(end.mock.calls[0][0]).toContain('import("/src/main.tsx")');
    expect(transformRequest).not.toHaveBeenCalled();
  });

  it('injects host init into html-script entry during serve when inject is entry', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-'));
    const htmlFile = path.join(tempDir, 'index.html');
    fs.writeFileSync(
      htmlFile,
      [
        '<!doctype html>',
        '<html>',
        '  <body>',
        '    <script type="module" src="/src/main.tsx"></script>',
        '  </body>',
        '</html>',
      ].join('\n')
    );

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });

    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'export const browserEntry = true;',
      '/src/main.tsx'
    )) as { code: string } | undefined;

    expect(result?.code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
    expect(result?.code).toContain('await __mfHostInit.__tla;');
    expect(result?.code).toContain('const { initHost } = __mfHostInit;');
    expect(result?.code).toContain('await initHost();');
    // Regression (Safari TLA-lowering race): the emulated `__tla` promise must
    // be awaited BEFORE initHost() runs, or `initHost` reads undefined.
    const bootstrap = result?.code ?? '';
    expect(bootstrap.indexOf('await __mfHostInit.__tla;')).toBeLessThan(
      bootstrap.indexOf('await initHost();')
    );
    expect(result?.code).toContain('})().then(() => import("/src/main.tsx?mf-entry-bootstrap"));');
    expect(result?.code).not.toContain('globalThis.System.import(src)');
  });

  for (const command of ['build', 'serve'] as const) {
    it(`injects host init into the resolved target of an aliased entry input (${command}) (#1413)`, async () => {
      const resolvedEntry =
        command === 'build' ? '/node_modules/start/client.tsx' : '\0virtual:start-dev-entry';
      const plugins = addEntry({
        entryName: 'hostInit',
        entryPath: '/virtual/hostInit.js',
        inject: 'entry',
        federationOptions: mockNormalizedOptions,
      });
      const buildPlugin = plugins[1];
      const config = {
        root: '/app',
        base: '/',
        build: { rollupOptions: { input: { index: 'virtual:start-entry' } } },
      };
      for (const plugin of plugins) {
        runConfig(plugin, {} as ConfigPluginContext, config, { command, mode: 'production' });
      }
      runConfigResolved(buildPlugin, { ...config, command } as unknown as ResolvedConfig);
      await callHook(
        buildPlugin.buildStart,
        {
          resolve: async () => ({ id: resolvedEntry, external: false }),
          emitFile: () => 'ref',
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      const result = (await runTransform(buildPlugin, 'hydrateRoot(document);', resolvedEntry)) as
        | { code: string }
        | undefined;

      expect(result?.code).toContain('await initHost();');
      if (command === 'build') {
        expect(result?.code).toContain(`import("${resolvedEntry}?mf-entry-bootstrap")`);
      } else {
        // The framework's virtual module only loads its exact id, so the
        // re-imported copy is served by this plugin.
        expect(result?.code).toContain(
          `"${toViteEncodedId('virtual:start-dev-entry?mf-entry-bootstrap')}"`
        );
        expect(await runLoad(buildPlugin, `${resolvedEntry}?mf-entry-bootstrap`)).toBe(
          'hydrateRoot(document);'
        );
      }
    });
  }

  it('keeps side effects of the re-imported bootstrap entry (#1414)', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    runConfigResolved(buildPlugin, {
      root: '/app',
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: '/node_modules/start/client.tsx' } },
    } as unknown as ResolvedConfig);

    // A package `sideEffects: false` would otherwise drop the entry body.
    expect(
      await runTransform(
        buildPlugin,
        'hydrateRoot(document);',
        '/node_modules/start/client.tsx?mf-entry-bootstrap'
      )
    ).toEqual({ code: 'hydrateRoot(document);', map: null, moduleSideEffects: true });
  });

  it('leaves remoteEntry imports out of build entries (#1292)', async () => {
    // The chunk is emitted in buildStart and reached through dynamic
    // imports. A static side-effect import from the app entry makes Rolldown
    // move the entry module into a shared chunk and emit a re-export facade as
    // `remoteEntry.js`: one extra request on a remote's critical path.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-facade-'));
    fs.writeFileSync(
      path.join(tempDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/src/main.tsx"></script></body></html>'
    );

    for (const command of ['build', 'serve'] as const) {
      const plugin = addEntry({
        entryName: 'remoteEntry',
        entryPath: 'virtual:mf-remoteEntry',
        fileName: 'remoteEntry.js',
        federationOptions: mockNormalizedOptions,
      })[1];
      runConfig(
        plugin,
        {} as ConfigPluginContext,
        { build: { rollupOptions: {} } },
        {
          command,
          mode: 'production',
        }
      );
      runConfigResolved(plugin, {
        root: tempDir,
        base: '/',
        command,
        build: { rollupOptions: {} },
      } as unknown as ResolvedConfig);

      const result = (await runTransform(plugin, 'export const app = true;', '/src/main.tsx')) as
        | { code: string }
        | undefined;

      if (command === 'build') {
        expect(result, 'remoteEntry injected during build').toBeUndefined();
      } else {
        expect(result?.code).toContain('import "virtual:mf-remoteEntry";');
      }
    }
  });

  it('maps the dev entry with the remote entry import back to its original lines', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-sourcemap-'));
    fs.writeFileSync(
      path.join(tempDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/src/main.tsx"></script></body></html>'
    );
    const plugin = addEntry({
      entryName: 'remoteEntry',
      entryPath: 'virtual:mf-remoteEntry',
      fileName: 'remoteEntry.js',
      federationOptions: mockNormalizedOptions,
    })[1];
    runConfig(
      plugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(plugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    const code = 'const app = true;\nexport { app };';

    const result = (await runTransform(plugin, code, '/src/main.tsx')) as {
      code: string;
      map: SourceMapPayload;
    };
    const exportLine = result.code.split('\n').indexOf('export { app };');

    expect(
      new SourceMap({ ...result.map, file: '', sourceRoot: '' }).findEntry(exportLine, 0)
    ).toMatchObject({ originalLine: 1, originalColumn: 0 });
  });

  it('does not wrap React Router route modules exposed as client inputs', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-react-router-'));
    const clientEntry = path.join(tempDir, 'src/entry.client.tsx');
    const rootRoute = path.join(tempDir, 'src/root.tsx');
    const childRoute = path.join(tempDir, 'src/routes/child.tsx');
    const rootRouteInput = `${rootRoute}?__react-router-build-client-route`;
    const childRouteInput = `${childRoute}?__react-router-build-client-route`;
    // `splitRouteModules` inputs (#1594)
    const splitRouteInputs = [
      'main',
      'clientLoader',
      'clientAction',
      'clientMiddleware',
      'HydrateFallback',
    ].map((chunk) => `${childRoute}?route-chunk=${chunk}`);
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];

    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      {
        build: {
          rollupOptions: {
            input: [clientEntry, rootRouteInput, childRouteInput, ...splitRouteInputs],
          },
        },
      },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      build: {
        rollupOptions: {
          input: [clientEntry, rootRouteInput, childRouteInput, ...splitRouteInputs],
        },
      },
    } as unknown as ResolvedConfig);

    expect(
      await runTransform(buildPlugin, 'export const loader = () => null;', rootRouteInput)
    ).toBeUndefined();
    expect(
      await runTransform(buildPlugin, 'export const route = true;', childRouteInput)
    ).toBeUndefined();
    for (const input of splitRouteInputs) {
      expect(await runTransform(buildPlugin, 'export const route = true;', input)).toBeUndefined();
    }

    const result = (await runTransform(
      buildPlugin,
      'export const browserEntry = true;',
      `${clientEntry}?v=abc123`
    )) as { code: string } | undefined;

    const code = result?.code ?? '';
    const importPrefix = '})().then(() => import(';
    const serializedStart = code.indexOf(importPrefix) + importPrefix.length;
    const serializedEnd = code.indexOf('));', serializedStart);

    expect(code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
    expect(serializedStart).toBeGreaterThanOrEqual(importPrefix.length);
    expect(serializedEnd).toBeGreaterThan(serializedStart);
    expect(JSON.parse(code.slice(serializedStart, serializedEnd))).toBe(
      `${clientEntry}?v=abc123&mf-entry-bootstrap`
    );
  });

  it('awaits pendingShareLoads after initHost before importing entry', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-pending-'));
    const htmlFile = path.join(tempDir, 'index.html');
    fs.writeFileSync(
      htmlFile,
      [
        '<!doctype html>',
        '<html>',
        '  <body>',
        '    <script type="module" src="/src/main.tsx"></script>',
        '  </body>',
        '</html>',
      ].join('\n')
    );
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'export const browserEntry = true;',
      '/src/main.tsx'
    )) as { code: string } | undefined;

    expect(result?.code).toContain('__mfModuleCache.pendingShareLoads');
    expect(result?.code).toContain('await Promise.all(__mfModuleCache.pendingShareLoads)');
    expect(result?.code).toContain(
      'await Promise.all(__mfReactServerModuleCache.pendingShareLoads)'
    );

    const bootstrap = result?.code ?? '';
    expect(bootstrap.indexOf('await initHost();')).toBeLessThan(
      bootstrap.indexOf('if (__mfModuleCache.pendingShareLoads)')
    );
    expect(bootstrap.indexOf('if (__mfModuleCache.pendingShareLoads)')).toBeLessThan(
      bootstrap.indexOf('.then(() => import(')
    );
  });

  it('preloads remote-only dev shared wrappers before importing the entry', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-shared-preload-'));
    fs.writeFileSync(
      path.join(tempDir, 'index.html'),
      '<script type="module" src="/src/main.tsx"></script>'
    );
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      name: 'remote',
      internalName: 'remote',
      shareStrategy: 'version-first' as const,
      exposes: { './App': './src/App.jsx' },
      remotes: {},
      shared: {
        react: { shareConfig: { import: true, singleton: true, treeShaking: undefined } },
        'react/jsx-dev-runtime': {
          shareConfig: { import: true, singleton: true, treeShaking: undefined },
        },
        'non-singleton-share': {
          shareConfig: { import: true, singleton: false, treeShaking: undefined },
        },
      },
    } as any;
    addUsedShares('react', federationOptions);
    addUsedShares('react/jsx-dev-runtime', federationOptions);
    addUsedShares('non-singleton-share', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'export const browserEntry = true;',
      '/src/main.tsx'
    )) as { code: string };
    const code = result.code;

    expect(code).toContain('const __mfSharedPreloadUrls =');
    expect(code).toContain('import(/* @vite-ignore */ src)');
    expect(code).not.toContain('non-singleton-share');
    expect(code.indexOf('const __mfSharedPreloadUrls =')).toBeLessThan(
      code.indexOf('const __mfReactServerModuleCache')
    );
    expect(code.indexOf('const __mfReactServerModuleCache')).toBeLessThan(
      code.indexOf('.then(() => import(')
    );
  });

  it('wraps hydration entry fallback behind host init during build', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-build-hydration-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];

    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'build', mode: 'production' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);',
      '/virtual/client-entry.tsx'
    )) as { code: string } | undefined;

    expect(result?.code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
    expect(result?.code).toContain('await __mfHostInit.__tla;');
    expect(result?.code).toContain('const { initHost } = __mfHostInit;');
    expect(result?.code).toContain('await initHost();');
    // Still-unseeded share wrappers are evaluated after the remote preloads and before the pendingShareLoads barrier.
    expect(result?.code.indexOf('await __mfPendingShares.preloadPendingShares();')).toBeGreaterThan(
      result?.code.indexOf('await initHost();') ?? -1
    );
    expect(result?.code.indexOf('await __mfPendingShares.preloadPendingShares();')).toBeLessThan(
      result?.code.indexOf('await Promise.all(__mfModuleCache.pendingShareLoads)') ?? -1
    );
    expect(result?.code).toContain(
      '})().then(() => import("/virtual/client-entry.tsx?mf-entry-bootstrap"));'
    );
  });

  // Nitro/TanStack Start + hostInitInjectLocation:'entry' + bridge-react: dev must
  // use the same await initHost() bootstrap as build, not a bare side-effect import.
  it('wraps hydration entry fallback behind host init during dev serve', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-serve-hydration-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);',
      '/src/entry-client.tsx'
    )) as { code: string } | undefined;

    expect(result?.code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
    expect(result?.code).toContain('await __mfHostInit.__tla;');
    expect(result?.code).toContain('const { initHost } = __mfHostInit;');
    expect(result?.code).toContain('await initHost();');
    expect(result?.code).toContain(
      '})().then(() => import("/src/entry-client.tsx?mf-entry-bootstrap"));'
    );
    expect(result?.code).not.toMatch(/^import "\/virtual\/hostInit\.js";\nimport/m);
  });

  it('wraps the same dev hydration fallback entry on repeated transforms', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-repeat-hydration-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const code = 'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);';
    const id = '/src/entry-client.tsx';
    const first = (await runTransform(buildPlugin, code, id)) as { code: string } | undefined;
    const second = (await runTransform(buildPlugin, code, id)) as { code: string } | undefined;
    const other = await runTransform(
      buildPlugin,
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(otherDocument, otherApp);',
      '/src/other-client.tsx'
    );

    expect(first?.code).toContain(
      '})().then(() => import("/src/entry-client.tsx?mf-entry-bootstrap"));'
    );
    expect(second?.code).toContain(
      '})().then(() => import("/src/entry-client.tsx?mf-entry-bootstrap"));'
    );
    expect(other).toBeUndefined();
  });

  it('does not consume hydration fallback for Vite /@fs workspace source IDs', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-fs-workspace-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];

    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransform(
      buildPlugin,
      'export const useI18n = () => undefined;\ncreateRoot(document);',
      '/@fs//workspace/packages/i18n/src/index.ts'
    );

    expect(result).toBeUndefined();
  });

  it('does not consume hydration fallback for an existing source outside the app root', async () => {
    const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-app-root-'));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-workspace-root-'));
    const sourcePath = path.join(workspaceRoot, 'packages/i18n/src/index.ts');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, '');

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];

    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: appRoot,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransform(
      buildPlugin,
      'export const useI18n = () => undefined;\ncreateRoot(document);',
      `${sourcePath}?v=123`
    );

    expect(result).toBeUndefined();
  });

  it('still wraps an app-root hydration entry and virtual hydration entry', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-hydration-entries-'));
    const entryPath = path.join(tempDir, 'src/entry-client.tsx');
    fs.mkdirSync(path.dirname(entryPath), { recursive: true });
    fs.writeFileSync(entryPath, '');

    const createPlugin = () => {
      const plugins = addEntry({
        entryName: 'hostInit',
        entryPath: '/virtual/hostInit.js',
        inject: 'entry',
        federationOptions: mockNormalizedOptions,
      });
      const buildPlugin = plugins[1];
      runConfig(
        buildPlugin,
        {} as ConfigPluginContext,
        { build: { rollupOptions: {} } },
        { command: 'serve', mode: 'development' }
      );
      runConfigResolved(buildPlugin, {
        root: tempDir,
        base: '/',
        command: 'serve',
        build: { rollupOptions: {} },
      } as unknown as ResolvedConfig);
      return buildPlugin;
    };

    const entryResult = (await runTransform(
      createPlugin(),
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);',
      entryPath
    )) as { code: string } | undefined;
    const virtualResult = (await runTransform(
      createPlugin(),
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);',
      '\0app-client-entry.tsx'
    )) as { code: string } | undefined;

    expect(entryResult?.code).toContain('await initHost();');
    expect(entryResult?.code).toContain(
      `})().then(() => import(${toSafeJsLiteral(`${entryPath}?mf-entry-bootstrap`)}));`
    );
    expect(virtualResult?.code).toContain('await initHost();');
  });

  for (const command of ['serve', 'build'] as const) {
    it(`wraps only React Router v8's client entry during ${command}`, async () => {
      const plugins = addEntry({
        entryName: 'hostInit',
        entryPath: '/virtual/hostInit.js',
        inject: 'entry',
        federationOptions: mockNormalizedOptions,
      });
      const buildPlugin = plugins[1];

      runConfig(
        buildPlugin,
        {} as ConfigPluginContext,
        { build: { rollupOptions: {} } },
        { command, mode: command === 'serve' ? 'development' : 'production' }
      );
      runConfigResolved(buildPlugin, {
        root: '/repo',
        base: '/',
        command,
        build: { rollupOptions: {} },
      } as unknown as ResolvedConfig);

      const helper = await runTransform(
        buildPlugin,
        'export function hydrate() { hydrateRoot(document, <HydratedRouter />); }',
        '/repo/app/hydrate-client.tsx'
      );
      const entry = (await runTransform(
        buildPlugin,
        'import { hydrate } from "./hydrate-client";\nhydrate();',
        '/repo/node_modules/@react-router/dev/dist/config/defaults/entry.client.tsx?v=123'
      )) as { code: string } | undefined;

      expect(helper).toBeUndefined();
      expect(entry?.code).toContain('await initHost();');
      expect(entry?.code).toContain(
        'import("/repo/node_modules/@react-router/dev/dist/config/defaults/entry.client.tsx?v=123&mf-entry-bootstrap")'
      );
    });
  }

  it('does not consume hydration fallback on MF internal virtual share modules', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-mf-virtual-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const internalResult = await runTransform(
      buildPlugin,
      'export const hydrateRoot = localShare.hydrateRoot;',
      '\0virtual:mf:__mfe_internal__host__loadShare__react_mf_2_dom_mf_1_client__loadShare__.js'
    );

    expect(internalResult).toBeUndefined();

    const localMapResult = await runTransform(
      buildPlugin,
      "const requiredExport = 'createRoot';",
      '\0virtual:mf-localSharedImportMap:__mfe_internal__host__mf_owner__1'
    );

    expect(localMapResult).toBeUndefined();

    const entryResult = (await runTransform(
      buildPlugin,
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);',
      '/src/entry-client.tsx'
    )) as { code: string } | undefined;

    expect(entryResult?.code).toContain(
      'const __mfHostInit = await import("/virtual/hostInit.js");'
    );
    expect(entryResult?.code).toContain(
      '})().then(() => import("/src/entry-client.tsx?mf-entry-bootstrap"));'
    );
  });

  // Custom Vue SSR clients (Nitro, not Nuxt) mount via `app.mount('#root')` with
  // createSSRApp/createApp in a separate module, so the React hydrateRoot match
  // never fires. The selector-string mount must trigger the same host-init
  // bootstrap so bridge-vue remotes find an initialized runtime on first render.
  it('wraps Vue mount entry fallback behind host init during dev serve', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-serve-vue-mount-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      "import { bootstrapApp } from './appBootstrap';\nconst { app } = bootstrapApp();\napp.mount('#root', true);",
      '/src/entry-client.ts'
    )) as { code: string } | undefined;

    expect(result?.code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
    expect(result?.code).toContain('await __mfHostInit.__tla;');
    expect(result?.code).toContain('const { initHost } = __mfHostInit;');
    expect(result?.code).toContain('await initHost();');
    expect(result?.code).toContain(
      '})().then(() => import("/src/entry-client.ts?mf-entry-bootstrap"));'
    );
  });

  it('wraps relative string rollup input during dev serve', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-relative-input-'));
    const entryFile = path.join(tempDir, 'app/entry-client.ts');
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: { input: './app/entry-client.ts' } } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: { input: './app/entry-client.ts' } },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      "import { bootstrapApp } from './appBootstrap';\nconst { app } = bootstrapApp();\napp.mount('#root', true);",
      entryFile
    )) as { code: string } | undefined;

    expect(result?.code).toContain('const __mfHostInit = await import("/virtual/hostInit.js");');
    expect(result?.code).toContain(
      `})().then(() => import(${toSafeJsLiteral(`${entryFile}?mf-entry-bootstrap`)}));`
    );
  });

  it('does not wrap Nuxt dev entry.async (mount hook handles host init)', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-nuxt-dev-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransform(
      buildPlugin,
      'const entry = () => import("#app/entry").then((m) => m.default);\nif (true) {\n  entry();\n}\nexport default entry;',
      '/repo/node_modules/.pnpm/nuxt@4.3.1/node_modules/nuxt/dist/app/entry.async.js?v=123'
    );

    expect(result).toBeUndefined();
  });

  it('does not rewrap Nuxt dev client entry bootstrap request', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-nuxt-dev-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const code =
      'const entry = () => import("#app/entry").then((m) => m.default);\nif (true) {\n  entry();\n}\nexport default entry;';
    const result = await runTransform(
      buildPlugin,
      code,
      '/repo/node_modules/.pnpm/nuxt@4.3.1/node_modules/nuxt/dist/app/entry.async.js?v=123&mf-entry-bootstrap'
    );

    expect(result).toEqual({ code, map: null, moduleSideEffects: true });
  });

  it('injects host init before Nuxt dev mount', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-nuxt-mount-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'await nuxt.hooks.callHook("app:beforeMount", vueApp);\n      vueApp.mount(vueAppRootContainer);\n      await nuxt.hooks.callHook("app:mounted", vueApp);',
      '/repo/node_modules/.pnpm/nuxt@4.3.1/node_modules/nuxt/dist/app/entry.js?v=123'
    )) as { code: string } | undefined;

    expect(result?.code).toContain(
      'await import("/virtual/hostInit.js").then(({ initHost }) => initHost());'
    );
    expect(result?.code).toContain('vueApp.mount(vueAppRootContainer);');
  });

  it('rewrites dev html entry scripts when host init inject is entry', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      root: '/repo',
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransformIndexHtml(
      servePlugin,
      '<html><head><script type="module" src="/_nuxt/entry.async.js"></script></head></html>',
      {} as IndexHtmlTransformContext
    )) as string;

    expect(result).toContain(toViteEncodedId('virtual:mf-html-entry-proxy?'));
    expect(result).toContain('init=%2F%40id%2Fvirtual%3Amf-host-init');
    expect(result).toContain('entry=%2F_nuxt%2Fentry.async.js');
  });

  it('preloads imported scoped remote subpaths without the config-registered bare alias', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-scoped-'));
    const htmlFile = path.join(tempDir, 'index.html');
    fs.writeFileSync(
      htmlFile,
      [
        '<!doctype html>',
        '<html>',
        '  <body>',
        '    <script type="module" src="/src/main.ts"></script>',
        '  </body>',
        '</html>',
      ].join('\n')
    );
    // Config registration records the remote key; only imported modules preload.
    ensureUsedRemote('@scope/remote', hostOptions());
    addUsedRemote('@scope/remote', '@scope/remote/Button', hostOptions());

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;

    expect(result?.code).toContain(
      '__mfPreloadRemote("@scope/remote/Button", "@scope/remote/Button")'
    );
    expect(result?.code).not.toContain('__mfPreloadRemote("@scope/remote", "@scope/remote")');
    expect(result?.code).toContain('runtime.loadRemote(runtimeRemote)');
    // A preload failure must not abort host bootstrap.
    expect(result?.code).toContain('await Promise.allSettled(__mfRemotePreloads);');
    expect(result?.code).not.toContain('Promise.all(__mfRemotePreloads)');
  });

  it('preloads a bare remote alias only when the app imported the root expose', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-bare-root-'));
    fs.writeFileSync(
      path.join(tempDir, 'index.html'),
      [
        '<!doctype html>',
        '<html>',
        '  <body>',
        '    <script type="module" src="/src/main.ts"></script>',
        '  </body>',
        '</html>',
      ].join('\n')
    );
    addUsedRemote('@scope/remote', '@scope/remote', hostOptions());

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;

    expect(result?.code).toContain('__mfPreloadRemote("@scope/remote", "@scope/remote")');
    expect(result?.code).toContain('runtime.loadRemote(runtimeRemote)');
  });

  it('prefetches module-type remote entries before host init for version-first', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-entry-prefetch-'));
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      internalName: 'host',
      name: 'host',
      shareStrategy: 'version-first',
      shared: {},
      remotes: {
        remote: {
          entry: 'http://localhost:5001/remoteEntry.js',
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          shareScope: 'default',
        },
        legacy: {
          entry: 'http://localhost:5002/remoteEntry.js',
          entryGlobalName: 'legacy',
          name: 'legacy',
          type: 'var',
          shareScope: 'default',
        },
        manifest: {
          entry: 'http://localhost:5003/mf-manifest.json',
          name: 'manifest',
          type: 'module',
        },
      },
    } as any;
    addUsedRemote('remote', 'remote/Route', federationOptions);
    addUsedRemote('remote', 'remote/Button', federationOptions);
    addUsedRemote('legacy', 'legacy/Widget', federationOptions);
    addUsedRemote('manifest', 'manifest/App', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions,
    });
    const buildPlugin = plugins[1];
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: '/src/main.ts' } },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;
    const code = result?.code ?? '';

    // Deduped across remote modules; script-loaded (var) remotes are excluded.
    expect(code).toContain(
      'const __mfRemoteEntryPrefetchUrls = ["http://localhost:5001/remoteEntry.js"];'
    );
    expect(code).not.toContain('http://localhost:5002/remoteEntry.js');
    // A manifest is read for its entry URL, not imported.
    expect(code).toContain('of ["http://localhost:5003/mf-manifest.json"]');
    // A runtime plugin can rewrite the request, and a remote can read a provided runtime at module scope.
    for (const option of [
      { runtimePlugins: ['./auth.js'] },
      { runtimePlugins: [], experiments: { provideExternalRuntime: true } },
    ]) {
      Object.assign(federationOptions, option);
      const other = (await runTransform(buildPlugin, '', '/src/main.ts')) as { code: string };
      expect(other.code).toContain('__mfRemoteEntryPrefetchUrls');
      expect(other.code).not.toContain('mf-manifest.json');
    }
    // A prefetch failure must stay silent; loadRemote reports real errors later.
    expect(code).toContain(
      'import(/* @vite-ignore */ __mfRemoteEntryPrefetchUrl).catch(() => {});'
    );
    // The prefetch must start before host init so entry downloads overlap
    // shared preloads instead of queueing behind them.
    const prefetchIndex = code.indexOf('__mfRemoteEntryPrefetchUrls');
    expect(prefetchIndex).toBeGreaterThanOrEqual(0);
    expect(prefetchIndex).toBeLessThan(code.indexOf('(async () => {'));
    expect(prefetchIndex).toBeLessThan(code.indexOf('await initHost();'));
    expect(code).not.toMatch(/^await /m);
  });

  it('prefetches configured remote entries without loadRemote of an unimported bare alias', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-register-prefetch-'));
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      internalName: 'host',
      name: 'host',
      shareStrategy: 'version-first',
      shared: {},
      remotes: {
        remote: {
          entry: 'http://localhost:5001/remoteEntry.js',
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          shareScope: 'default',
        },
      },
    } as any;
    ensureUsedRemote('remote', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions,
    });
    const buildPlugin = plugins[1];
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: '/src/main.ts' } },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;
    const code = result?.code ?? '';

    expect(code).toContain(
      'const __mfRemoteEntryPrefetchUrls = ["http://localhost:5001/remoteEntry.js"];'
    );
    expect(code).not.toContain('__mfPreloadRemote("remote", "remote")');
    expect(code).not.toContain('runtime.loadRemote(runtimeRemote)');
    expect(code).toContain('await initHost();');
  });

  it('skips remote preload in the host bootstrap when shareStrategy is loaded-first', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-loaded-first-'));
    fs.writeFileSync(
      path.join(tempDir, 'index.html'),
      [
        '<!doctype html>',
        '<html>',
        '  <body>',
        '    <script type="module" src="/src/main.ts"></script>',
        '  </body>',
        '</html>',
      ].join('\n')
    );
    addUsedRemote('employees', 'employees/staff', hostOptions());
    mockMfOptions.shareStrategy = 'loaded-first';

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;

    // loaded-first defers remote loading to the runtime — the host bootstrap
    // must not preload, so an offline remote can never blank the host.
    expect(result?.code).not.toContain('__mfPreloadRemote');
    expect(result?.code).not.toContain('loadRemote');
    expect(result?.code).not.toContain('__mfRemotePreloads');
    expect(result?.code).not.toContain('__mfRemoteEntryPrefetchUrls');
    expect(result?.code).toContain('await initHost();');
    expect(result?.code).toContain('})().then(() => import("/src/main.ts?mf-entry-bootstrap"));');
  });

  it.each(['build', 'serve'] as const)('preloads loaded-first remotes (%s)', async (command) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-loaded-first-build-'));
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      internalName: 'host',
      name: 'host',
      shareStrategy: 'loaded-first',
      shared: {},
      remotes: {
        employees: {
          entry: 'http://localhost:4174/remoteEntry.js',
          entryGlobalName: 'employees',
          name: 'employees',
          type: 'module',
          shareScope: 'default',
        },
      },
    } as any;
    markStaticRemote('employees/staff', federationOptions);
    markPreloadRemote('employees/staff', federationOptions);
    markDynamicRemote('employees/lazy', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions,
    });
    const buildPlugin = plugins[1];

    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command, mode: 'production' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command,
      build: { rollupOptions: { input: '/src/main.ts' } },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;

    expect(result?.code).toContain('__mfPreloadRemote(');
    expect(result?.code).toContain('employees/staff');
    expect(result?.code).not.toContain('employees/lazy');
    expect(result?.code).toContain('await Promise.all(__mfRemotePreloads);');
    expect(result?.code).not.toContain('Promise.allSettled(__mfRemotePreloads)');
    expect(result?.code).toContain('runtime.registerRemotes([registration]);');
    expect(result?.code).toContain('throw error;');
    expect(result?.code).toContain('})().then(() => import(');
  });

  it('does not preload a dynamic-only remote in a loaded-first production host entry', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-loaded-first-dynamic-'));
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      internalName: 'host',
      name: 'host',
      shareStrategy: 'loaded-first',
      shared: {},
      remotes: {
        employees: {
          entry: 'http://localhost:4174/remoteEntry.js',
          entryGlobalName: 'employees',
          name: 'employees',
          type: 'module',
          shareScope: 'default',
        },
      },
    } as any;
    markDynamicRemote('employees/lazy', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions,
    });
    const buildPlugin = plugins[1];
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: '/src/main.ts' } },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(buildPlugin, 'export const app = true;', '/src/main.ts')) as
      | { code: string }
      | undefined;

    expect(result?.code).not.toContain('__mfPreloadRemote');
    expect(result?.code).toContain('await initHost();');
  });

  const entryHtmlCases = [
    {
      name: 'rewrites dev HTML entry scripts to external proxy modules',
      beforeEntry: '',
      attrs: 'type="module"',
      src: '"/src/main.tsx"',
    },
    {
      name: 'rewrites the active entry after comments and inline script text',
      beforeEntry:
        '<!-- <script type=module src=/old.js></script> --><script>const marker = "<!--";</script>',
      attrs: 'type = module data-src="/lazy.js"',
      src: '/src/main.tsx',
    },
  ];

  it.each(entryHtmlCases)('$name', async ({ beforeEntry, attrs, src }) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-html-'));
    fs.writeFileSync(path.join(tempDir, 'index.html'), '<html></html>');

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });

    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];
    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      base: '/',
      root: tempDir,
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runConfigResolved(buildPlugin, {
      base: '/',
      root: tempDir,
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransformIndexHtml(
      servePlugin,
      `<html><head><script type="module" src="/@vite/client"></script></head><body>${beforeEntry}<script ${attrs} src=${src}></script></body></html>`,
      {
        filename: path.join(tempDir, 'index.html'),
        path: '/index.html',
        server: undefined,
        originalUrl: '/index.html',
      }
    );

    expect(typeof result).toBe('string');
    if (typeof result !== 'string') throw new Error('transformIndexHtml should return html string');

    expect(result).toContain('src="/@vite/client"');
    if (beforeEntry) expect(result).toContain(beforeEntry);
    expect(result).toContain(
      `<script ${attrs} src="${toViteEncodedId('virtual:mf-html-entry-proxy?')}`
    );
    expect(result).not.toContain('await import(');
    expect(result).not.toContain('<script type="module">');
  });

  it('resolves virtual dev html entries through Vite before bootstrapping', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-html-virtual-entry-'));
    fs.writeFileSync(path.join(tempDir, 'index.html'), '<html></html>');

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      base: '/',
      root: tempDir,
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransformIndexHtml(
      servePlugin,
      '<html><head></head><body><script type="module" src="virtual:/@storybook/builder-vite/vite-app.js"></script></body></html>',
      {
        filename: path.join(tempDir, 'index.html'),
        path: '/index.html',
        server: undefined,
        originalUrl: '/index.html',
      }
    );

    expect(typeof result).toBe('string');
    if (typeof result !== 'string') throw new Error('transformIndexHtml should return html string');

    const proxyPrefix = toViteEncodedId('virtual:mf-html-entry-proxy?');
    const proxyIdMatch = result.match(new RegExp(`src="(${escapeRegExp(proxyPrefix)}[^"]*)"`));
    expect(proxyIdMatch).not.toBeNull();

    const proxyId = decodeURIComponent(proxyIdMatch![1]).replace(/&amp;/g, '&');
    const code = await runLoad(servePlugin, proxyId);
    expect(code).toContain(
      `const __mfEntryUrl = ${JSON.stringify(
        toViteEncodedId('virtual:/@storybook/builder-vite/vite-app.js')
      )};`
    );
    expect(code).toContain('})().then(() => import(/* @vite-ignore */ __mfEntryUrl));');
  });

  it('rewrites entry scripts and resolves proxy imports with non-root base (#590)', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-html-base-'));
    fs.writeFileSync(path.join(tempDir, 'index.html'), '<html></html>');

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: 'virtual:mf-host-init',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });

    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];
    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      base: '/foo/',
      root: tempDir,
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runConfigResolved(buildPlugin, {
      base: '/foo/',
      root: tempDir,
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    // User's HTML with a non-root base — entry src may or may not include base
    const result = await runTransformIndexHtml(
      servePlugin,
      '<html><head><script type="module" src="/foo/@vite/client"></script></head><body><script type="module" src="/foo/src/main.tsx"></script></body></html>',
      {
        filename: path.join(tempDir, 'index.html'),
        path: '/index.html',
        server: undefined,
        originalUrl: '/index.html',
      }
    );
    expect(typeof result).toBe('string');
    if (typeof result !== 'string') throw new Error('transformIndexHtml should return html string');

    // Vite client must not be rewritten
    expect(result).toContain('src="/foo/@vite/client"');
    // Entry script must be rewritten to use the proxy module
    expect(result).toContain(`src="${toViteEncodedId('virtual:mf-html-entry-proxy?')}`);

    // Extract the proxy module ID from the rewritten HTML and load it
    const proxyPrefix = toViteEncodedId('virtual:mf-html-entry-proxy?');
    const proxyIdMatch = result.match(new RegExp(`src="(${escapeRegExp(proxyPrefix)}[^"]*)"`));
    expect(proxyIdMatch).not.toBeNull();
    const proxyId = decodeURIComponent(proxyIdMatch![1]).replace(/&amp;/g, '&');
    const code = await runLoad(servePlugin, proxyId);
    expect(typeof code).toBe('string');
    if (typeof code !== 'string') throw new Error('load hook should return proxy module code');

    // The proxy module must import both init and entry as resolvable paths
    // (no base prefix — Vite's server-side resolver handles base itself)
    expect(code).toContain(
      `const __mfHostInit = await import("${VITE_ID_PREFIX}virtual:mf-host-init");`
    );
    expect(code).toContain('await __mfHostInit.__tla;');
    expect(code).toContain('const { initHost } = __mfHostInit;');
    expect(code).toContain('await initHost();');
    expect(code).toContain('})().then(() => import("/src/main.tsx"));');
    expect(code).not.toContain('globalThis.System.import(src)');
    expect(code).not.toContain('/foo/');
  });

  it('skips entry emission and bootstrap transforms during SvelteKit SSR builds', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: unknown[] = [];

    runConfig(buildPlugin, {} as ConfigPluginContext, {}, { command: 'build', mode: 'production' });
    runConfigResolved(buildPlugin, {
      root: '/repo/svelte/host',
      base: '/',
      command: 'build',
      build: {
        ssr: true,
        rollupOptions: {
          input: {
            server: '/repo/svelte/host/.svelte-kit/generated/server/index.js',
          },
        },
      },
    } as unknown as ResolvedConfig);

    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => (emitted.push(file), ''),
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    const result = await runTransform(
      buildPlugin,
      'export const server = true;',
      '/repo/node_modules/@sveltejs/kit/src/runtime/server/index.js'
    );

    expect(emitted).toEqual([]);
    expect(result).toBeUndefined();
  });

  it('does not inject bootstrap imports into SvelteKit server modules during dev', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      root: '/repo/svelte/host',
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runConfigResolved(buildPlugin, {
      root: '/repo/svelte/host',
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransform(
      buildPlugin,
      'export const server = true;',
      '/repo/svelte/host/.svelte-kit/generated/server/internal.js'
    );

    expect(result).toBeUndefined();
  });

  it('does not inject host init into Vite internal virtual modules during dev fallback', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      root: '/repo/nuxt/host',
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runConfigResolved(buildPlugin, {
      root: '/repo/nuxt/host',
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = await runTransform(
      buildPlugin,
      'export const polyfill = true;',
      '\0vite/modulepreload-polyfill.js'
    );

    expect(result).toBeUndefined();
  });

  it('skips SSR fallback bootstrap when forceClientInjected is true', async () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      forceClientInjected: true,
      federationOptions: mockNormalizedOptions,
    });
    const servePlugin = plugins[0];
    const buildPlugin = plugins[1];

    runConfig(
      servePlugin,
      {} as ConfigPluginContext,
      {},
      { command: 'serve', mode: 'development' }
    );
    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(servePlugin, {
      root: '/repo/remote-app',
      base: '/',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runConfigResolved(buildPlugin, {
      root: '/repo/remote-app',
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    // This module would normally trigger the SSR fallback injection path
    const result = await runTransform(
      buildPlugin,
      'export const app = true;',
      '/repo/remote-app/src/main.ts'
    );

    // With forceClientInjected, the dev HTML fallback path is skipped
    expect(result).toBeUndefined();
  });

  it('still wraps hydration entry when forceClientInjected is true and inject is entry', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-force-client-hydration-'));
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      forceClientInjected: true,
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];

    runConfig(
      buildPlugin,
      {} as ConfigPluginContext,
      { build: { rollupOptions: {} } },
      { command: 'serve', mode: 'development' }
    );
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'serve',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    const result = (await runTransform(
      buildPlugin,
      'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, app);',
      '/src/entry-client.tsx'
    )) as { code: string } | undefined;

    expect(result?.code).toContain('await initHost();');
  });

  it('does not replace exposed modules that are also rollup inputs', async () => {
    const testRoot = path.resolve(path.sep, 'repo', 'remote-app');
    const exposePath = path.join(testRoot, 'src', 'expose.ts');
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      skipTransformFor: ['./src/expose.ts'],
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];

    runConfigResolved(buildPlugin, {
      root: testRoot,
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: exposePath } },
    } as unknown as ResolvedConfig);

    const result = await runTransform(buildPlugin, 'export function render() {}', exposePath);

    expect(result).toBeUndefined();
  });

  it('uses Vite 8 rolldownOptions.input to detect HTML entries', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-rolldown-input-'));
    const htmlFile = path.join(tempDir, 'indexProd.html');
    fs.writeFileSync(
      htmlFile,
      '<html><head></head><body><script type="module" src="/src/main.tsx"></script></body></html>'
    );

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'indexProd.html': {
        type: 'asset',
        source:
          '<html><head></head><body><script type="module" src="/src/main.tsx"></script></body></html>',
      },
    };

    runConfig(buildPlugin, {} as ConfigPluginContext, {}, { command: 'build', mode: 'production' });
    runConfigResolved(buildPlugin, {
      root: tempDir,
      base: '/',
      command: 'build',
      build: {
        rollupOptions: {},
        rolldownOptions: {
          input: {
            main: htmlFile,
          },
        },
      },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return file.type === 'asset' ? file.fileName! : `bootstrap-${emitted.length}`;
        },
        getFileName: (ref: string) => (ref === 'host-init-ref' ? 'assets/hostInit.js' : ref),
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle
    );

    const bootstrapAsset = (emitted as Rollup.EmittedFile[]).find(
      (item) =>
        item.type === 'asset' &&
        typeof item.fileName === 'string' &&
        item.fileName.includes('mf-entry-bootstrap-')
    ) as Rollup.EmittedAsset | undefined;
    expect(bootstrapAsset?.fileName).toMatch(/^assets\/mf-entry-bootstrap-0-[a-f0-9]{8}\.js$/);
    expect(emitted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'chunk', id: '/virtual/hostInit.js' }),
      ])
    );
    expect(bundle['indexProd.html'].source).toContain(bootstrapAsset!.fileName);
  });

  it('preserves an implicit HTML entry alongside a custom client entry', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="./src/main.tsx"></script></head><body></body></html>',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '',
      command: 'build',
      build: { rollupOptions: {} },
      environments: {
        client: { consumer: 'client', build: { rollupOptions: {} } },
        federation: {
          consumer: 'client',
          build: { rollupOptions: { input: '/repo/host/src/federation.ts' } },
        },
      },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'static/js/hostInit-abc.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const bootstrapFile = emitted.find((f) =>
      (f as Rollup.EmittedAsset).fileName?.includes('mf-entry-bootstrap')
    ) as Rollup.EmittedAsset | undefined;
    expect(bootstrapFile).toBeDefined();
    expect(bootstrapFile!.fileName).toMatch(/^static\/js\/mf-entry-bootstrap-0-[a-f0-9]{8}\.js$/);
    expect(bootstrapFile!.source as string).toContain('__mfImport("./hostInit-abc.js")');
    expect(bootstrapFile!.source as string).toContain('__mfImport("../../src/main.tsx")');
  });

  it('emits bootstrap file at root when entryFileNames is not set', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="./src/main.tsx"></script></head><body></body></html>',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'hostInit-abc.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const bootstrapFile = emitted.find((f) =>
      (f as Rollup.EmittedAsset).fileName?.includes('mf-entry-bootstrap')
    ) as Rollup.EmittedAsset | undefined;
    expect(bootstrapFile).toBeDefined();
    expect(bootstrapFile!.fileName).toMatch(/^mf-entry-bootstrap-0-[a-f0-9]{8}\.js$/);
  });

  it('strips Vite base before rebasing bootstrap imports (base: /app/)', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="/app/src/main.tsx"></script></head><body></body></html>',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'static/js/hostInit-abc.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const bootstrapFile = emitted.find((f) =>
      (f as Rollup.EmittedAsset).fileName?.includes('mf-entry-bootstrap')
    ) as Rollup.EmittedAsset | undefined;
    expect(bootstrapFile).toBeDefined();
    expect(bootstrapFile!.fileName).toMatch(/^static\/js\/mf-entry-bootstrap-0-[a-f0-9]{8}\.js$/);
    expect(bootstrapFile!.source as string).toContain('__mfImport("./hostInit-abc.js")');
    expect(bootstrapFile!.source as string).toContain('__mfImport("../../src/main.tsx")');
  });

  it('does not rebase absolute URLs from renderBuiltUrl in bootstrap', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="/src/main.tsx"></script></head><body></body></html>',
      },
      'static/js/hostInit-abc.js': {
        type: 'chunk',
        name: 'hostInit',
        fileName: 'static/js/hostInit-abc.js',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/',
      command: 'build',
      experimental: {
        renderBuiltUrl(filename: string) {
          if (filename.includes('hostInit')) {
            return 'https://cdn.example.com/hostInit-abc.js';
          }
          return { relative: true };
        },
      },
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'static/js/hostInit-abc.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const bootstrapFile = emitted.find((f) =>
      (f as Rollup.EmittedAsset).fileName?.includes('mf-entry-bootstrap')
    ) as Rollup.EmittedAsset | undefined;
    expect(bootstrapFile).toBeDefined();
    expect(bootstrapFile!.source as string).toContain(
      '__mfImport("https://cdn.example.com/hostInit-abc.js")'
    );
    expect(bundle['index.html'].source).toContain(
      '<link rel="modulepreload" crossorigin href="https://cdn.example.com/hostInit-abc.js">'
    );
  });

  describe('host init preload manifest', () => {
    function buildPreloads({
      inject = 'entry',
      html = false,
      modulePreload = true,
      manifest = true,
      ssr = false,
      consumer,
      environmentBuild,
      extraChunks = {},
      entryName = 'hostInit',
    }: {
      inject?: 'html' | 'entry';
      html?: boolean;
      modulePreload?: boolean;
      manifest?: boolean | string;
      ssr?: boolean;
      consumer?: 'client' | 'server';
      environmentBuild?: { manifest?: boolean | string; modulePreload?: boolean };
      extraChunks?: Record<string, object>;
      entryName?: 'hostInit' | 'remoteEntry';
    } = {}) {
      mockHasPackageDependency.mockReturnValue(false);
      const federationOptions = {
        ...mockNormalizedOptions,
        remotes: {
          remote: {
            name: 'remote',
            entry: '/cdn/remoteEntry.js',
            type: 'module',
            entryGlobalName: 'remote',
            shareScope: 'default',
          },
        },
      } as unknown as NormalizedModuleFederationOptions;
      addUsedRemote('remote', 'remote/ui', federationOptions);
      const plugin = addEntry({
        ...(entryName === 'hostInit'
          ? { entryName, inject }
          : { entryName, fileName: 'remoteEntry.js' }),
        entryPath: '/virtual/hostInit.js',
        federationOptions,
      })[1];
      const bundle = {
        ...(html
          ? {
              'index.html': {
                type: 'asset',
                source: '<html><head></head><body></body></html>',
              },
            }
          : {}),
        'assets/hostInit.js': {
          type: 'chunk',
          name: 'hostInit',
          fileName: 'assets/hostInit.js',
          imports: ['assets/helper.js'],
        },
        'assets/helper.js': {
          type: 'chunk',
          name: 'helper',
          fileName: 'assets/helper.js',
          imports: ['assets/hostInit.js'],
        },
        'assets/app.js': {
          type: 'chunk',
          name: 'app',
          isEntry: inject === 'html',
          fileName: 'assets/app.js',
          facadeModuleId: '/repo/host/src/main.ts?mf-entry-bootstrap',
        },
        'assets/lazy.js': {
          type: 'chunk',
          name: 'lazy',
          fileName: 'assets/lazy.js',
        },
        ...extraChunks,
      } as unknown as Rollup.OutputBundle;
      runConfigResolved(plugin, {
        root: '/repo/host',
        base: '/app/',
        command: 'build',
        build: { rollupOptions: {}, modulePreload, manifest, ssr },
      } as unknown as ResolvedConfig);
      const emitFile = vi.fn((_file: Rollup.EmittedFile) => 'ref');
      const environment =
        consumer || environmentBuild
          ? { name: 'custom', config: { consumer: consumer ?? 'client', build: environmentBuild } }
          : undefined;
      const ctx = {
        emitFile,
        getFileName: () => 'assets/hostInit.js',
        ...(environment ? { environment } : {}),
      } as unknown as Rollup.PluginContext;
      runBuildStart(plugin, ctx, {} as Rollup.NormalizedInputOptions);
      runGenerateBundle(plugin, ctx, {} as Rollup.NormalizedOutputOptions, bundle);
      const asset = emitFile.mock.calls
        .map(([file]) => file as Rollup.EmittedAsset)
        .find((file) => file.fileName === '.vite/mf-preload.json');
      return { asset, bundle };
    }

    it.each(['html', 'entry'] as const)('matches HTML hints with %s injection', (inject) => {
      const { asset, bundle } = buildPreloads({ inject, html: true });
      expect(asset).toBeDefined();
      const preloads = JSON.parse(String(asset!.source));
      expect(preloads.remoteEntries).toEqual(['/cdn/remoteEntry.js']);
      expect(preloads.hostInit).toEqual([
        'assets/hostInit.js',
        'assets/app.js',
        'assets/helper.js',
      ]);
      const html = String((bundle['index.html'] as Rollup.OutputAsset).source);
      const hrefs = Array.from(
        html.matchAll(/rel="modulepreload" crossorigin href="([^"]+)"/g),
        (match) => match[1]
      );
      expect(hrefs).toEqual([
        ...preloads.remoteEntries,
        ...preloads.hostInit.map((file: string) => `/app/${file}`),
      ]);
    });

    it.each(['html', 'entry'] as const)('emits without HTML with %s injection', (inject) => {
      const { asset } = buildPreloads({ inject });
      expect(asset).toBeDefined();
      expect(JSON.parse(String(asset!.source))).toEqual({
        hostInit: ['assets/hostInit.js', 'assets/app.js', 'assets/helper.js'],
        remoteEntries: ['/cdn/remoteEntry.js'],
        remoteManifests: [],
      });
    });

    it.each([
      { modulePreload: false },
      { manifest: false },
      { ssr: true },
      { consumer: 'server' as const },
      { entryName: 'remoteEntry' as const },
    ])('does not emit for %j', (options) => {
      expect(buildPreloads(options).asset).toBeUndefined();
    });

    it('emits when build.manifest is a custom path', () => {
      expect(buildPreloads({ manifest: 'assets/manifest.json' }).asset).toBeDefined();
    });

    it('uses the client hook environment when the last resolved config is SSR', () => {
      expect(buildPreloads({ ssr: true, consumer: 'client' }).asset).toBeDefined();
    });

    it('emits when only the client environment enables build.manifest', () => {
      // React Router sets `build.manifest` per environment, not at the top level.
      const { asset } = buildPreloads({
        manifest: false,
        environmentBuild: { manifest: true, modulePreload: true },
      });
      expect(asset).toBeDefined();
    });

    it('does not emit when the client environment disables build.manifest', () => {
      const { asset, bundle } = buildPreloads({
        html: true,
        environmentBuild: { manifest: false, modulePreload: true },
      });
      expect(asset).toBeUndefined();
      expect(String((bundle['index.html'] as Rollup.OutputAsset).source)).toContain(
        'rel="modulepreload"'
      );
    });

    it('drops the asset and HTML hints when the client environment disables modulePreload', () => {
      const { asset, bundle } = buildPreloads({
        html: true,
        environmentBuild: { manifest: true, modulePreload: false },
      });
      expect(asset).toBeUndefined();
      expect(String((bundle['index.html'] as Rollup.OutputAsset).source)).not.toContain(
        'modulepreload'
      );
    });

    it.each(['html', 'entry'] as const)(
      'leaves React Router route entries out with %s injection',
      (inject) => {
        const { asset } = buildPreloads({
          inject,
          extraChunks: {
            'assets/root.js': {
              type: 'chunk',
              name: 'root',
              isEntry: true,
              fileName: 'assets/root.js',
              facadeModuleId: '/repo/host/app/root.tsx?__react-router-build-client-route',
              imports: ['assets/helper.js', 'assets/route-only.js'],
            },
            'assets/route-only.js': {
              type: 'chunk',
              name: 'route-only',
              fileName: 'assets/route-only.js',
            },
            'assets/home-clientLoader.js': {
              type: 'chunk',
              name: 'home-clientLoader',
              isEntry: true,
              fileName: 'assets/home-clientLoader.js',
              facadeModuleId: '/repo/host/app/routes/home.tsx?route-chunk=clientLoader',
            },
          },
        });
        expect(asset).toBeDefined();
        expect(JSON.parse(String(asset!.source)).hostInit).toEqual([
          'assets/hostInit.js',
          'assets/app.js',
          'assets/helper.js',
        ]);
      }
    );
  });

  it('injects host init chunk-chain modulepreloads during build', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="/app/src/main.tsx"></script><link rel="modulepreload" crossorigin href="/app/assets/chunk-index.B_.js"></head><body></body></html>',
      },
      'assets/chunk-hostInit.D8.js': {
        type: 'chunk',
        name: 'hostInit',
        fileName: 'assets/chunk-hostInit.D8.js',
      },
      'assets/chunk-pendingShares.Xy.js': {
        type: 'chunk',
        name: 'pendingShares',
        fileName: 'assets/chunk-pendingShares.Xy.js',
      },
      'assets/chunk-remoteEntry.u3.js': {
        type: 'chunk',
        name: 'remoteEntry',
        fileName: 'assets/chunk-remoteEntry.u3.js',
      },
      'assets/chunk-_virtual_mf-localSharedImportMap___app.Bl.js': {
        type: 'chunk',
        name: '_virtual_mf-localSharedImportMap___app',
        fileName: 'assets/chunk-_virtual_mf-localSharedImportMap___app.Bl.js',
      },
      'assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js': {
        type: 'chunk',
        name: '_virtual_mf___app__prebuild__antd__prebuild__',
        fileName: 'assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js',
      },
      'assets/chunk-_virtual_mf___app__loadShare__antd__loadShare__.js': {
        type: 'chunk',
        name: '_virtual_mf___app__loadShare__antd__loadShare__',
        fileName: 'assets/chunk-_virtual_mf___app__loadShare__antd__loadShare__.js',
      },
      'assets/chunk-_virtual_mf___app__loadRemote__widget__loadRemote__.js': {
        type: 'chunk',
        name: '_virtual_mf___app__loadRemote__widget__loadRemote__',
        fileName: 'assets/chunk-_virtual_mf___app__loadRemote__widget__loadRemote__.js',
      },
      'assets/chunk-index.B_.js': {
        type: 'chunk',
        name: 'index',
        isEntry: true,
        fileName: 'assets/chunk-index.B_.js',
      },
      // A lazy route whose facade module is an `index.tsx` file is also named
      // 'index' by Rollup, but it is not the app entry.
      'assets/chunk-index.Lz.js': {
        type: 'chunk',
        name: 'index',
        isEntry: false,
        fileName: 'assets/chunk-index.Lz.js',
      },
      'assets/index.AA.css': {
        type: 'asset',
        name: 'index',
        fileName: 'assets/index.AA.css',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const html = String(bundle['index.html'].source);
    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="/app/assets/chunk-hostInit.D8.js">'
    );
    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="/app/assets/chunk-remoteEntry.u3.js">'
    );
    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="/app/assets/chunk-pendingShares.Xy.js">'
    );
    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="/app/assets/chunk-_virtual_mf-localSharedImportMap___app.Bl.js">'
    );
    expect(html).not.toContain('chunk-_virtual_mf___app__prebuild__antd__prebuild__.js');
    expect(html).not.toContain('chunk-_virtual_mf___app__loadShare__antd__loadShare__.js');
    // Remote wrappers are only needed by the pages that render that remote (#1291)
    expect(html).not.toContain('chunk-_virtual_mf___app__loadRemote__widget__loadRemote__.js');
    expect(html.match(/chunk-index\.B_\.js/g)?.length).toBe(1);
    expect(html).not.toContain('chunk-index.Lz.js');
    expect(html).not.toContain('index.AA.css');
  });

  it('preloads transitive static imports of host init chunks, still excluding prebuild', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="/app/src/main.tsx"></script></head><body></body></html>',
      },
      'assets/chunk-hostInit.D8.js': {
        type: 'chunk',
        name: 'hostInit',
        fileName: 'assets/chunk-hostInit.D8.js',
        imports: ['assets/vite-preload-helper.Cm.js'],
      },
      // Statically imported by hostInit but matching no preload-name pattern:
      // modulepreload does not fetch imports, so it must be preloaded explicitly.
      'assets/vite-preload-helper.Cm.js': {
        type: 'chunk',
        name: 'vite-preload-helper',
        fileName: 'assets/vite-preload-helper.Cm.js',
        imports: ['assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js'],
      },
      'assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js': {
        type: 'chunk',
        name: '_virtual_mf___app__prebuild__antd__prebuild__',
        fileName: 'assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const html = String(bundle['index.html'].source);
    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="/app/assets/vite-preload-helper.Cm.js">'
    );
    expect(html).not.toContain('chunk-_virtual_mf___app__prebuild__antd__prebuild__.js');
  });

  it('injects modulepreload links for module-type remote entry URLs', () => {
    const federationOptions = {
      internalName: 'host',
      name: 'host',
      shareStrategy: 'version-first',
      experiments: {},
      runtimePlugins: [],
      shared: {},
      remotes: {
        remote: {
          entry: 'http://localhost:5001/remoteEntry.js',
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          shareScope: 'default',
        },
        legacy: {
          entry: 'http://localhost:5002/remoteEntry.js',
          entryGlobalName: 'legacy',
          name: 'legacy',
          type: 'var',
          shareScope: 'default',
        },
        byManifest: {
          entry: '/byManifest/mf-manifest.json',
          entryGlobalName: 'byManifest',
          name: 'byManifest',
          type: 'module',
          shareScope: 'default',
        },
      },
    } as any;
    addUsedRemote('remote', 'remote/Route', federationOptions);
    addUsedRemote('legacy', 'legacy/Widget', federationOptions);
    addUsedRemote('byManifest', 'byManifest/Widget', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="/app/src/main.tsx"></script></head><body></body></html>',
      },
      'assets/chunk-hostInit.D8.js': {
        type: 'chunk',
        name: 'hostInit',
        fileName: 'assets/chunk-hostInit.D8.js',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const html = String(bundle['index.html'].source);
    // Module remote entries start downloading at HTML parse time instead of
    // waiting for the bootstrap script to download and evaluate.
    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="http://localhost:5001/remoteEntry.js">'
    );
    // Script-loaded (var) remotes are not module imports; no modulepreload.
    expect(html).not.toContain('http://localhost:5002/remoteEntry.js');
    // A manifest is fetched, not imported.
    expect(html).toContain(
      '<link rel="preload" as="fetch" crossorigin href="/byManifest/mf-manifest.json">'
    );
    expect(html).not.toContain('modulepreload" crossorigin href="/byManifest/mf-manifest.json"');
  });

  it('injects init-chain modulepreloads beside the entry script with entry injection', () => {
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      internalName: 'host',
      name: 'host',
      shareStrategy: 'version-first',
      shared: {},
      remotes: {
        remote: {
          entry: '/cdn/remote/remoteEntry.js',
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          shareScope: 'default',
        },
      },
    } as any;
    addUsedRemote('remote', 'remote/ui', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions,
    });
    const buildPlugin = plugins[1];
    const script = '<script type="module" crossorigin src="/app/scripts/main.js"></script>';
    const bundle: any = {
      'html/app.html': {
        type: 'asset',
        source: `<!-- app:body --><div id="root"></div><!-- app:body end --><!-- app:footer -->${script}<!-- app:footer end -->`,
      },
      'scripts/main.js': {
        type: 'chunk',
        name: 'main',
        isEntry: true,
        fileName: 'scripts/main.js',
        facadeModuleId: '/repo/host/src/main.tsx',
        imports: [],
      },
      'scripts/app.js': {
        type: 'chunk',
        name: 'main',
        isEntry: false,
        fileName: 'scripts/app.js',
        facadeModuleId: '/repo/host/src/main.tsx?mf-entry-bootstrap',
        imports: ['scripts/vendor.js'],
      },
      'scripts/vendor.js': { type: 'chunk', name: 'vendor', fileName: 'scripts/vendor.js' },
      'scripts/route.js': {
        type: 'chunk',
        name: 'route',
        fileName: 'scripts/route.js',
        facadeModuleId: '/repo/host/src/route.tsx',
      },
      'scripts/hostInit.js': { type: 'chunk', name: 'hostInit', fileName: 'scripts/hostInit.js' },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      { emitFile: () => 'host-init-ref' } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'scripts/hostInit.js',
        emitFile: () => 'ref',
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const html = String(bundle['html/app.html'].source);
    // Headless fragment: hints stay inside the footer region with the script.
    const footer = html.slice(html.indexOf('<!-- app:footer -->'), html.indexOf(script));
    for (const href of [
      '/cdn/remote/remoteEntry.js',
      '/app/scripts/hostInit.js',
      '/app/scripts/app.js',
      '/app/scripts/vendor.js',
    ]) {
      expect(footer).toContain(`<link rel="modulepreload" crossorigin href="${href}">`);
    }
    expect(html).not.toContain('/app/scripts/route.js');
    // The entry script itself is left alone.
    expect(html).toContain(script);
  });

  it('appends init-critical chunk warmup to the remote entry chunk', () => {
    const plugins = addEntry({
      entryName: 'remoteEntry',
      entryPath: '/virtual/remoteEntry.js',
      fileName: 'remoteEntry.js',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const bundle: any = {
      'remoteEntry.js': {
        type: 'chunk',
        name: 'remoteEntry',
        fileName: 'remoteEntry.js',
        code: 'export { get, init };\n',
        imports: ['assets/vite-preload-helper.Cm.js'],
        dynamicImports: [
          'assets/_virtual_mf-localSharedImportMap___app.Bl.js',
          'assets/_virtual_mf___app__loadShare__react__loadShare__.Cd.js',
          'assets/_virtual_mf___app__prebuild__antd__prebuild__.js',
          'assets/_virtual_mf___app__loadRemote__widget__loadRemote__.Ab.js',
          'assets/index.B_.js',
        ],
      },
      'assets/vite-preload-helper.Cm.js': {
        type: 'chunk',
        name: 'vite-preload-helper',
        fileName: 'assets/vite-preload-helper.Cm.js',
      },
      'assets/_virtual_mf___app__loadRemote__widget__loadRemote__.Ab.js': {
        type: 'chunk',
        name: '_virtual_mf___app__loadRemote__widget__loadRemote__',
        fileName: 'assets/_virtual_mf___app__loadRemote__widget__loadRemote__.Ab.js',
      },
      'assets/_virtual_mf-localSharedImportMap___app.Bl.js': {
        type: 'chunk',
        name: '_virtual_mf-localSharedImportMap___app',
        fileName: 'assets/_virtual_mf-localSharedImportMap___app.Bl.js',
        imports: ['assets/vite-preload-helper.Cm.js'],
      },
      'assets/_virtual_mf___app__loadShare__react__loadShare__.Cd.js': {
        type: 'chunk',
        name: '_virtual_mf___app__loadShare__react__loadShare__',
        fileName: 'assets/_virtual_mf___app__loadShare__react__loadShare__.Cd.js',
      },
      'assets/_virtual_mf___app__prebuild__antd__prebuild__.js': {
        type: 'chunk',
        name: '_virtual_mf___app__prebuild__antd__prebuild__',
        fileName: 'assets/_virtual_mf___app__prebuild__antd__prebuild__.js',
      },
      'assets/index.B_.js': {
        type: 'chunk',
        name: 'index',
        fileName: 'assets/index.B_.js',
      },
      // A second federation config's chunk in the same bundle: same matcher
      // name, but not reachable from this entry — must stay out of the warmup.
      'assets/_virtual_mf-localSharedImportMap___other.Zz.js': {
        type: 'chunk',
        name: '_virtual_mf-localSharedImportMap___other',
        fileName: 'assets/_virtual_mf-localSharedImportMap___other.Zz.js',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/remote',
      base: '/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: () => 'remote-entry-ref',
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'remoteEntry.js',
        emitFile: () => 'asset-ref',
      } as unknown as Rollup.PluginContext,
      { format: 'es' } as unknown as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const code = String(bundle['remoteEntry.js'].code);
    // Consumers are cross-origin and cannot preload these hashed URLs; the
    // entry warms its own init/get chunks the moment it evaluates.
    expect(code).toContain("rel = 'modulepreload'");
    expect(code).toContain('assets/_virtual_mf-localSharedImportMap___app.Bl.js');
    expect(code).toContain('assets/vite-preload-helper.Cm.js');
    // Share wrappers (and their payload closure), prebuild fallbacks, the
    // standalone app entry, and the entry itself stay out of the warmup.
    expect(code).not.toContain('__loadShare__');
    expect(code).not.toContain('__prebuild__');
    expect(code).not.toContain('__loadRemote__');
    expect(code).not.toContain('assets/index.B_.js');
    expect(code).not.toMatch(/__mfWarmupPath of \[[^\]]*"remoteEntry\.js"/);
    // Chunks of another federation config in the same bundle are unreachable
    // from this entry and must not be warmed.
    expect(code).not.toContain('assets/_virtual_mf-localSharedImportMap___other.Zz.js');
  });

  it.each([
    ['es', {}, true],
    ['es', { modulePreload: false }, false],
    ['es', { rollupOptions: { output: { hoistTransitiveImports: false } } }, false],
    ['es', { ssr: true }, false],
    ['system', {}, false],
  ] as const)(
    'hoists only static remote dependencies for %s with build options %j',
    (format, build, enabled) => {
      const fileName = 'mf/remoteEntry.js';
      const plugin = addEntry({
        entryName: 'remoteEntry',
        entryPath: '/virtual/remoteEntry.js',
        fileName,
        federationOptions: mockNormalizedOptions,
      })[1];
      const chunk = (fileName: string, imports: string[] = []) => ({
        type: 'chunk',
        name: fileName,
        fileName,
        imports,
        code: '',
        dynamicImports: [] as string[],
      });
      const entry = chunk(fileName, ['assets/direct.js']);
      entry.code = 'import "../assets/direct.js";';
      entry.dynamicImports = ['mf/localSharedImportMap.js'];
      const bundle = {
        [fileName]: entry,
        'assets/direct.js': chunk('assets/direct.js', [
          'assets/core.js',
          'mf/helper.js',
          'external',
          'removed-css.js',
        ]),
        'assets/core.js': chunk('assets/core.js', ['mf/helper.js', fileName]),
        'mf/helper.js': chunk('mf/helper.js'),
        'mf/localSharedImportMap.js': chunk('mf/localSharedImportMap.js'),
      };

      runConfigResolved(plugin, {
        root: '/repo/remote',
        base: '/',
        command: 'build',
        build: { rollupOptions: {}, ...build },
      } as unknown as ResolvedConfig);
      runBuildStart(
        plugin,
        { emitFile: () => 'ref' } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );
      runGenerateBundle(
        plugin,
        { getFileName: () => fileName } as unknown as Rollup.PluginContext,
        { format } as Rollup.NormalizedOutputOptions,
        bundle as unknown as Rollup.OutputBundle
      );
      expect(entry.code.match(/^import .*$/gm)).toEqual([
        'import "../assets/direct.js";',
        ...(enabled ? ['import "../assets/core.js";', 'import "./helper.js";'] : []),
      ]);
      expect(entry.imports).toEqual([
        'assets/direct.js',
        ...(enabled ? ['assets/core.js', 'mf/helper.js'] : []),
      ]);
    }
  );

  it('skips remote entry warmup for non-esm output formats', () => {
    const plugins = addEntry({
      entryName: 'remoteEntry',
      entryPath: '/virtual/remoteEntry.js',
      fileName: 'remoteEntry.js',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const bundle: any = {
      'remoteEntry.js': {
        type: 'chunk',
        name: 'remoteEntry',
        fileName: 'remoteEntry.js',
        code: 'export { get, init };\n',
        dynamicImports: ['assets/_virtual_mf-localSharedImportMap___app.Bl.js'],
      },
      'assets/_virtual_mf-localSharedImportMap___app.Bl.js': {
        type: 'chunk',
        name: '_virtual_mf-localSharedImportMap___app',
        fileName: 'assets/_virtual_mf-localSharedImportMap___app.Bl.js',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/remote',
      base: '/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: () => 'remote-entry-ref',
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'remoteEntry.js',
        emitFile: () => 'asset-ref',
      } as unknown as Rollup.PluginContext,
      { format: 'system' } as unknown as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    expect(String(bundle['remoteEntry.js'].code)).not.toContain('modulepreload');
  });

  it('respects an existing user link for a remote entry URL', () => {
    const federationOptions = {
      experiments: {},
      runtimePlugins: [],
      internalName: 'host',
      name: 'host',
      shareStrategy: 'version-first',
      shared: {},
      remotes: {
        remote: {
          entry: 'http://localhost:5001/remoteEntry.js',
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          shareScope: 'default',
        },
      },
    } as any;
    addUsedRemote('remote', 'remote/Route', federationOptions);

    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions,
    });
    const buildPlugin = plugins[1];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><link rel="modulepreload" crossorigin href="http://localhost:5001/remoteEntry.js"><script type="module" src="/app/src/main.tsx"></script></head><body></body></html>',
      },
      'assets/chunk-hostInit.D8.js': {
        type: 'chunk',
        name: 'hostInit',
        fileName: 'assets/chunk-hostInit.D8.js',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: () => 'host-init-ref',
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit.js',
        emitFile: () => 'bootstrap-ref',
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const html = String(bundle['index.html'].source);
    expect(html.match(/http:\/\/localhost:5001\/remoteEntry\.js/g)?.length).toBe(1);
  });

  it.each([false, true])('warms the entry bootstrap init path (html entry: %s)', (html) => {
    // React Router-shaped client build: the framework renders the HTML.
    const chunk = (fileName: string, extra: object = {}) => ({
      type: 'chunk',
      name: fileName.replace(/^.*\/|\.js$/g, ''),
      fileName,
      code: '',
      imports: [],
      dynamicImports: [],
      ...extra,
    });
    const bundle: any = {
      ...(html ? { 'index.html': { type: 'asset', source: '<html></html>' } } : {}),
      'assets/boot.js': chunk('assets/boot.js', {
        isEntry: true,
        dynamicImports: ['assets/hostInit.js', 'assets/pendingShares.js', 'assets/app.js'],
      }),
      'assets/hostInit.js': chunk('assets/hostInit.js', { dynamicImports: ['remoteEntry.js'] }),
      'remoteEntry.js': chunk('remoteEntry.js'),
      'assets/pendingShares.js': chunk('assets/pendingShares.js'),
      'assets/app.js': chunk('assets/app.js', {
        facadeModuleId: '/repo/host/app/entry.client.tsx?mf-entry-bootstrap',
        imports: ['assets/vendor.js'],
        dynamicImports: ['assets/route.js'],
      }),
      'assets/vendor.js': chunk('assets/vendor.js'),
      'assets/route.js': chunk('assets/route.js', { isEntry: true }),
    };
    const plugin = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: hostOptions(),
    })[1];
    runConfigResolved(plugin, {
      root: '/repo/host',
      base: '/',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    const ctx = {
      emitFile: () => 'ref',
      getFileName: () => 'assets/hostInit.js',
    } as unknown as Rollup.PluginContext;
    runBuildStart(plugin, ctx, {} as Rollup.NormalizedInputOptions);
    runGenerateBundle(plugin, ctx, { format: 'es' } as Rollup.NormalizedOutputOptions, bundle);

    const paths = bundle['assets/boot.js'].code.match(/__mfWarmupPath of (\[[^\]]*\])/)?.[1];
    // With an HTML entry, injectHostInitPreloads already carries these hints.
    expect(paths && JSON.parse(paths).sort()).toEqual(
      html
        ? undefined
        : ['../remoteEntry.js', './app.js', './hostInit.js', './pendingShares.js', './vendor.js']
    );
  });

  it('skips modulepreloads when disabled', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source:
          '<html><head><script type="module" src="/app/src/main.tsx"></script></head><body></body></html>',
      },
      'assets/chunk-hostInit.D8.js': {
        type: 'chunk',
        name: 'hostInit',
        fileName: 'assets/chunk-hostInit.D8.js',
      },
      'assets/chunk-remoteEntry.u3.js': {
        type: 'chunk',
        name: 'remoteEntry',
        fileName: 'assets/chunk-remoteEntry.u3.js',
      },
      'assets/chunk-_virtual_mf-localSharedImportMap___app.Bl.js': {
        type: 'chunk',
        name: '_virtual_mf-localSharedImportMap___app',
        fileName: 'assets/chunk-_virtual_mf-localSharedImportMap___app.Bl.js',
      },
      'assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js': {
        type: 'chunk',
        name: '_virtual_mf___app__prebuild__antd__prebuild__',
        fileName: 'assets/chunk-_virtual_mf___app__prebuild__antd__prebuild__.js',
      },
      'assets/chunk-index.B_.js': {
        type: 'chunk',
        name: 'index',
        fileName: 'assets/chunk-index.B_.js',
      },
      'assets/index.AA.css': {
        type: 'asset',
        name: 'index',
        fileName: 'assets/index.AA.css',
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '/app/',
      command: 'build',
      build: { rollupOptions: {}, modulePreload: false },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    const html = String(bundle['index.html'].source);
    expect(html).not.toContain('rel="modulepreload"');
    expect(emitted.some((file) => file.fileName === '.vite/mf-preload.json')).toBe(false);
  });

  it('wraps SvelteKit static inline startup behind host init during build', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: unknown[] = [];
    const bundle: any = {
      'index.html': {
        type: 'asset',
        source: `<html><head></head><body><div><script>
{
  __sveltekit_test = { base: new URL(".", location).pathname.slice(0, -1) };
  const element = document.currentScript.parentElement;
  Promise.all([
    import("./_app/immutable/entry/start.js"),
    import("./_app/immutable/entry/app.js")
  ]).then(([kit, app]) => {
    kit.start(app, element);
  });
}
</script></div></body></html>`,
      },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/svelte/host',
      base: '/',
      command: 'build',
      build: { rollupOptions: { input: { client: '/repo/.svelte-kit/generated/client.js' } } },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => (emitted.push(file), 'host-init-ref'),
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit.js',
        emitFile: (file: Rollup.EmittedFile) => (emitted.push(file), 'preload-ref'),
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    expect(bundle['index.html'].source).toContain(
      'await import("/assets/hostInit.js").then(({ initHost }) => initHost());'
    );
    expect(bundle['index.html'].source).toContain('kit.start(app, element);');
    expect(bundle['index.html'].source).not.toContain('type="module" src="/assets/hostInit.js"');
    expect(
      bundle['index.html'].source.match(
        /await import\([^)]+\)\.then\(\(\{ initHost \}\) => initHost\(\)\)/g
      )?.length
    ).toBe(1);
  });

  it('closeBundle does not schedule a retry timer when @sveltejs/kit is absent', () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    mockHasPackageDependency.mockImplementation((pkg: string) => pkg !== '@sveltejs/kit');

    const [, buildPlugin] = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });

    runCloseBundle(buildPlugin);

    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('closeBundle patches SvelteKit static HTML on disk after build', () => {
    vi.useFakeTimers();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-add-entry-closeBundle-svelte-'));
    const buildDir = path.join(tempDir, 'build');
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'hostInit.js'), 'hostInitPromise initHost');
    fs.writeFileSync(
      path.join(buildDir, '200.html'),
      '<html><body><script>{ Promise.all([ import("./start.js") ]).then(([kit, app]) => { kit.start(app, element); }); }</script></body></html>'
    );

    const [, buildPlugin] = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });

    runConfigResolved(buildPlugin, {
      root: tempDir,
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);

    runCloseBundle(buildPlugin);
    vi.runAllTimers();

    const patched = fs.readFileSync(path.join(buildDir, '200.html'), 'utf-8');

    expect(patched).toContain('const __mfCurrentScript = document.currentScript;');
    expect(patched).toContain('.then(({ initHost }) => initHost());');
    expect(patched).toContain('kit.start(app, element);');
  });
});

describe('pluginAddEntry HTML rewriting', () => {
  it('keeps rewriting later HTML assets after a chunk whose file name ends in .html', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const emitted: Rollup.EmittedFile[] = [];
    const html =
      '<html><head><script type="module" src="./src/main.tsx"></script></head><body></body></html>';
    const bundle: any = {
      'page.html': {
        type: 'chunk',
        name: 'page',
        fileName: 'page.html',
        isEntry: false,
        code: '',
        imports: [],
        dynamicImports: [],
      },
      'index.html': { type: 'asset', source: html },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      {
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'host-init-ref';
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit-abc.js',
        emitFile: (file: Rollup.EmittedFile) => {
          emitted.push(file);
          return 'bootstrap-ref-' + emitted.length;
        },
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    expect(bundle['index.html'].source).toContain('src="assets/hostInit-abc.js"');
  });

  it('leaves HTML assets that are not build entries untouched (#1609)', () => {
    const plugins = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: mockNormalizedOptions,
    });
    const buildPlugin = plugins[1];
    const html =
      '<html><head><script type="module" src="./src/main.tsx"></script></head><body></body></html>';
    const dialog =
      '<html><head></head><body><script type="module" src="./dialog.js"></script></body></html>';
    const bundle: any = {
      'vendor/editor/dialog.html': { type: 'asset', source: dialog },
      'index.html': { type: 'asset', source: html },
    };

    runConfigResolved(buildPlugin, {
      root: '/repo/host',
      base: '',
      command: 'build',
      build: { rollupOptions: {} },
    } as unknown as ResolvedConfig);
    runBuildStart(
      buildPlugin,
      { emitFile: () => 'host-init-ref' } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedInputOptions
    );
    runGenerateBundle(
      buildPlugin,
      {
        getFileName: () => 'assets/hostInit-abc.js',
        emitFile: () => 'bootstrap-ref',
        getModuleInfo: (id: string) => (id === '/repo/host/index.html' ? { id } : null),
      } as unknown as Rollup.PluginContext,
      {} as Rollup.NormalizedOutputOptions,
      bundle as unknown as Rollup.OutputBundle,
      false
    );

    expect(bundle['vendor/editor/dialog.html'].source).toBe(dialog);
    expect(bundle['index.html'].source).not.toBe(html);
  });
});
