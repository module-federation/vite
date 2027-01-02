import { SourceMap, type SourceMapPayload } from 'node:module';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  mergeConfig,
  type MinimalPluginContextWithoutEnvironment,
  type Plugin,
  type ResolvedConfig,
  type Rollup,
  type UserConfig,
} from 'vite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { federation } from '../../index';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import { createTempProject, pkg } from '../../utils/__tests__/tempProject';
import { buildApp, resolveViteConfig, startDevServer } from '../../utils/__tests__/viteHarness';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { setPackageDetectionCwd } from '../../utils/packageUtils';
import addEntry from '../pluginAddEntry';

type ProjectOptions = Parameters<typeof startDevServer>[0];
type Command = 'build' | 'serve';

const PAGE =
  '<html><head></head><body><script type="module" src="/src/main.ts"></script></body></html>';
const HYDRATE = 'import { hydrateRoot } from "react-dom/client";\nhydrateRoot(document, null);';
const HOST_INIT_IMPORT = /const __mfHostInit = await import\("[^"]*hostAutoInit[^"]*"\);/;

const reactDom = pkg(
  'react-dom',
  { version: '19.2.4', type: 'module', exports: { './client': './client.js' } },
  { 'client.js': 'export const hydrateRoot = () => {}; export const createRoot = () => {};' }
);

function remote(name: string, options: object = {}) {
  return {
    name,
    type: 'module',
    entry: `http://localhost:5001/${name}/remoteEntry.js`,
    entryGlobalName: name,
    shareScope: 'default',
    ...options,
  };
}

function withPlugins(options: ProjectOptions, ...plugins: Plugin[]): ProjectOptions {
  return { ...options, vite: mergeConfig<UserConfig, UserConfig>(options.vite ?? {}, { plugins }) };
}

/** Some frameworks only tell the bundler about their client entry, not Vite's config. */
function frameworkInput(input: string): Plugin {
  return { name: 'framework-input', options: (options) => ({ ...options, input }) };
}

/** Returns the code of a module after the plugin transformed it, with the preloads of its chunk. */
async function transform(command: Command, options: ProjectOptions, file: string) {
  if (command === 'serve') {
    const server = await startDevServer(options);
    return (await server.transformRequest(file))!.code;
  }
  const modules = new Map<string, string>();
  let plugins: readonly Plugin[] = [];
  await buildApp(
    withPlugins(options, {
      name: 'record-transformed-modules',
      enforce: 'post',
      configResolved(config) {
        plugins = config.plugins.filter(({ name }) => name === 'add-entry');
      },
      transform(code, id) {
        modules.set(id, code);
      },
    })
  );
  const id = [...modules.keys()].find((id) => id.endsWith(file));
  if (!id) throw new Error(`${file} is not part of the build: ${[...modules.keys()].join(', ')}`);
  const code = modules.get(id)!;
  const [rendered] = plugins
    .map(({ renderChunk }) => callHook(renderChunk as never, {}, code, { fileName: id }, {}))
    .filter(Boolean);
  return (rendered as { code: string } | undefined)?.code ?? code;
}

/** Starts a dev server that listens on a port, for tests that need its HTTP responses. */
async function listen(options: ProjectOptions) {
  const server = await startDevServer({
    ...options,
    vite: mergeConfig<UserConfig, UserConfig>(options.vite ?? {}, {
      server: { middlewareMode: false, host: '127.0.0.1', port: 0 },
    }),
  });
  await server.listen();
  const { port } = server.httpServer!.address() as AddressInfo;
  return {
    server,
    request: (url: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${url}`, init),
  };
}

function getScripts(html: string) {
  return Array.from(html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g), ([, src]) =>
    src.replaceAll('&amp;', '&')
  );
}

function getEntryProxy(html: string) {
  const proxy = getScripts(html).find((src) => src.includes('virtual:mf-html-entry-proxy?'));
  if (!proxy) throw new Error(`The page has no entry proxy: ${html}`);
  return proxy;
}

function expectHostInitBefore(code: string, entry: string) {
  expect(code).toMatch(HOST_INIT_IMPORT);
  expect(code).toContain('await __mfHostInit.__tla;');
  expect(code).toContain('const { initHost } = __mfHostInit;');
  expect(code).toContain('await initHost();');
  // Regression (Safari TLA-lowering race): the emulated `__tla` promise must
  // be awaited BEFORE initHost() runs, or `initHost` reads undefined.
  expect(code.indexOf('await __mfHostInit.__tla;')).toBeLessThan(code.indexOf('await initHost();'));
  expect(code).toContain(`})().then(() => import("${entry}"));`);
}

/** Looks up installed packages in a project, for tests that call the hooks themselves. */
function useProjectRoot(root: string) {
  setPackageDetectionCwd(root);
  onTestFinished(() => setPackageDetectionCwd(process.cwd()));
}

describe('pluginAddEntry', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['injects host init into vinext browser entry', 'virtual:vinext-app-browser-entry', true],
    ['does not inject host init into unrelated virtual entries', 'virtual:some-other-entry', false],
  ])('%s during build', async (_name, entry, shouldInject) => {
    const code = await transform(
      'build',
      {
        files: {
          'package.json': { dependencies: { vinext: '1.0.0' } },
          'index.html': PAGE,
          'src/main.ts': `import '${entry}';`,
        },
        vite: {
          plugins: [
            {
              name: 'virtual-entry',
              resolveId: (id) => (id === entry ? id : undefined),
              load: (id) => (id === entry ? 'console.log("browser entry");' : undefined),
            },
          ],
        },
      },
      entry
    );

    expect(code).toContain('console.log("browser entry");');
    expect(/^import "virtual:mf:[^"]*hostAutoInit[^"]*";/.test(code)).toBe(shouldInject);
  });

  it('does not inject twice when the import already exists', async () => {
    useProjectRoot(createTempProject({ 'package.json': { dependencies: { vinext: '1.0.0' } } }));
    const plugin = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'html',
      federationOptions: getDefaultMockOptions(),
    })[1];

    const result = await callHook(
      plugin.transform,
      {} as Rollup.TransformPluginContext,
      'import "/virtual/hostInit.js";\nexport const browserEntry = true;',
      'virtual:vinext-app-browser-entry'
    );

    expect(result).toBeUndefined();
  });

  it('injects host init into a custom client environment among multiple clients', async () => {
    const server = await startDevServer({
      files: { 'src/client.ts': '', 'src/main.ts': 'export const app = true;' },
      federation: { hostInitInjectLocation: 'entry' },
      vite: {
        environments: {
          client: { build: { rollupOptions: { input: 'src/client.ts' } } },
          federation: {
            consumer: 'client',
            build: { rollupOptions: { input: 'src/main.ts' } },
          },
        },
      },
    });

    const result = await server.environments.federation.transformRequest('/src/main.ts');

    expect(result?.code).toMatch(HOST_INIT_IMPORT);
  });

  it('serves stable remoteEntry.js for hash-pattern dev entries', async () => {
    const { request } = await listen({ federation: { filename: 'remoteEntry-[hash]' } });

    const response = await request('/remoteEntry.js?cache=1', {
      headers: { 'sec-fetch-dest': 'document' },
    });

    expect(response.headers.get('content-type')).toBe('text/javascript');
    expect(await response.text()).toMatch(/export \{[^}]*\binit\b/);
  });

  it.each(['drums.js', 'drums-[hash].js'])(
    'serves a manifest whose name starts with the %s dev entry name',
    async (filename) => {
      const { request } = await listen({
        federation: { filename, manifest: { fileName: 'drums.json' } },
      });

      const manifest = await request('/drums.json?t=1');
      const entry = await request('/drums.js?t=1');

      expect(manifest.headers.get('content-type')).toBe('application/json');
      expect(await manifest.json()).toHaveProperty('metaData');
      expect(entry.headers.get('content-type')).toBe('text/javascript');
      expect(await entry.text()).toMatch(/export \{[^}]*\binit\b/);
    }
  );

  it('serves the dev entry for a filename without an extension', async () => {
    const { request } = await listen({ federation: { filename: 'remoteEntry' } });

    const response = await request('/remoteEntry.js');

    expect(await response.text()).toMatch(/export \{[^}]*\binit\b/);
  });

  it('serves the dev remoteEntry.js to HEAD requests', async () => {
    const methods: (string | undefined)[] = [];
    const { request } = await listen(
      withPlugins(
        { federation: { filename: 'remoteEntry.js' } },
        {
          name: 'record-request-methods',
          configureServer(server) {
            server.middlewares.use((req, _res, next) => {
              methods.push(req.method);
              next();
            });
          },
        }
      )
    );

    const response = await request('/remoteEntry.js', { method: 'HEAD' });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript');
    // Some Vite versions only serve modules to GET.
    expect(methods).toEqual(['GET']);
  });

  it.each(['build', 'serve'] as const)(
    'does not inject host init into stylesheet inputs (%s)',
    async (command) => {
      const options: ProjectOptions = {
        files: { 'src/main.ts': 'console.log("app");', 'src/theme.css': 'a { color: red; }' },
        federation: { hostInitInjectLocation: 'entry' },
        vite: { build: { rollupOptions: { input: ['src/main.ts', 'src/theme.css'] } } },
      };

      expect(await transform(command, options, '/src/theme.css')).not.toContain('hostAutoInit');
      expect(await transform(command, options, '/src/main.ts')).toMatch(HOST_INIT_IMPORT);
    }
  );

  it('applies hash-pattern remote filenames to Rolldown chunks', async () => {
    const config = await resolveViteConfig(
      {
        federation: { filename: 'remote-entry-[hash].js' },
        vite: {
          environments: {
            federation: {
              build: { assetsDir: 'static', rolldownOptions: { input: './index.ts' } },
            },
          },
        },
      },
      'build'
    );

    const output = config.environments.federation.build.rolldownOptions
      .output as Rollup.OutputOptions;
    const chunkFileNames = output.chunkFileNames as Function;
    expect(chunkFileNames({ name: 'remoteEntry' })).toBe('remote-entry-[hash].js');
    expect(chunkFileNames({ name: 'other' })).toBe('static/[name]-[hash].js');
  });

  it('preserves the implicit js extension for hash-pattern filenames', async () => {
    const output = await buildApp({
      files: { 'index.html': PAGE, 'src/main.ts': '' },
      federation: { filename: 'remoteEntry-[hash]' },
    });

    const remoteEntry = output.find((file) => file.type === 'chunk' && file.name === 'remoteEntry');
    expect(remoteEntry?.fileName).toMatch(/^remoteEntry-[\w-]{8}\.js$/);
  });

  it.each([
    { exposes: [], expected: /^static\/remoteEntry-[\w-]{8}\.js$/ },
    { exposes: ['./src/main.ts'], expected: /^remoteEntry-[\w-]{8}\.js$/ },
  ])('names the default remote entry with exposes $exposes', async ({ exposes, expected }) => {
    const output = await buildApp({
      files: { 'index.html': PAGE, 'src/main.ts': 'export {};' },
      federation: { exposes: Object.fromEntries(exposes.map((file) => ['./App', file])) },
      vite: { build: { assetsDir: 'static' } },
    });

    const remoteEntry = output.find((file) => file.type === 'chunk' && file.name === 'remoteEntry');
    expect(remoteEntry?.fileName).toMatch(expected);
  });

  it('serves html proxy imports with the configured base', async () => {
    const { server, request } = await listen({
      files: { 'src/main.ts': '' },
      vite: { base: '/subpath/' },
    });
    const html = await server.transformIndexHtml('/', PAGE);

    const code = await (await request(getEntryProxy(html))).text();

    expect(code).toMatch(/import\("\/subpath\/@id\/__x00__virtual:mf:[^"]*hostAutoInit[^"]*"\)/);
    expect(code).toContain('import("/subpath/src/main.ts")');
  });

  describe('html proxy warmup', () => {
    async function requestEntryProxy(federation: ProjectOptions['federation']) {
      const { server, request } = await listen({
        files: {
          ...reactDom,
          ...pkg('installed', { main: 'index.js' }, { 'index.js': '' }),
          'src/main.ts': `import './App.ts'; import 'react-dom/client'; import 'installed';`,
          'src/App.ts': `import './App.css';`,
          'src/App.css': '',
        },
        federation,
        vite: { server: { preTransformRequests: false } },
      });
      const html = await server.transformIndexHtml('/', PAGE);
      const code = await (await request(getEntryProxy(html))).text();
      const transformed = [...server.environments.client.moduleGraph.urlToModuleMap.values()]
        .filter((module) => module.transformResult)
        .map((module) => module.url);
      return { code, transformed };
    }

    it('transforms the entry source graph before serving the html proxy', async () => {
      const { code, transformed } = await requestEntryProxy({ shared: ['react-dom'] });

      expect(code).toContain('import("/src/main.ts")');
      expect(transformed).toEqual(['/src/main.ts', '/src/App.ts', '/src/App.css']);
    });

    it('serves the html proxy without transforming the entry when nothing is shared', async () => {
      const { code, transformed } = await requestEntryProxy({});

      expect(code).toContain('import("/src/main.ts")');
      expect(transformed).toEqual([]);
    });
  });

  it.each([{}, { '@sveltejs/kit': '2.0.0' }])(
    'injects host init into html-script entry during serve when inject is entry (dependencies: %j)',
    async (dependencies) => {
      const code = await transform(
        'serve',
        {
          files: {
            'package.json': { dependencies },
            'index.html': PAGE,
            'src/main.ts': 'export const browserEntry = true;',
          },
          federation: { hostInitInjectLocation: 'entry' },
        },
        '/src/main.ts'
      );

      expectHostInitBefore(code, '/src/main.ts?mf-entry-bootstrap');
      expect(code).not.toContain('globalThis.System.import(src)');
    }
  );

  it('does not wrap the styles of a single-file component whose script is the dev entry', async () => {
    const page = '/src/index.astro?astro&index=0';
    const server = await startDevServer(
      withPlugins(
        { files: { 'src/index.astro': '' } },
        {
          name: 'astro-modules',
          enforce: 'pre',
          load(id) {
            if (id.endsWith('&lang.ts')) return 'console.log("page");';
            if (id.endsWith('&lang.css')) return 'a { color: red; }';
          },
        }
      )
    );

    const script = await server.transformRequest(`${page}&type=script&lang.ts`);
    const style = await server.transformRequest(`${page}&type=style&lang.css`);

    expect(script?.code).toContain('await initHost();');
    expect(style?.code).toContain('color: red');
    expect(style?.code).not.toContain('initHost');
  });

  it('injects host init into the resolved target of an aliased entry input during build (#1413)', async () => {
    const code = await transform(
      'build',
      {
        files: pkg('start', {}, { 'client.ts': 'console.log("start");' }),
        federation: { hostInitInjectLocation: 'entry' },
        vite: {
          build: { rollupOptions: { input: { index: 'virtual:start-entry' } } },
          plugins: [
            {
              name: 'start',
              resolveId(id) {
                if (id === 'virtual:start-entry') return this.resolve('start/client.ts');
              },
            },
          ],
        },
      },
      '/node_modules/start/client.ts'
    );

    expect(code).toContain('await initHost();');
    expect(code).toMatch(/import\("[^"]*\/node_modules\/start\/client\.ts\?mf-entry-bootstrap"\)/);
  });

  it('injects host init into the resolved target of an aliased entry input during serve (#1413)', async () => {
    const { server, request } = await listen({
      federation: { hostInitInjectLocation: 'entry' },
      vite: {
        build: { rollupOptions: { input: { index: 'virtual:start-entry' } } },
        plugins: [
          {
            name: 'start',
            resolveId: (id) => (id === 'virtual:start-entry' ? '\0virtual:start-dev-entry' : null),
            load: (id) =>
              id === '\0virtual:start-dev-entry' ? 'console.log("start");' : undefined,
          },
        ],
      },
    });

    const entry = await server.transformRequest('virtual:start-entry');
    expect(entry?.code).toContain('await initHost();');

    // The framework's virtual module only loads its exact id, so the
    // re-imported copy is served by this plugin.
    const copyUrl = '/@id/__x00__virtual:start-dev-entry?mf-entry-bootstrap';
    expect(entry?.code).toContain(`const __mfEntryUrl = "${copyUrl}";`);
    expect(await (await request(copyUrl)).text()).toContain('console.log("start");');
  });

  // A direct call, because it depends on the bundler version whether the entry body is dropped.
  it('keeps side effects of the re-imported bootstrap entry (#1414)', async () => {
    const plugin = addEntry({
      entryName: 'hostInit',
      entryPath: '/virtual/hostInit.js',
      inject: 'entry',
      federationOptions: getDefaultMockOptions(),
    })[1];

    // A package `sideEffects: false` would otherwise drop the entry body.
    expect(
      await callHook(
        plugin.transform,
        {} as Rollup.TransformPluginContext,
        'hydrateRoot(document);',
        '/node_modules/start/client.tsx?mf-entry-bootstrap'
      )
    ).toEqual({ code: 'hydrateRoot(document);', map: null, moduleSideEffects: true });
  });

  it.each(['build', 'serve'] as const)(
    'imports remoteEntry from the entry only during serve (%s) (#1292)',
    async (command) => {
      // The chunk is emitted in buildStart and reached through dynamic
      // imports. A static side-effect import from the app entry makes Rolldown
      // move the entry module into a shared chunk and emit a re-export facade as
      // `remoteEntry.js`: one extra request on a remote's critical path.
      const code = await transform(
        command,
        {
          files: { 'index.html': PAGE, 'src/main.ts': 'console.log("app");', 'src/App.ts': '' },
          federation: { exposes: { './App': './src/App.ts' } },
        },
        '/src/main.ts'
      );

      expect(/import "[^"]*virtual:mf-REMOTE_ENTRY_ID[^"]*";/.test(code)).toBe(command === 'serve');
    }
  );

  it('maps the dev entry with the remote entry import back to its original lines', async () => {
    const server = await startDevServer({
      files: { 'index.html': PAGE, 'src/main.ts': 'const app = true;\nexport { app };' },
      federation: { exposes: { './App': './src/App.ts' } },
    });

    const result = await server.transformRequest('/src/main.ts');
    const exportLine = result!.code.split('\n').indexOf('export { app };');

    expect(result!.code).toContain('virtual:mf-REMOTE_ENTRY_ID');
    expect(
      new SourceMap(result!.map as unknown as SourceMapPayload).findEntry(exportLine, 0)
    ).toMatchObject({ originalLine: 1, originalColumn: 0 });
  });

  it('does not wrap React Router route modules exposed as client inputs', async () => {
    const routes = [
      'src/root.ts?__react-router-build-client-route',
      'src/routes/child.ts?__react-router-build-client-route',
      // `splitRouteModules` inputs (#1594)
      ...['main', 'clientLoader', 'clientAction', 'clientMiddleware', 'HydrateFallback'].map(
        (chunk) => `src/routes/child.ts?route-chunk=${chunk}`
      ),
    ];
    const server = await startDevServer({
      files: {
        'src/entry.client.ts': 'export const browserEntry = true;',
        'src/root.ts': 'export const loader = () => null;',
        'src/routes/child.ts': 'export const route = true;',
      },
      federation: { hostInitInjectLocation: 'entry' },
      vite: {
        build: {
          rollupOptions: {
            input: ['src/entry.client.ts', ...routes],
            preserveEntrySignatures: 'exports-only',
          },
        },
      },
    });

    for (const route of routes) {
      expect((await server.transformRequest(`/${route}`))?.code).not.toContain('hostAutoInit');
    }

    const entry = await server.transformRequest('/src/entry.client.ts?v=abc123');
    expectHostInitBefore(entry!.code, '/src/entry.client.ts?v=abc123&mf-entry-bootstrap');
  });

  it('wraps the script of a page, even if it has exports that the build keeps', async () => {
    const code = await transform(
      'build',
      {
        files: { 'index.html': PAGE, 'src/main.ts': 'export const app = true;' },
        federation: { hostInitInjectLocation: 'entry' },
        vite: { build: { rollupOptions: { preserveEntrySignatures: 'strict' } } },
      },
      '/src/main.ts'
    );

    expect(code).toContain('await initHost();');
  });

  it('awaits pendingShareLoads after initHost before importing entry', async () => {
    const code = await transform(
      'build',
      {
        files: { 'index.html': PAGE, 'src/main.ts': 'console.log("app");' },
        federation: { hostInitInjectLocation: 'entry' },
      },
      '/src/main.ts'
    );

    expect(code).toContain('await Promise.all(__mfModuleCache.pendingShareLoads)');
    expect(code).toContain('await Promise.all(__mfReactServerModuleCache.pendingShareLoads)');
    expect(code.indexOf('await initHost();')).toBeLessThan(
      code.indexOf('if (__mfModuleCache.pendingShareLoads)')
    );
    expect(code.indexOf('if (__mfModuleCache.pendingShareLoads)')).toBeLessThan(
      code.indexOf('.then(() => import(')
    );
  });

  it('preloads remote-only dev shared wrappers before importing the entry', async () => {
    const code = await transform(
      'serve',
      {
        files: {
          ...pkg('react', { version: '19.2.4', main: 'index.js' }, { 'index.js': '' }),
          ...pkg('non-singleton-share', { version: '1.0.0', main: 'index.js' }, { 'index.js': '' }),
          'index.html': PAGE,
          'src/main.ts': `import 'react'; import 'non-singleton-share';`,
          'src/App.ts': '',
        },
        federation: {
          hostInitInjectLocation: 'entry',
          exposes: { './App': './src/App.ts' },
          shared: { react: { singleton: true }, 'non-singleton-share': { singleton: false } },
        },
      },
      '/src/main.ts'
    );

    expect(code).toMatch(/const __mfSharedPreloadUrls = \["[^"]*__loadShare__react__loadShare__/);
    expect(code).toMatch(/__mfSharedPreloadUrls\.map\(\(src\) => import\(/);
    expect(code).not.toContain('non_mf_2_singleton_mf_2_share');
    expect(code.indexOf('const __mfSharedPreloadUrls =')).toBeLessThan(
      code.indexOf('const __mfReactServerModuleCache')
    );
    expect(code.indexOf('const __mfReactServerModuleCache')).toBeLessThan(
      code.indexOf('.then(() => import(')
    );
  });

  describe('entries that the config does not contain', () => {
    const federation = { hostInitInjectLocation: 'entry' } as const;

    it('wraps hydration entry fallback behind host init during build', async () => {
      const code = await transform(
        'build',
        withPlugins(
          {
            files: { ...reactDom, 'src/entry-client.ts': HYDRATE },
            federation: { ...federation, shared: ['react-dom/client'] },
          },
          frameworkInput('/src/entry-client.ts')
        ),
        '/src/entry-client.ts'
      );

      expect(code).toMatch(HOST_INIT_IMPORT);
      expect(code).toContain('await __mfHostInit.__tla;');
      expect(code).toContain('const { initHost } = __mfHostInit;');
      // Still-unseeded share wrappers are evaluated after the remote preloads and before the pendingShareLoads barrier.
      const order = [
        'await initHost();',
        'await __mfPendingShares.preloadPendingShares();',
        'await Promise.all(__mfModuleCache.pendingShareLoads)',
      ].map((statement) => code.indexOf(statement));
      expect(order[0]).toBeGreaterThan(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(code).toMatch(
        /\}\)\(\)\.then\(\(\) => import\("[^"]*\/src\/entry-client\.ts\?mf-entry-bootstrap"\)\);/
      );
    });

    // Nitro/TanStack Start + hostInitInjectLocation:'entry' + bridge-react: dev must
    // use the same await initHost() bootstrap as build, not a bare side-effect import.
    it('wraps only the first dev hydration entry, also on repeated transforms', async () => {
      const server = await startDevServer({
        files: {
          ...reactDom,
          'src/entry-client.ts': HYDRATE,
          'src/other-client.ts': HYDRATE,
        },
        federation,
      });

      for (let attempt = 0; attempt < 2; attempt++) {
        const entry = await server.transformRequest('/src/entry-client.ts');
        expectHostInitBefore(entry!.code, '/src/entry-client.ts?mf-entry-bootstrap');
        expect(entry!.code).not.toMatch(/^import "[^"]*hostAutoInit/m);
        server.moduleGraph.invalidateAll();
      }
      const other = await server.transformRequest('/src/other-client.ts');
      expect(other?.code).not.toContain('initHost');
    });

    it.each(['', '?v=123'])(
      'does not consume hydration fallback for a workspace source outside the app root (query: "%s")',
      async (query) => {
        const server = await startDevServer({
          files: {
            ...reactDom,
            'app/src/entry-client.ts': HYDRATE,
            'packages/i18n/src/index.ts': HYDRATE,
          },
          root: 'app',
          federation,
          vite: { server: { fs: { strict: false } } },
        });
        const source = path.join(server.config.root, '../packages/i18n/src/index.ts');

        const workspaceSource = await server.transformRequest(`/@fs${source}${query}`);
        const entry = await server.transformRequest('/src/entry-client.ts');

        expect(workspaceSource?.code).not.toContain('initHost');
        expect(entry?.code).toContain('await initHost();');
      }
    );

    it('wraps a virtual hydration entry', async () => {
      const code = await transform(
        'serve',
        withPlugins(
          { files: reactDom, federation },
          {
            name: 'virtual-client-entry',
            resolveId: (id) => (id === 'app-client-entry' ? '\0app-client-entry.tsx' : undefined),
            load: (id) => (id === '\0app-client-entry.tsx' ? HYDRATE : undefined),
          }
        ),
        'app-client-entry'
      );

      expect(code).toContain('await initHost();');
    });

    it.each(['serve', 'build'] as const)(
      "wraps only React Router v8's client entry during %s",
      async (command) => {
        const entry = 'node_modules/@react-router/dev/dist/config/defaults/entry.client.tsx';
        const options = withPlugins(
          {
            files: {
              ...reactDom,
              'app/hydrate-client.ts': `
                import { hydrateRoot } from 'react-dom/client';
                export function hydrate() { hydrateRoot(document, 'HydratedRouter'); }
              `,
              [entry]: `import { hydrate } from "/app/hydrate-client.ts";\nhydrate();`,
            },
            federation,
          },
          ...(command === 'build' ? [frameworkInput(`/${entry}`)] : [])
        );

        expect(await transform(command, options, '/app/hydrate-client.ts')).not.toContain(
          'initHost'
        );
        const code = await transform(command, options, `/${entry}`);
        expect(code).toContain('await initHost();');
        expect(code).toMatch(/import\("[^"]*\/entry\.client\.tsx\?mf-entry-bootstrap"\)/);
      }
    );

    it('does not consume hydration fallback on MF internal virtual share modules', async () => {
      const server = await startDevServer({
        files: {
          ...reactDom,
          'src/entry-client.ts': HYDRATE,
          'src/lib.ts': `import { hydrateRoot } from 'react-dom/client'; console.log(hydrateRoot);`,
        },
        federation: { ...federation, shared: { 'react-dom/': { singleton: true } } },
      });
      const lib = await server.transformRequest('/src/lib.ts?mf-entry-bootstrap');
      const [shareUrl] = /[^"]*__loadShare__[^"]*/.exec(lib!.code)!;

      const share = await server.transformRequest(shareUrl);
      const entry = await server.transformRequest('/src/entry-client.ts');

      expect(share?.code).toContain('hydrateRoot');
      expect(share?.code).not.toContain('mf-entry-bootstrap');
      expectHostInitBefore(entry!.code, '/src/entry-client.ts?mf-entry-bootstrap');
    });

    // Custom Vue SSR clients (Nitro, not Nuxt) mount via `app.mount('#root')` with
    // createSSRApp/createApp in a separate module, so the React hydrateRoot match
    // never fires. The selector-string mount must trigger the same host-init
    // bootstrap so bridge-vue remotes find an initialized runtime on first render.
    it('wraps Vue mount entry fallback behind host init during dev serve', async () => {
      const code = await transform(
        'serve',
        {
          files: {
            'src/entry-client.ts': `import { app } from './appBootstrap';\napp.mount('#root', true);`,
            'src/appBootstrap.ts': 'export const app = { mount() {} };',
          },
          federation,
        },
        '/src/entry-client.ts'
      );

      expectHostInitBefore(code, '/src/entry-client.ts?mf-entry-bootstrap');
    });
  });

  it('wraps relative string rollup input during dev serve', async () => {
    const code = await transform(
      'serve',
      {
        files: { 'app/entry-client.ts': 'console.log("app");' },
        federation: { hostInitInjectLocation: 'entry' },
        vite: { build: { rollupOptions: { input: './app/entry-client.ts' } } },
      },
      '/app/entry-client.ts'
    );

    expectHostInitBefore(code, '/app/entry-client.ts?mf-entry-bootstrap');
  });

  describe('remote preloads in the host bootstrap', () => {
    function host(
      main: string,
      { files, ...federation }: ProjectOptions['federation'] & Pick<ProjectOptions, 'files'> = {}
    ): ProjectOptions {
      return {
        files: { 'index.html': PAGE, 'src/main.ts': main, ...files },
        federation: { name: 'host', hostInitInjectLocation: 'entry', ...federation },
      };
    }

    it('preloads imported scoped remote subpaths without the config-registered bare alias', async () => {
      const code = await transform(
        'build',
        host(`import '@scope/remote/Button';`, {
          remotes: { '@scope/remote': remote('@scope/remote') },
        }),
        '/src/main.ts'
      );

      expect(code).toMatch(
        /__mfPreloadRemote\("[^"]*@scope\/remote\/Button", "@scope\/remote\/Button"\)/
      );
      expect(code).not.toMatch(/__mfPreloadRemote\([^)]*"@scope\/remote"\)/);
      expect(code).toContain('runtime.loadRemote(runtimeRemote)');
      // A preload failure must not abort host bootstrap.
      expect(code).toContain('await Promise.allSettled(__mfRemotePreloads);');
      expect(code).not.toContain('Promise.all(__mfRemotePreloads)');
    });

    it('preloads a bare remote alias only when the app imported the root expose', async () => {
      const code = await transform(
        'build',
        host(`import '@scope/remote';`, { remotes: { '@scope/remote': remote('@scope/remote') } }),
        '/src/main.ts'
      );

      expect(code).toMatch(/__mfPreloadRemote\("[^"]*@scope\/remote", "@scope\/remote"\)/);
      expect(code).toContain('runtime.loadRemote(runtimeRemote)');
    });

    const mixedRemotes = {
      remote: remote('remote'),
      legacy: remote('legacy', { type: 'var' }),
      manifest: remote('manifest', { entry: 'http://localhost:5003/mf-manifest.json' }),
    };
    const importMixedRemotes = `
      import 'remote/Route'; import 'remote/Button'; import 'legacy/Widget'; import 'manifest/App';
    `;

    it('prefetches module-type remote entries before host init for version-first', async () => {
      const code = await transform(
        'build',
        host(importMixedRemotes, { remotes: mixedRemotes }),
        '/src/main.ts'
      );

      // Deduped across remote modules; script-loaded (var) remotes are excluded.
      expect(code).toContain(
        'const __mfRemoteEntryPrefetchUrls = ["http://localhost:5001/remote/remoteEntry.js"];'
      );
      expect(code).not.toContain('http://localhost:5001/legacy/remoteEntry.js');
      // A manifest is read for its entry URL, not imported.
      expect(code).toContain('of ["http://localhost:5003/mf-manifest.json"]');
      // A prefetch failure must stay silent; loadRemote reports real errors later.
      expect(code).toContain(
        'import(/* @vite-ignore */ __mfRemoteEntryPrefetchUrl).catch(() => {});'
      );
      // The prefetch must start before host init so entry downloads overlap
      // shared preloads instead of queueing behind them.
      const prefetchIndex = code.indexOf('__mfRemoteEntryPrefetchUrls');
      expect(prefetchIndex).toBeLessThan(code.indexOf('(async () => {'));
      expect(prefetchIndex).toBeLessThan(code.indexOf('await initHost();'));
      expect(code).not.toMatch(/^await /m);
    });

    it('warms a manifest without emitting an expose scan for a dynamic import', async () => {
      const code = await transform(
        'build',
        host("import('manifest/App')", { remotes: mixedRemotes }),
        '/src/main.ts'
      );
      expect(code).toContain('of ["http://localhost:5003/mf-manifest.json"]');
      expect(code).not.toContain('of exposes)');
    });

    // A runtime plugin can rewrite the request, and a remote can read a provided runtime at module scope.
    it.each([{ runtimePlugins: ['./auth.js'] }, { experiments: { provideExternalRuntime: true } }])(
      'does not read remote manifests early with %j',
      async (options) => {
        const code = await transform(
          'build',
          host(importMixedRemotes, {
            files: { 'auth.js': 'export default () => ({ name: "auth" });' },
            remotes: mixedRemotes,
            ...options,
          }),
          '/src/main.ts'
        );

        expect(code).toContain('__mfRemoteEntryPrefetchUrls');
        expect(code).not.toContain('mf-manifest.json');
      }
    );

    it('prefetches configured remote entries without loadRemote of an unimported bare alias', async () => {
      const code = await transform(
        'build',
        host('console.log("app");', { remotes: { remote: remote('remote') } }),
        '/src/main.ts'
      );

      expect(code).toContain(
        'const __mfRemoteEntryPrefetchUrls = ["http://localhost:5001/remote/remoteEntry.js"];'
      );
      expect(code).not.toContain('__mfPreloadRemote');
      expect(code).not.toContain('runtime.loadRemote(runtimeRemote)');
      expect(code).toContain('await initHost();');
    });

    it.each(['build', 'serve'] as const)(
      'preloads statically imported loaded-first remotes (%s)',
      async (command) => {
        const code = await transform(
          command,
          host(`import 'employees/staff'; import('employees/lazy');`, {
            shareStrategy: 'loaded-first',
            remotes: { employees: remote('employees') },
          }),
          '/src/main.ts'
        );

        expect(code).toContain('__mfPreloadRemote(');
        expect(code).toContain('employees/staff');
        expect(code).not.toContain('employees/lazy');
        expect(code).toContain('await Promise.all(__mfRemotePreloads);');
        expect(code).not.toContain('Promise.allSettled(__mfRemotePreloads)');
        expect(code).toContain('runtime.registerRemotes([registration]);');
        expect(code).toContain('throw error;');
        expect(code).toContain('})().then(() => import(');
      }
    );

    it('reuses preload code for multiple static imports of a loaded-first alias', async () => {
      const code = await transform(
        'build',
        host(`import 'a/Z'; import 'a/sub/One'; import 'a/A'; import 'a/sub/Two';`, {
          shareStrategy: 'loaded-first',
          remotes: { a: remote('a'), 'a/sub': remote('sub') },
        }),
        '/src/main.ts'
      );

      expect(code.match(/"alias":"a"/g)).toHaveLength(1);
      expect(code.match(/"alias":"a\/sub"/g)).toHaveLength(1);
      expect(code).toContain(
        '[__mfLoad0("/A"),__mfLoad0("/Z"),__mfLoad1("/One"),__mfLoad1("/Two")]'
      );
    });

    // loaded-first defers remote loading to the runtime — the host bootstrap
    // must not preload, so an offline remote can never blank the host.
    it.each(['build', 'serve'] as const)(
      'does not preload a dynamic-only remote with loaded-first (%s)',
      async (command) => {
        const code = await transform(
          command,
          host(`import('employees/lazy');`, {
            shareStrategy: 'loaded-first',
            remotes: { employees: remote('employees') },
          }),
          '/src/main.ts'
        );

        expect(code).not.toContain('__mfPreloadRemote');
        expect(code).not.toContain('loadRemote');
        expect(code).not.toContain('__mfRemotePreloads');
        expect(code).toContain('await initHost();');
      }
    );
  });

  describe('dev HTML', () => {
    it.each([
      [
        'rewrites dev HTML entry scripts to external proxy modules',
        '',
        'type="module"',
        '"/src/main.ts"',
      ],
      [
        'rewrites the active entry after comments and inline script text',
        '<!-- <script type=module src=/old.js></script> --><script>const marker = "<!--";</script>',
        'type = module data-src="/lazy.js"',
        '/src/main.ts',
      ],
    ])('%s', async (_name, beforeEntry, attrs, src) => {
      const server = await startDevServer({ files: { 'index.html': '<html></html>' } });

      const html = await server.transformIndexHtml(
        '/index.html',
        `<html><head></head><body>${beforeEntry}<script ${attrs} src=${src}></script></body></html>`
      );

      expect(html).toContain('src="/@vite/client"');
      expect(html).toContain(beforeEntry);
      expect(html).toContain(`<script ${attrs} src="/@id/__x00__virtual:mf-html-entry-proxy?`);
      expect(html).not.toContain('await import(');
      expect(html).not.toContain('<script type="module">');
    });

    it('rewrites dev html entry scripts when host init inject is entry', async () => {
      const server = await startDevServer({ federation: { hostInitInjectLocation: 'entry' } });

      const html = await server.transformIndexHtml(
        '/',
        '<html><head><script type="module" src="/_nuxt/entry.async.js"></script></head></html>'
      );

      const query = new URL(getEntryProxy(html), 'http://localhost').searchParams;
      expect(query.get('init')).toMatch(/^\/@id\/__x00__virtual:mf:.*hostAutoInit/);
      expect(query.get('entry')).toBe('/_nuxt/entry.async.js');
    });

    it('resolves virtual dev html entries through Vite before bootstrapping', async () => {
      const entry = 'virtual:/@storybook/builder-vite/vite-app.js';
      const server = await startDevServer({ files: { 'index.html': '<html></html>' } });
      const html = await server.transformIndexHtml(
        '/index.html',
        `<html><head></head><body><script type="module" src="${entry}"></script></body></html>`
      );

      const proxy = await server.transformRequest(getEntryProxy(html));

      expect(proxy?.code).toContain(`const __mfEntryUrl = "/@id/__x00__${entry}";`);
      expect(proxy?.code).toMatch(
        /\}\)\(\)\.then\(\(\) => import\(\/\* @vite-ignore \*\/ [^;]*__mfEntryUrl[^;]*\)\);/
      );
    });

    it('rewrites entry scripts and resolves proxy imports with non-root base (#590)', async () => {
      const server = await startDevServer({
        files: { 'index.html': '<html></html>', 'src/main.ts': '' },
        vite: { base: '/foo/' },
      });

      // User's HTML with a non-root base — entry src may or may not include base
      const html = await server.transformIndexHtml(
        '/index.html',
        '<html><head></head><body><script type="module" src="/foo/src/main.ts"></script></body></html>'
      );

      // Vite client must not be rewritten
      expect(html).toContain('src="/foo/@vite/client"');
      const proxy = getEntryProxy(html);
      expect(proxy).toMatch(/^\/foo\/@id\/__x00__virtual:mf-html-entry-proxy\?/);
      // The query has no base: Vite adds it to every import it resolves.
      expect(proxy.slice(proxy.indexOf('?'))).not.toContain('foo');

      const code = (await server.transformRequest(proxy.replace('/foo/', '/')))!.code;
      expect(code).toMatch(
        /const __mfHostInit = await import\("\/foo\/@id\/__x00__virtual:mf:[^"]*hostAutoInit/
      );
      expect(code).toContain('await __mfHostInit.__tla;');
      expect(code).toContain('const { initHost } = __mfHostInit;');
      expect(code).toContain('await initHost();');
      expect(code).toContain('})().then(() => import("/foo/src/main.ts"));');
      expect(code).not.toContain('/foo/foo/');
      expect(code).not.toContain('globalThis.System.import(src)');
    });
  });

  it('builds an app that imports a file with a percent sign in its name', async () => {
    const output = await buildApp({
      files: {
        'index.html': '<script type="module" src="/main.js"></script>',
        'main.js': `import('./100%.js');`,
        '100%.js': 'console.log("percent");',
      },
      federation: { name: 'host' },
    });

    expect(
      output.some((file) => file.type === 'chunk' && file.facadeModuleId?.endsWith('/100%.js'))
    ).toBe(true);
  });

  it('wraps an entry with a percent sign in its name once', async () => {
    const output = await buildApp({
      files: { '100%.js': 'console.log("percent");' },
      federation: { name: 'host', hostInitInjectLocation: 'entry' },
      vite: { build: { rollupOptions: { input: '100%.js' } } },
    });

    const wrapped = output.filter(
      (file) => file.type === 'chunk' && file.facadeModuleId?.includes('mf-entry-bootstrap')
    );
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]).toMatchObject({
      facadeModuleId: expect.stringMatching(/\/100%\.js\?mf-entry-bootstrap$/),
      code: expect.stringContaining('console.log("percent")'),
    });
  });

  it('skips entry emission and bootstrap transforms during SvelteKit SSR builds', async () => {
    const output = await buildApp({
      files: {
        'package.json': { dependencies: { '@sveltejs/kit': '2.0.0' } },
        '.svelte-kit/generated/server/index.js': 'export const server = true;',
      },
      federation: { remotes: { remote: remote('remote') } },
      vite: {
        build: { ssr: true, rollupOptions: { input: '.svelte-kit/generated/server/index.js' } },
      },
    });

    const names = output.map((file) => (file.type === 'chunk' ? file.name : file.fileName));
    expect(names).toContain('index');
    expect(names).not.toContain('hostInit');
    expect(names).not.toContain('remoteEntry');
    expect(output.some((file) => file.type === 'chunk' && file.code.includes('__mfHostInit'))).toBe(
      false
    );
  });

  describe('dev entries without a page', () => {
    it.each([
      ['SvelteKit server modules', '/.svelte-kit/generated/server/internal.js'],
      ['Vite internal virtual modules', '\0vite/modulepreload-polyfill.js'],
    ])('does not inject host init into %s', async (_name, id) => {
      const server = await startDevServer({
        files: {
          'package.json': { dependencies: { '@sveltejs/kit': '2.0.0' } },
          '.svelte-kit/generated/server/internal.js': 'export const server = true;',
          'src/main.ts': 'export const app = true;',
        },
      });

      expect((await server.transformRequest(id))?.code).not.toContain('hostAutoInit');
      // The first client module still gets the bootstrap.
      expect((await server.transformRequest('/src/main.ts'))?.code).toMatch(HOST_INIT_IMPORT);
    });

    it('skips the bootstrap in a remote', async () => {
      const code = await transform(
        'serve',
        {
          files: { 'src/main.ts': 'export const app = true;', 'src/App.ts': '' },
          federation: { exposes: { './App': './src/App.ts' } },
        },
        '/src/main.ts'
      );

      expect(code).not.toContain('initHost');
    });

    it('still wraps the hydration entry of a remote with entry injection', async () => {
      const code = await transform(
        'serve',
        {
          files: { ...reactDom, 'src/entry-client.ts': HYDRATE, 'src/App.ts': '' },
          federation: {
            hostInitInjectLocation: 'entry',
            exposes: { './App': './src/App.ts' },
          },
        },
        '/src/entry-client.ts'
      );

      expect(code).toContain('await initHost();');
    });
  });

  it('does not replace exposed modules that are also rollup inputs', async () => {
    const code = await transform(
      'build',
      {
        files: { 'src/expose.ts': 'export function render() {}' },
        federation: {
          hostInitInjectLocation: 'entry',
          exposes: { './expose': './src/expose.ts' },
        },
        vite: { build: { rollupOptions: { input: 'src/expose.ts' } } },
      },
      '/src/expose.ts'
    );

    expect(code).toContain('export function render() {}');
    expect(code).not.toContain('initHost');
  });

  describe('built HTML', () => {
    type Output = Awaited<ReturnType<typeof buildApp>>;

    const page = { 'index.html': PAGE, 'src/main.ts': 'console.log("app");' };

    function getHtml(output: Output, fileName = 'index.html') {
      const html = output.find((file) => file.fileName === fileName);
      if (html?.type !== 'asset') throw new Error(`${fileName} is not part of the output`);
      return String(html.source);
    }

    function getBootstrap(output: Output) {
      const bootstrap = output.find((file) => file.fileName.includes('mf-entry-bootstrap-'));
      if (bootstrap?.type !== 'asset') throw new Error('The output has no entry bootstrap');
      return { fileName: bootstrap.fileName, source: String(bootstrap.source) };
    }

    function getChunk(output: Output, name: string) {
      const chunk = output.find((file) => file.type === 'chunk' && file.name.includes(name));
      if (chunk?.type !== 'chunk') throw new Error(`The output has no chunk named ${name}`);
      return chunk;
    }

    function getModulePreloads(html: string) {
      return Array.from(
        html.matchAll(/<link rel="modulepreload" crossorigin href="([^"]+)">/g),
        ([, href]) => href
      );
    }

    it('uses Vite 8 rolldownOptions.input to detect HTML entries', async () => {
      const output = await buildApp({
        files: { 'indexProd.html': PAGE, 'src/main.ts': 'console.log("app");' },
        vite: { build: { rolldownOptions: { input: { main: 'indexProd.html' } } } },
      });

      const { fileName } = getBootstrap(output);
      expect(fileName).toMatch(/^assets\/mf-entry-bootstrap-0-[a-f0-9]{8}\.js$/);
      expect(getChunk(output, 'hostInit')).toBeDefined();
      expect(getHtml(output, 'indexProd.html')).toContain(fileName);
    });

    it('preserves an implicit HTML entry alongside a custom client entry', async () => {
      const output = await buildApp({
        files: { ...page, 'src/federation.ts': '' },
        vite: {
          environments: {
            federation: {
              consumer: 'client',
              build: { rollupOptions: { input: 'src/federation.ts' } },
            },
          },
        },
      });

      const { fileName, source } = getBootstrap(output);
      expect(getHtml(output)).toContain(fileName);
      expect(source).toMatch(/__mfImport\("\.\/hostInit-[^"]+\.js"\)/);
      expect(source).toMatch(/__mfImport\("\.\/index-[^"]+\.js"\)/);
    });

    it.each([
      ['at root', '[name]-[hash].js', '', '/'],
      ['in the directory of host init', 'static/js/[name]-[hash].js', 'static/js/', '/'],
      ['without the Vite base (base: /app/)', 'static/js/[name]-[hash].js', 'static/js/', '/app/'],
    ])('emits the bootstrap %s', async (_name, chunkFileNames, directory, base) => {
      const output = await buildApp({
        files: page,
        vite: {
          base,
          build: {
            rollupOptions: { output: { chunkFileNames, entryFileNames: 'src/[name].js' } },
          },
        },
      });

      const { fileName, source } = getBootstrap(output);
      expect(fileName.replace(/[a-f0-9]{8}\.js$/, '')).toBe(`${directory}mf-entry-bootstrap-0-`);
      const hostInit = getChunk(output, 'hostInit').fileName;
      expect(source).toContain(
        directory
          ? `__mfImport("./${path.posix.basename(hostInit)}")`
          : `__mfImport("/${hostInit}")`
      );
      expect(source).toContain(
        directory ? '__mfImport("../../src/index.js")' : '__mfImport("/src/index.js")'
      );
    });

    it('does not rebase absolute URLs from renderBuiltUrl in bootstrap', async () => {
      const output = await buildApp({
        files: page,
        vite: {
          experimental: {
            renderBuiltUrl: (filename) =>
              filename.includes('hostInit')
                ? 'https://cdn.example.com/hostInit-abc.js'
                : { relative: true },
          },
        },
      });

      expect(getBootstrap(output).source).toContain(
        '__mfImport("https://cdn.example.com/hostInit-abc.js")'
      );
      expect(getModulePreloads(getHtml(output))).toContain(
        'https://cdn.example.com/hostInit-abc.js'
      );
    });

    describe('host init preload manifest', () => {
      async function buildPreloads({
        inject = 'entry',
        html = false,
        build = {},
        environmentBuild = {},
        routes = [],
        exposes = {},
      }: {
        inject?: 'html' | 'entry';
        html?: boolean;
        build?: UserConfig['build'];
        environmentBuild?: UserConfig['build'];
        routes?: string[];
        exposes?: Record<string, string>;
      } = {}) {
        const output = await buildApp({
          files: {
            ...(html ? { 'index.html': PAGE } : {}),
            'src/main.ts': `import 'remote/ui'; import './helper.ts';`,
            'src/helper.ts': 'console.log("helper");',
            'src/root.ts': `import './helper.ts'; export default "root";`,
          },
          federation: {
            name: 'host',
            hostInitInjectLocation: inject,
            remotes: { remote: remote('remote', { entry: '/cdn/remoteEntry.js' }) },
            exposes,
          },
          vite: {
            base: '/app/',
            build: {
              manifest: true,
              rollupOptions: html
                ? {}
                : { input: ['src/main.ts', ...routes], preserveEntrySignatures: 'exports-only' },
              ...build,
            },
            environments: { client: { build: environmentBuild } },
          },
        });
        const manifest = output.find((file) => file.fileName === '.vite/mf-preload.json');
        return {
          output,
          preloads: manifest?.type === 'asset' ? JSON.parse(String(manifest.source)) : undefined,
        };
      }

      it.each(['html', 'entry'] as const)(
        'matches HTML hints with %s injection',
        async (inject) => {
          const { output, preloads } = await buildPreloads({ inject, html: true });

          expect(preloads.remoteEntries).toEqual(['/cdn/remoteEntry.js']);
          expect(preloads.hostInit).toContain(getChunk(output, 'hostInit').fileName);
          const hrefs = getModulePreloads(getHtml(output));
          for (const file of [
            ...preloads.remoteEntries,
            ...preloads.hostInit.map((file: string) => `/app/${file}`),
          ]) {
            expect(hrefs).toContain(file);
          }
        }
      );

      it('leaves out exposes, which only hosts load', async () => {
        const { output, preloads } = await buildPreloads({
          exposes: { './Root': './src/root.ts' },
        });

        expect(preloads.hostInit).toContain(getChunk(output, 'main').fileName);
        expect(preloads.hostInit).not.toContain(getChunk(output, 'root').fileName);
      });

      it.each(['html', 'entry'] as const)(
        'emits without HTML with %s injection',
        async (inject) => {
          const { output, preloads } = await buildPreloads({ inject });

          expect(preloads.hostInit).toContain(getChunk(output, 'hostInit').fileName);
          expect(preloads.remoteEntries).toEqual(['/cdn/remoteEntry.js']);
          expect(preloads.remoteManifests).toEqual([]);
        }
      );

      it.each([{ modulePreload: false }, { manifest: false }, { ssr: true }] as const)(
        'does not emit for %j',
        async (build) => {
          expect((await buildPreloads({ build })).preloads).toBeUndefined();
        }
      );

      it('emits when build.manifest is a custom path', async () => {
        const { preloads } = await buildPreloads({ build: { manifest: 'assets/manifest.json' } });

        expect(preloads).toBeDefined();
      });

      it('emits when only the client environment enables build.manifest', async () => {
        // React Router sets `build.manifest` per environment, not at the top level.
        const { preloads } = await buildPreloads({
          build: { manifest: false },
          environmentBuild: { manifest: true },
        });

        expect(preloads).toBeDefined();
      });

      it('does not emit when the client environment disables build.manifest', async () => {
        const { output, preloads } = await buildPreloads({
          html: true,
          environmentBuild: { manifest: false },
        });

        expect(preloads).toBeUndefined();
        expect(getHtml(output)).toContain('rel="modulepreload"');
      });

      it('drops the asset and HTML hints when the client environment disables modulePreload', async () => {
        const { output, preloads } = await buildPreloads({
          html: true,
          environmentBuild: { modulePreload: false },
        });

        expect(preloads).toBeUndefined();
        expect(getHtml(output)).not.toContain('modulepreload');
      });

      it.each(['html', 'entry'] as const)(
        'leaves React Router route entries out with %s injection',
        async (inject) => {
          const { output, preloads } = await buildPreloads({
            inject,
            routes: [
              'src/root.ts?__react-router-build-client-route',
              'src/root.ts?route-chunk=clientLoader',
            ],
          });

          const routes = output.filter(
            (file) => file.type === 'chunk' && file.facadeModuleId?.includes('/src/root.ts?')
          );
          expect(routes).toHaveLength(2);
          for (const route of routes) expect(preloads.hostInit).not.toContain(route.fileName);
          const app = output.find(
            (file) =>
              file.type === 'chunk' &&
              file.facadeModuleId?.endsWith(
                inject === 'html' ? '/src/main.ts' : '/src/main.ts?mf-entry-bootstrap'
              )
          );
          expect(preloads.hostInit).toContain(app!.fileName);
          expect(preloads.hostInit).toContain(getChunk(output, 'hostInit').fileName);
        }
      );
    });

    it('preloads the init chain, without the chunks of single shares, remotes and routes', async () => {
      const output = await buildApp({
        files: {
          ...pkg(
            'antd',
            { version: '5.0.0', main: 'index.js' },
            { 'index.js': 'export const a = 1;' }
          ),
          'index.html': PAGE,
          'src/main.ts': `import './style.css'; import('./route/index.ts');`,
          'src/style.css': 'a { color: red; }',
          'src/route/index.ts': `import { a } from 'antd'; import B from 'widget/App'; console.log(a, B);`,
        },
        federation: { shared: ['antd'], remotes: { widget: remote('widget') } },
        vite: { base: '/app/' },
      });

      const html = getHtml(output);
      const hrefs = getModulePreloads(html);
      for (const name of ['hostInit', 'remoteEntry', 'pendingShares', 'localSharedImportMap']) {
        const chunk = output.find(
          (file) =>
            file.type === 'chunk' &&
            (file.name.includes(name) || Object.keys(file.modules).some((id) => id.includes(name)))
        );
        expect(hrefs, name).toContain(`/app/${chunk!.fileName}`);
      }
      // Statically imported by hostInit but matching no preload-name pattern:
      // modulepreload does not fetch imports, so it must be preloaded explicitly.
      expect(getChunk(output, 'hostInit').imports.length).toBeGreaterThan(0);
      for (const file of getChunk(output, 'hostInit').imports) {
        expect(hrefs).toContain(`/app/${file}`);
      }
      expect(html).not.toContain('__prebuild__');
      expect(html).not.toContain('__loadShare__');
      // Remote wrappers are only needed by the pages that render that remote (#1291)
      expect(html).not.toContain('__loadRemote__');
      // A lazy route whose facade module is an `index.ts` file is also named
      // 'index' by the bundler, but it is not the app entry.
      const route = output.find(
        (file) => file.type === 'chunk' && file.facadeModuleId?.endsWith('/src/route/index.ts')
      );
      expect(html).not.toContain(route!.fileName);
      expect(hrefs.some((href) => href.endsWith('.css'))).toBe(false);
      expect(new Set(hrefs).size).toBe(hrefs.length);
    });

    it('injects modulepreload links for module-type remote entry URLs', async () => {
      const output = await buildApp({
        files: {
          'index.html': PAGE,
          'src/main.ts': `import 'remote/Route'; import 'legacy/Widget'; import 'byManifest/Widget';`,
        },
        federation: {
          remotes: {
            remote: remote('remote'),
            legacy: remote('legacy', { type: 'var' }),
            byManifest: remote('byManifest', { entry: '/byManifest/mf-manifest.json' }),
          },
        },
      });

      const html = getHtml(output);
      // Module remote entries start downloading at HTML parse time instead of
      // waiting for the bootstrap script to download and evaluate.
      expect(getModulePreloads(html)).toContain('http://localhost:5001/remote/remoteEntry.js');
      // Script-loaded (var) remotes are not module imports; no modulepreload.
      expect(html).not.toContain('http://localhost:5001/legacy/remoteEntry.js');
      // A manifest is fetched, not imported.
      expect(html).toContain(
        '<link rel="preload" as="fetch" crossorigin href="/byManifest/mf-manifest.json">'
      );
      expect(getModulePreloads(html)).not.toContain('/byManifest/mf-manifest.json');
    });

    it('injects init-chain modulepreloads beside the entry script with entry injection', async () => {
      const output = await buildApp({
        files: {
          'html/app.html':
            '<div id="root"></div><script type="module" src="/src/main.ts"></script>',
          'src/main.ts': `import 'remote/ui'; import('./route.ts');`,
          'src/route.ts': 'console.log("route");',
        },
        federation: {
          hostInitInjectLocation: 'entry',
          remotes: { remote: remote('remote', { entry: '/cdn/remote/remoteEntry.js' }) },
        },
        vite: {
          base: '/app/',
          build: { rollupOptions: { input: 'html/app.html' } },
          plugins: [
            {
              name: 'page-fragments',
              transformIndexHtml: {
                order: 'post',
                handler(html) {
                  const end = '</script>';
                  const start = html.indexOf('<script');
                  const script = html.slice(start, html.indexOf(end, start) + end.length);
                  return `<!-- app:body -->${html.replace(script, '')}<!-- app:footer -->${script}<!-- app:footer end -->`;
                },
              },
            },
          ],
        },
      });

      const html = getHtml(output, 'html/app.html');
      // Headless fragment: hints stay inside the footer region with the script.
      const footer = html.slice(html.indexOf('<!-- app:footer -->'), html.indexOf('<script'));
      const app = output.find(
        (file) => file.type === 'chunk' && file.facadeModuleId?.endsWith('?mf-entry-bootstrap')
      );
      for (const href of [
        '/cdn/remote/remoteEntry.js',
        `/app/${getChunk(output, 'hostInit').fileName}`,
        `/app/${app!.fileName}`,
      ]) {
        expect(getModulePreloads(footer)).toContain(href);
      }
      expect(html).not.toContain(getChunk(output, 'route').fileName);
      // The entry script itself is left alone.
      const [entry] = getScripts(html);
      const entryChunk = output.find((file) => `/app/${file.fileName}` === entry);
      expect(entryChunk).toMatchObject({ type: 'chunk', isEntry: true });
    });

    it('respects an existing user link for a remote entry URL', async () => {
      const output = await buildApp({
        files: {
          'index.html': PAGE.replace(
            '<head>',
            '<head><link rel="modulepreload" crossorigin href="http://localhost:5001/remote/remoteEntry.js">'
          ),
          'src/main.ts': `import 'remote/Route';`,
        },
        federation: { remotes: { remote: remote('remote') } },
      });

      const html = getHtml(output);
      expect(html.match(/http:\/\/localhost:5001\/remote\/remoteEntry\.js/g)).toHaveLength(1);
    });

    it('skips modulepreloads when disabled', async () => {
      const output = await buildApp({
        files: page,
        vite: { build: { modulePreload: false, manifest: true } },
      });

      expect(getHtml(output)).not.toContain('rel="modulepreload"');
      expect(output.some((file) => file.fileName === '.vite/mf-preload.json')).toBe(false);
    });

    it.each([false, true])('warms the entry bootstrap init path (html entry: %s)', async (html) => {
      // React Router-shaped client build: the framework renders the HTML.
      const output = await buildApp({
        files: {
          'index.html': PAGE,
          'src/main.ts': `console.log("app"); import('./route.ts');`,
          'src/route.ts': 'console.log("route");',
        },
        federation: { hostInitInjectLocation: 'entry' },
        vite: { build: { rollupOptions: { input: html ? 'index.html' : 'src/main.ts' } } },
      });

      const boot = output.find((file) => file.type === 'chunk' && file.isEntry);
      if (boot?.type !== 'chunk') throw new Error('The output has no entry chunk');
      const paths = /__mfWarmupPath of (\[[^\]]*\])/.exec(boot.code)?.[1];
      expect(output.some((file) => file.fileName.includes('pendingShares'))).toBe(false);
      expect(boot.code).not.toContain('preloadPendingShares');
      // With an HTML entry, injectHostInitPreloads already carries these hints.
      expect(!paths).toBe(html);
      if (html) return;

      const app = output.find(
        (file) => file.type === 'chunk' && file.facadeModuleId?.endsWith('?mf-entry-bootstrap')
      );
      const warmed = (JSON.parse(paths!) as string[]).map((file) =>
        path.posix.join(path.posix.dirname(boot.fileName), file)
      );
      expect(warmed).toEqual(
        expect.arrayContaining([
          app!.fileName,
          getChunk(output, 'hostInit').fileName,
          getChunk(output, 'remoteEntry').fileName,
        ])
      );
      expect(warmed).not.toContain(getChunk(output, 'route').fileName);
    });

    it('wraps SvelteKit static inline startup behind host init', async () => {
      const output = await buildApp({
        files: {
          'package.json': { dependencies: { '@sveltejs/kit': '2.0.0' } },
          'index.html': `<html><head></head><body><div><script>
{
  __sveltekit_test = { base: new URL(".", location).pathname.slice(0, -1) };
  const element = document.currentScript.parentElement;
  Promise.all([
    import("https://cdn.example.com/start.js"),
    import("https://cdn.example.com/app.js")
  ]).then(([kit, app]) => {
    kit.start(app, element);
  });
}
</script></div></body></html>`,
        },
      });

      const html = getHtml(output);
      const hostInit = getChunk(output, 'hostInit').fileName;
      expect(
        html.match(/await import\([^)]+\)\.then\(\(\{ initHost \}\) => initHost\(\)\)/g)
      ).toEqual([`await import("/${hostInit}").then(({ initHost }) => initHost())`]);
      expect(html).toContain('kit.start(app, element);');
      expect(html).not.toContain(`type="module" src="/${hostInit}"`);
    });

    it('leaves HTML assets that are not build entries untouched (#1609)', async () => {
      const dialog =
        '<html><head></head><body><script type="module" src="./dialog.js"></script></body></html>';
      const output = await buildApp({
        files: page,
        vite: {
          plugins: [
            {
              name: 'copy-editor',
              buildStart() {
                this.emitFile({ type: 'asset', fileName: 'vendor/dialog.html', source: dialog });
              },
            },
          ],
        },
      });

      expect(getHtml(output, 'vendor/dialog.html')).toBe(dialog);
      expect(getHtml(output)).toContain(getBootstrap(output).fileName);
    });

    it('keeps rewriting later HTML assets after a chunk whose file name ends in .html', async () => {
      const output = await buildApp({
        files: { ...page, 'src/main.ts': `import('./page.ts');`, 'src/page.ts': 'console.log(1);' },
        vite: {
          build: {
            rollupOptions: {
              output: {
                chunkFileNames: ({ name }) => (name === 'page' ? 'a.html' : 'assets/[name].js'),
              },
            },
          },
        },
      });

      expect(getChunk(output, 'page').fileName).toBe('a.html');
      expect(getHtml(output)).toContain(getBootstrap(output).fileName);
    });
  });

  describe('built remote entry', () => {
    const remoteFiles = {
      ...pkg('antd', { version: '5.0.0', main: 'index.js' }, { 'index.js': 'export const a = 1;' }),
      'index.html': PAGE,
      'src/main.ts': 'console.log("app");',
      'src/App.ts': `import { a } from 'antd'; import 'widget/App'; export default a;`,
    };

    async function buildRemoteEntry(build: UserConfig['build'] = {}, plugins: Plugin[] = []) {
      const output = await buildApp({
        files: remoteFiles,
        federation: {
          filename: 'mf/remoteEntry.js',
          exposes: { './App': './src/App.ts' },
          remotes: { widget: remote('widget') },
          shared: ['antd'],
        },
        vite: { build, plugins },
      });
      const remoteEntry = output.find((file) => file.fileName === 'mf/remoteEntry.js');
      if (remoteEntry?.type !== 'chunk') throw new Error('The output has no remote entry');
      return { output, remoteEntry };
    }

    it('appends init-critical chunk warmup to the remote entry chunk', async () => {
      const { output, remoteEntry } = await buildRemoteEntry({}, [
        // Chunks of another federation config in the same bundle are unreachable
        // from this entry and must not be warmed.
        ...(federation({
          name: 'other',
          filename: 'other/remoteEntry.js',
          exposes: { './App': './src/App.ts' },
          shared: ['antd'],
          dts: false,
        }) as Plugin[]),
      ]);

      // Consumers are cross-origin and cannot preload these hashed URLs; the
      // entry warms its own init/get chunks the moment it evaluates.
      expect(remoteEntry.code).toMatch(/rel = ['"]modulepreload['"]/);
      const paths = JSON.parse(/__mfWarmupPath of (\[[^\]]*\])/.exec(remoteEntry.code)![1]);
      const warmed = (paths as string[]).map((file) => path.posix.join('mf', file));
      expect(warmed.length).toBeGreaterThan(0);
      // Share wrappers (and their payload closure), prebuild fallbacks, the
      // standalone app entry, and the entry itself stay out of the warmup.
      expect(warmed.join()).not.toMatch(/__loadShare__|__prebuild__|__loadRemote__|other/);
      expect(warmed).not.toContain('mf/remoteEntry.js');
      // So do its static imports: WebKit would download them a second time.
      expect(remoteEntry.imports.length).toBeGreaterThan(0);
      expect(warmed.filter((file) => remoteEntry.imports.includes(file))).toEqual([]);
      const app = output.find((file) => file.type === 'chunk' && file.name === 'index');
      expect(warmed).not.toContain(app!.fileName);
    });

    // Direct calls, because Vite 8 has no `system` format and the chunk graph depends on the bundler.
    function generateRemoteEntry(bundle: object, format: string, build: UserConfig['build'] = {}) {
      const plugin = addEntry({
        entryName: 'remoteEntry',
        entryPath: '/virtual/remoteEntry.js',
        fileName: 'mf/remoteEntry.js',
        federationOptions: getDefaultMockOptions(),
      })[1];
      const context = {
        emitFile: () => 'ref',
        getFileName: () => 'mf/remoteEntry.js',
      } as unknown as Rollup.PluginContext;
      callHook(
        plugin.configResolved,
        {} as MinimalPluginContextWithoutEnvironment,
        {
          root: '/repo/remote',
          base: '/',
          command: 'build',
          build: { rollupOptions: {}, ...build },
        } as unknown as ResolvedConfig
      );
      callHook(plugin.buildStart, context, {} as Rollup.NormalizedInputOptions);
      callHook(
        plugin.generateBundle,
        context,
        { format } as Rollup.NormalizedOutputOptions,
        bundle as Rollup.OutputBundle,
        false
      );
    }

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

        generateRemoteEntry(bundle, format, build);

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

    it.each([
      ['es', true],
      ['system', false],
    ])('warms the remote entry only for esm output formats (%s)', (format, warms) => {
      const importMap = {
        type: 'chunk',
        name: '_virtual_mf-localSharedImportMap___app',
        fileName: 'mf/localSharedImportMap.js',
        imports: [],
        dynamicImports: [],
      };
      const remoteEntry = {
        type: 'chunk',
        name: 'remoteEntry',
        fileName: 'mf/remoteEntry.js',
        code: 'export { get, init };\n',
        imports: [],
        dynamicImports: [importMap.fileName],
      };

      generateRemoteEntry(
        { [remoteEntry.fileName]: remoteEntry, [importMap.fileName]: importMap },
        format
      );

      expect(remoteEntry.code.includes('modulepreload')).toBe(warms);
    });
  });

  describe('SvelteKit static HTML on disk', () => {
    function closeBundle(files: Record<string, string | object>) {
      const root = createTempProject(files);
      useProjectRoot(root);
      const plugin = addEntry({
        entryName: 'hostInit',
        entryPath: '/virtual/hostInit.js',
        inject: 'html',
        federationOptions: getDefaultMockOptions(),
      })[1];
      callHook(
        plugin.configResolved,
        {} as MinimalPluginContextWithoutEnvironment,
        {
          root,
          build: { rollupOptions: {} },
        } as unknown as ResolvedConfig
      );
      callHook(plugin.closeBundle, {} as Rollup.PluginContext);
      return root;
    }

    it('does not schedule a retry timer when @sveltejs/kit is absent', () => {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      closeBundle({ 'package.json': { dependencies: {} } });

      expect(setTimeoutSpy).not.toHaveBeenCalled();
    });

    it('is patched after the build', () => {
      vi.useFakeTimers();
      const root = closeBundle({
        'package.json': { dependencies: { '@sveltejs/kit': '2.0.0' } },
        'build/hostInit.js': 'hostInitPromise initHost',
        'build/200.html':
          '<html><body><script>{ Promise.all([ import("./start.js") ]).then(([kit, app]) => { kit.start(app, element); }); }</script></body></html>',
      });
      vi.runAllTimers();

      const patched = readFileSync(path.join(root, 'build/200.html'), 'utf-8');
      expect(patched).toContain('const __mfCurrentScript = document.currentScript;');
      expect(patched).toContain('.then(({ initHost }) => initHost());');
      expect(patched).toContain('kit.start(app, element);');
    });
  });
});
