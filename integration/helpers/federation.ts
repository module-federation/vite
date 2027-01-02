/**
 * Builds or serves federated apps and opens them in a browser.
 *
 * `createFederationTest()` returns functions that are bound to the current test:
 *
 * - `app()` creates a project (see workspace.ts), builds it with the plugin and serves the result.
 *   Pass a served app in `remotes` to make a host load it, by the name the host registers it under.
 *   It is loaded through `remoteEntry.js`, or the file given as its `entry`, and as a script if its
 *   `type` is `var`.
 *   `ssr` is the entry of an additional SSR build into the same directory.
 * - `builtApp()` is `app()` for an app that is built in every project.
 * - `devApp()` takes the same options as `app()`, but starts a dev server. `writeFiles()` changes the
 *   running app, and `restart()` starts a new server that reuses the optimizer cache.
 * - `localRemote()` takes the same options as `app()` and creates a project with a `vite.config.js`,
 *   for the `experiments.localRemotes` of a host, which finds it at `../<federation name>`. The
 *   config uses the plugin instance of the test, as in a monorepo where the host and its remotes
 *   share one installation.
 * - `serveFiles()` serves files as they are, for hosts that are not built by Vite.
 * - `open()` opens an app in a new page and collects its errors. Its `prepare` callback runs before
 *   the page navigates, to register routes, listeners or init scripts. The returned `waitFor()`
 *   reports the collected errors and the HTML when its condition is never met. It also waits until
 *   the HMR clients of the page are connected, because Vite sends an update only to those.
 *   It skips the page that Vite's bundled dev shows until the first bundle is ready.
 *
 * In the `bundled-dev` project of vitest.config.ts, `app()` and `devApp()` start a bundled dev server.
 *
 * The browser starts when a test file opens its first app, and the tests of the file share it. Each page
 * has its own context. When a test finishes, its pages close before the servers, because servers wait
 * for open connections.
 *
 * `createViteConfig()` is the config that `app()` and `devApp()` use, for tests that call Vite
 * themselves. Paths in `alias` are relative to `root`.
 */
import type { Page } from '@playwright/test';
import path from 'node:path';
import {
  build,
  createServer,
  mergeConfig,
  type InlineConfig,
  type Plugin,
  type Rollup,
  type UserConfig,
  type ViteDevServer,
} from 'vite';
import { afterAll, inject, onTestFinished } from 'vitest';
import { federation } from '../../src';
import { getBundledDev } from '../../src/plugins/pluginBundledDev';
import { createBrowser, getOrigin, serveDirectory, type StaticServer } from './browser';
import { getBuildOutput, type FederationOptions } from './build';
import { createWorkspace, writeFiles, type Files, type ProjectOptions } from './workspace';

declare global {
  interface Window {
    hmrSockets: WebSocket[];
  }
}

declare module 'vitest' {
  interface ProvidedContext {
    bundledDev: boolean;
  }
}

export const bundledDev = inject('bundledDev');

let browser: ReturnType<typeof createBrowser> | undefined;

afterAll(async () => {
  await (await browser)?.close();
}, 60_000);

interface ViteConfigOptions {
  root: string;
  federation: FederationOptions;
  alias?: Record<string, string>;
  viteConfig?: UserConfig;
}

export interface AppOptions extends ProjectOptions, Omit<ViteConfigOptions, 'root'> {
  remotes?: Record<
    string,
    Pick<StaticServer, 'origin'> & { entry?: string; type?: 'module' | 'var' }
  >;
  ssr?: string;
}

interface App extends StaticServer {
  outDir: string;
  output: Rollup.RollupOutput['output'];
}

interface DevApp extends Pick<StaticServer, 'origin'> {
  server: ViteDevServer;
  writeFiles: (files: Files) => Promise<void>;
  restart: () => Promise<DevApp>;
}

interface LocalRemote {
  root: string;
  writeFiles: (files: Files) => Promise<void>;
}

// Read by the generated `vite.config.js` files, by project root.
const localRemoteConfigs = new Map<string, () => InlineConfig>();
Reflect.set(globalThis, '__MF_TEST_LOCAL_REMOTE_CONFIGS__', localRemoteConfigs);

export function createViteConfig({
  root,
  federation: options,
  alias = {},
  viteConfig = {},
}: ViteConfigOptions): InlineConfig {
  return mergeConfig<InlineConfig, UserConfig>(
    {
      root,
      cacheDir: path.join(root, 'node_modules/.vite'),
      logLevel: 'silent',
      resolve: {
        alias: Object.fromEntries(
          Object.entries(alias).map(([name, file]) => [name, path.resolve(root, file)])
        ),
      },
      build: { target: 'chrome91' },
      optimizeDeps: { include: [], exclude: [] },
      ...(bundledDev ? { experimental: { bundledDev } } : {}),
      server: { host: '127.0.0.1', port: 0, cors: true },
      plugins: [federation({ filename: 'remoteEntry.js', dts: false, ...options })],
    },
    viteConfig
  );
}

export async function createFederationTest() {
  const { createProject } = await createWorkspace();
  const pages = new Set<Page>();
  const servers = new Set<Pick<StaticServer, 'close'>>();
  let projects = 0;

  onTestFinished(async () => {
    await Promise.all([...pages].map((page) => page.close()));
    await Promise.all([...servers].map((server) => server.close()));
  }, 60_000);

  async function serve(directory: string) {
    const server = await serveDirectory(directory);
    servers.add(server);
    return server;
  }

  async function serveFiles(files: ProjectOptions['files']) {
    return serve(await createProject('static', { files }));
  }

  async function createApp(
    { federation: options, remotes = {}, alias, viteConfig, ...project }: AppOptions,
    directory = `${++projects}-${options.name}`
  ): Promise<ViteConfigOptions> {
    const servedRemotes = Object.entries(remotes).map(
      ([name, { origin, entry = 'remoteEntry.js', type = 'module' }]) => [
        name,
        { name, type, entry: `${origin}/${entry}` },
      ]
    );
    return {
      root: await createProject(directory, project),
      federation: {
        ...options,
        remotes: { ...options.remotes, ...Object.fromEntries(servedRemotes) },
      },
      alias,
      viteConfig,
    };
  }

  async function bundledDevApp(options: AppOptions): Promise<App> {
    const config = await createApp(options);
    const output: App['output'][number][] = [];
    // Like the server of a built app: without an error for a missing icon.
    const buildServer: Plugin = {
      name: 'build-server',
      configureServer(server) {
        server.middlewares.use('/favicon.ico', (_, response) => response.writeHead(204).end());
      },
      generateBundle(_, bundle) {
        const files = Object.values(bundle).filter(({ fileName }) => !fileName.endsWith('.map'));
        output.splice(0, output.length, ...files);
      },
    };
    const { origin, server } = await startDevServer({
      ...config,
      viteConfig: mergeConfig({ plugins: [buildServer] }, config.viteConfig ?? {}),
    });
    await getBundledDev(server).waitForInitialBuildFinish();
    return {
      origin,
      close: () => server.close(),
      outDir: path.join(config.root, 'dist'),
      output: output as App['output'],
    };
  }

  async function builtApp({ ssr, ...options }: AppOptions): Promise<App> {
    const config = await createApp(options);
    const { output } = getBuildOutput(await build(createViteConfig(config)));

    if (ssr) {
      const ssrConfig = { build: { ssr, emptyOutDir: false } };
      await build(mergeConfig(createViteConfig(config), ssrConfig));
    }

    const outDir = path.join(config.root, 'dist');
    return { ...(await serve(outDir)), outDir, output };
  }

  async function startDevServer(config: ViteConfigOptions): Promise<DevApp> {
    const server = await createServer(createViteConfig(config));
    servers.add(server);
    await server.listen();

    return {
      origin: getOrigin(server.httpServer),
      server,
      writeFiles: (files) => writeFiles(config.root, files),
      async restart() {
        servers.delete(server);
        await server.close();
        return startDevServer(config);
      },
    };
  }

  async function devApp(options: AppOptions): Promise<DevApp> {
    return startDevServer(await createApp(options));
  }

  async function localRemote(options: AppOptions): Promise<LocalRemote> {
    const config = await createApp(options, options.federation.name);
    const { root } = config;
    localRemoteConfigs.set(root, () => {
      const { root: _root, ...viteConfig } = createViteConfig(config);
      return viteConfig;
    });
    onTestFinished(() => void localRemoteConfigs.delete(root));
    await writeFiles(root, {
      'vite.config.js': `export default () => globalThis.__MF_TEST_LOCAL_REMOTE_CONFIGS__.get(${JSON.stringify(root)})();\n`,
    });
    return { root, writeFiles: (files) => writeFiles(root, files) };
  }

  async function open({ origin }: Pick<StaticServer, 'origin'>, prepare?: (page: Page) => unknown) {
    browser ??= createBrowser();
    const page = await (await browser).newPage();
    pages.add(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const failedRequests: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.stack || error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('requestfailed', (request) => failedRequests.push(request.url()));
    page.on('response', (response) => {
      if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
    });

    await page.addInitScript(() => {
      window.hmrSockets = [];
      window.WebSocket = new Proxy(WebSocket, {
        construct(target, args: ConstructorParameters<typeof WebSocket>) {
          const socket = new target(...args);
          window.hmrSockets.push(socket);
          return socket;
        },
      });
    });
    await prepare?.(page);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });

    async function waitFor(condition: string | (() => unknown)) {
      try {
        await page.waitForFunction('!globalThis.__vite_is_fallback_page__');
        await page.waitForFunction(condition, undefined, { timeout: 15_000 });
        await page.waitForFunction(() =>
          window.hmrSockets.every(({ readyState }) => readyState !== WebSocket.CONNECTING)
        );
      } catch (cause) {
        const content = await page.content();
        const report = { pageErrors, consoleErrors, failedRequests, content };
        throw new Error(`${cause}\n${JSON.stringify(report, null, 2)}`, { cause });
      }
    }

    return { page, pageErrors, consoleErrors, waitFor };
  }

  return {
    app: bundledDev ? bundledDevApp : builtApp,
    builtApp,
    devApp,
    localRemote,
    open,
    serveFiles,
  };
}
