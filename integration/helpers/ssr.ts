/**
 * Tests of apps that render on a server.
 *
 *     import { expect } from 'vitest';
 *     import { test } from '../helpers/ssr';
 *
 *     test('renders a remote', async ({ ssrApp }) => {
 *       const catalog = await ssrApp({
 *         files: { 'product.js': `export const product = 'Lamp';` },
 *         federation: { name: 'catalog', exposes: { './product': './product.js' } },
 *       });
 *       const shop = await ssrApp({
 *         files: {
 *           'entry-server.js': `
 *             import { product } from 'catalog/product';
 *             export const render = () => product;`,
 *         },
 *         federation: { name: 'shop' },
 *         remotes: { catalog },
 *       });
 *
 *       expect(await shop.render()).toBe('Lamp');
 *     });
 *
 * `ssrApp()` takes the options of `app()` (see federation.ts). `entry-server.js` is the entry of the
 * server and `main.js` the one of the browser. Both can be omitted.
 *
 * - `render()` calls the `render()` export of `entry-server.js`, and returns its result. Arguments
 *   and results must be serializable. `call()` does this for any other export.
 * - `origin` serves the app. Its page is index.html with the result of `render()` in `#app`, so that
 *   `open()` can test the hydration.
 * - `update()` changes files like a developer: it edits them in dev, and deploys a new build to the
 *   same origin otherwise.
 * - `restart()` and `stop()` are about the server of the app.
 * - `server` is the dev server of the app, in dev.
 * - `requests` are the paths that were requested from the app, and `logs` what its server logged as a
 *   warning or an error.
 *
 * vitest.config.ts runs the tests in integration/ssr in one project per `mode`:
 *
 * - `build` runs `vite build` and `vite build --ssr`, and the server in a new Node process.
 * - `app-build` does the same with `vite build --app`, and separate directories for both outputs.
 * - `dev` starts a dev server.
 * - `dev-bundled` starts one that bundles the client and the server.
 *
 * The `mode` option of an app overrides it, for example for a dev server that uses deployed remotes.
 * It can also be `dev-bundled-server`, which only bundles the server.
 * A `*.build.test.ts` or `*.dev.test.ts` file is for behavior that only exists there.
 *
 * The apps of `ssrApp()` stop when the test finishes. Tests can share the ones of `sharedSsrApp()`:
 *
 *     const it = test.extend('catalog', { scope: 'file' }, ({ sharedSsrApp }) => sharedSsrApp({ … }));
 *
 * `serveFiles()` serves files as they are, for a remote that Vite does not build.
 *
 * In dev, all servers run in the process of the test. Its federation runtime is reset after each
 * test, so only remotes can be shared there. The browser of `open()` is shared by all tests.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { RequestListener } from 'node:http';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import {
  build,
  createBuilder,
  mergeConfig,
  version,
  type Plugin,
  type RunnableDevEnvironment,
  type UserConfig,
  type ViteDevServer,
} from 'vite';
import { expect, inject, test as base, vi } from 'vitest';
import { getBundledDev } from '../../src/plugins/pluginBundledDev';
import { resolveImportPath } from '../../src/utils/packageUtils';
import { SSR_ENTRY_LOADER_SPECIFIER } from '../../src/utils/ssrCapabilities';
import { getFreePort, type StaticServer } from './browser';
import { addCoverage } from './coverage';
import { createFederationTest, createViteConfig, type AppOptions } from './federation';
import { writeFiles, type Files, type OnCleanup } from './workspace';

type SsrMode = 'build' | 'app-build' | 'dev' | 'dev-bundled' | 'dev-bundled-server';

declare module 'vitest' {
  interface ProvidedContext {
    ssrMode: SsrMode;
  }
}

export const ssrMode = inject('ssrMode');

export interface SsrAppOptions extends Omit<AppOptions, 'ssr' | 'remotes'> {
  mode?: SsrMode;
  /** The name of the project directory, for builds. */
  directory?: string;
  /** The output directory of the client, for builds. */
  outDir?: string;
  remotes?: Record<
    string,
    NonNullable<AppOptions['remotes']>[string] & Partial<Pick<SsrApp, 'server' | 'hasRemoteHmr'>>
  >;
}

export interface SsrApp {
  render: (...args: unknown[]) => Promise<any>;
  call: (name: string, ...args: unknown[]) => Promise<any>;
  origin: string;
  outDir: string;
  requests: string[];
  logs: string[];
  server?: ViteDevServer;
  hasRemoteHmr?: boolean;
  update: (files: Files) => Promise<void>;
  restart: () => Promise<void>;
  stop: () => Promise<void>;
}

const INDEX_HTML = `<!doctype html>
<div id="app"></div>
<script type="module" src="/main.js"></script>`;

const SERVER_ENTRY = 'entry-server.js';

const viteMajor = Number.parseInt(version);

// Vite 5-7 compatibility: esbuild compiles JSX to `React.createElement()` by default.
const jsx: UserConfig = viteMajor < 8 ? { esbuild: { jsx: 'automatic' } } : {};

const bundledServer: UserConfig = {
  environments: {
    ssr: { isBundled: true, build: { rollupOptions: { input: `/${SERVER_ENTRY}` } } },
  },
};

const bundledModes: Partial<Record<SsrMode, UserConfig>> = {
  'dev-bundled': { ...bundledServer, experimental: { bundledDev: true } },
  'dev-bundled-server': bundledServer,
};

// Runs the server of a built app in a new Node process, like `node dist/entry-server.js`.
const SERVER_PROCESS = `
  import { pathToFileURL } from 'node:url';

  for (const level of ['warn', 'error'])
    console[level] = (...args) => process.send({ log: args.map(String).join(' ') });

  const entry = import(pathToFileURL(process.argv[1]).href);
  entry.catch(() => {});

  process.on('message', async ({ id, name, args }) => {
    try {
      if (name === 'stop') {
        process.send({ id, result: globalThis.__VITEST_COVERAGE__ }, () => process.exit());
        return;
      }

      const exports = await entry;
      // The entry of a CommonJS build.
      const exported = exports[name] ?? exports.default?.[name];
      process.send({ id, result: await exported(...args) });
    } catch (error) {
      process.send({ id, error: error?.stack ?? String(error) });
    }
  });`;

interface ServerMessage {
  id: number;
  log?: string;
  result?: unknown;
  error?: string;
}

/**
 * `call()` calls an export of the entry. Arguments and results can be everything that the structured
 * clone algorithm supports. `logs` gets the warnings and errors that the server logs.
 */
export function startServer(entry: string, cwd: string, logs: string[] = []) {
  const nodeArgs = [...process.execArgv, '--input-type=module', '--eval', SERVER_PROCESS, entry];

  const server = spawn(process.execPath, nodeArgs, {
    cwd,
    // pnpm sets NODE_PATH to all packages of the repository.
    env: { ...process.env, NODE_ENV: 'production', NODE_PATH: '' },
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });

  const calls: { resolve: (result: unknown) => void; reject: (error: Error) => void }[] = [];
  let output = '';
  server.stderr!.on('data', (data) => (output += data));

  server.on('message', ({ id, log, result, error }: ServerMessage) => {
    if (log !== undefined) logs.push(log);
    else if (error === undefined) calls[id].resolve(result);
    else calls[id].reject(new Error([error, ...logs].join('\n')));
  });

  server.on('exit', (code) => {
    for (const { reject } of calls) reject(new Error(`The server exited with ${code}\n${output}`));
  });

  function call(name: string, ...args: unknown[]) {
    return new Promise<any>((resolve, reject) => {
      server.send({ id: calls.push({ resolve, reject }) - 1, name, args });
    });
  }

  return {
    call,
    async stop() {
      if (server.connected) addCoverage(await call('stop'));
    },
  };
}

/** Forgets the hosts and remotes of a test, which the next one can configure differently. */
function resetRuntime() {
  for (const key of Object.keys(globalThis))
    if (/^__mf_(?:init|module_cache)_/.test(key)) Reflect.deleteProperty(globalThis, key);

  const { __FEDERATION__: runtime, __GLOBAL_LOADING_REMOTE_ENTRY__: loading } = globalThis as any;
  for (const key of Object.keys(loading ?? {})) delete loading[key];
  if (!runtime) return;
  runtime.__INSTANCES__.length = 0;
  for (const key of ['moduleInfo', '__SHARE__', '__MANIFEST_LOADING__']) runtime[key] = {};
}

let currentTest = 0;
const devLogs: string[] = [];

async function createSsrTest(onCleanup: OnCleanup) {
  // The tests use the loader from src, but the plugin only adds it if this package is built.
  try {
    resolveImportPath(SSR_ENTRY_LOADER_SPECIFIER);
  } catch (cause) {
    throw new Error('Run `pnpm build` before the SSR tests', { cause });
  }

  const { createApp, devApp, open, serve, serveFiles, writeConfigFile } =
    await createFederationTest(onCleanup);

  const servePage =
    (app: SsrApp, getTemplate: () => Promise<string>, next?: () => void): RequestListener =>
    async (request, response) => {
      // Chrome asks for this on every navigation. A 404 would show up as a console error.
      if (request.url === '/favicon.ico') return void response.writeHead(204).end();
      app.requests.push(request.url!);
      if (request.url !== '/') return next?.();

      try {
        const template = await getTemplate();
        const html = await app.render({ url: request.url });
        response.setHeader('content-type', 'text/html');
        response.end(template.replace('<div id="app">', `$&${html}`));
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    };

  async function builtApp(
    { directory, outDir, ...options }: SsrAppOptions,
    mode: SsrMode
  ): Promise<SsrApp> {
    const { root, ...config } = await createApp(options, directory);
    const separate = mode === 'app-build';
    const clientDir = path.join(root, outDir ?? (separate ? 'dist/client' : 'dist'));
    const serverDir = path.join(root, separate ? 'dist/server' : 'dist');
    const logs: string[] = [];
    let server: ReturnType<typeof startServer> | undefined;

    async function buildApp() {
      // Dev servers have another value when they use a built remote.
      const { NODE_ENV } = process.env;
      process.env.NODE_ENV = 'production';
      await buildEnvironments().finally(() => (process.env.NODE_ENV = NODE_ENV));
    }

    async function buildEnvironments() {
      if (separate) {
        const environments: UserConfig['environments'] = {
          client: { build: { outDir: clientDir } },
          ssr: {
            build: { outDir: serverDir, rollupOptions: { input: path.join(root, SERVER_ENTRY) } },
          },
        };

        const viteConfig = mergeConfig({ builder: {}, environments }, config.viteConfig ?? {});
        await writeConfigFile({ root, ...config, viteConfig });
        const builder = await createBuilder({ root, logLevel: 'silent' });
        await builder.buildApp();
        return;
      }

      const client = createViteConfig({ root, ...config });

      const server = mergeConfig(createViteConfig({ root, ...config }), {
        build: { ssr: SERVER_ENTRY },
      });

      // Vite 5 compatibility: both builds write a `remoteEntry.js`, and the browser needs its own.
      const [first, second] = viteMajor === 5 ? [server, client] : [client, server];
      await build(first);
      await build(mergeConfig(second, { build: { emptyOutDir: false } }));
    }

    await buildApp();

    const port = await getFreePort();
    const { base = '/' } = config.viteConfig ?? {};

    const serveFiles = () =>
      serve(clientDir, {
        port,
        onRequest(request, response) {
          request.url = request.url!.replace(base, '/');
          return servePage(app, getTemplate)(request, response);
        },
      });

    const getTemplate = () => readFile(path.join(clientDir, 'index.html'), 'utf8');

    const stopServer = async () => {
      await server?.stop();
      server = undefined;
    };

    const app: SsrApp = {
      origin: `http://127.0.0.1:${port}`,
      outDir: clientDir,
      requests: [],
      logs,
      render: (...args) => app.call('render', ...args),
      call(name, ...args) {
        // Like a server that starts in the root of a monorepo.
        server ??= startServer(path.join(serverDir, SERVER_ENTRY), path.dirname(root), logs);
        return server.call(name, ...args);
      },
      async update(files) {
        await writeFiles(root, files);
        await buildApp();
        await app.restart();
      },
      async restart() {
        await stopServer();
        files ??= await serveFiles();
      },
      async stop() {
        await stopServer();
        await files?.close();
        files = undefined;
      },
    };

    let files: StaticServer | undefined = await serveFiles();
    onCleanup(stopServer);
    return app;
  }

  async function startedApp(options: SsrAppOptions, mode: SsrMode): Promise<SsrApp> {
    const page: Plugin = {
      name: 'page',
      enforce: 'pre',
      configureServer(server) {
        const getTemplate = async () => {
          if (server.environments.client.config.isBundled)
            return (await fetch(`${app.origin}/index.html`)).text();

          const html = await readFile(path.join(server.config.root, 'index.html'), 'utf8');
          return server.transformIndexHtml('/', html);
        };

        server.middlewares.use((request, response, next) =>
          servePage(app, getTemplate, next)(request, response)
        );
      },
    };

    const config = mergeConfig(
      {
        // Vite only serves the page of a bundled client itself.
        appType: mode === 'dev-bundled' ? 'spa' : 'custom',
        server: { port: await getFreePort(), strictPort: true },
        plugins: [page],
      },
      bundledModes[mode] ?? {}
    );

    const { dev: devOptions } = options.federation;
    const hasRemoteHmr = typeof devOptions === 'object' && Boolean(devOptions.remoteHmr);

    // The host connects in the background, and would miss an edit before that.
    const connections = Object.values(options.remotes ?? {})
      .filter((remote) => hasRemoteHmr && remote.hasRemoteHmr)
      .map(({ server }) => ({ server: server!, size: server!.ws.clients.size }));

    let dev = await devApp({
      ...options,
      viteConfig: mergeConfig(config, options.viteConfig ?? {}),
    });

    const { origin } = dev;
    let isRunning = true;
    let renderedIn: number | undefined;

    async function waitForBundle() {
      const { environments } = dev.server;

      for (const name of ['client', 'ssr'] as const)
        if (environments[name].config.isBundled)
          await getBundledDev(dev.server, name).waitForInitialBuildFinish();
    }

    const app: SsrApp = {
      origin,
      outDir: '',
      requests: [],
      logs: devLogs,
      get server() {
        return dev.server;
      },
      hasRemoteHmr,
      render: (...args) => app.call('render', ...args),
      async call(name, ...args) {
        renderedIn ??= currentTest;

        if (renderedIn !== currentTest)
          throw new Error('In dev, each test needs its own host: see helpers/ssr.ts');

        const { runner } = dev.server.environments.ssr as RunnableDevEnvironment;
        return (await runner.import(`/${SERVER_ENTRY}`))[name](...args);
      },
      async update(files) {
        // Vite ignores a second change of a file within 50 ms.
        await setTimeout(100);
        await dev.writeFiles(files);
      },
      async restart() {
        // The old socket can still be in use for a moment: see `getFreePort()`.
        if (isRunning)
          await dev.server.restart().catch(() => vi.waitFor(() => dev.server.listen()));
        else dev = await dev.restart();

        isRunning = true;
        await waitForBundle();
      },
      async stop() {
        isRunning = false;
        await dev.server.close();
      },
    };

    await waitForBundle();

    await vi.waitFor(() => {
      for (const { server, size } of connections)
        expect(server.ws.clients.size, devLogs.join('\n')).toBeGreaterThan(size);
    }, 5000);

    return app;
  }

  function ssrApp({ mode = ssrMode, ...options }: SsrAppOptions): Promise<SsrApp> {
    const app: SsrAppOptions = {
      ...options,
      viteConfig: mergeConfig(jsx, options.viteConfig ?? {}),
      files: { 'index.html': INDEX_HTML, 'main.js': '', [SERVER_ENTRY]: '', ...options.files },
    };

    return mode.startsWith('dev') ? startedApp(app, mode) : builtApp(app, mode);
  }

  return { ssrApp, serveFiles, open };
}

const createFixture = async (
  {}: object,
  { onCleanup }: { onCleanup: (cleanup: () => Promise<void>) => void }
) => {
  const cleanups: Parameters<OnCleanup>[0][] = [];

  onCleanup(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  return createSsrTest((cleanup) => void cleanups.push(cleanup));
};

export const test = base
  .extend('fileApps', { scope: 'file' }, createFixture)
  .extend('sharedSsrApp', { scope: 'file' }, ({ fileApps }) => fileApps.ssrApp)
  .extend('open', { scope: 'file' }, ({ fileApps }) => fileApps.open)
  .extend('runtime', { auto: true }, ({}, { onCleanup }) => {
    const { warn, error } = console;
    console.warn = console.error = (...args) => devLogs.push(args.map(String).join(' '));

    onCleanup(() => {
      Object.assign(console, { warn, error });
      devLogs.length = 0;
      currentTest++;
      resetRuntime();
    });
  })
  .extend('testApps', createFixture)
  .extend('ssrApp', ({ testApps }) => testApps.ssrApp)
  .extend('serveFiles', ({ testApps }) => testApps.serveFiles);
