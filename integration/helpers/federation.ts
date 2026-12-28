/**
 * Builds or serves federated apps and opens them in a browser.
 *
 * `createFederationTest()` returns functions that are bound to the current test:
 *
 * - `app()` creates a project (see workspace.ts), builds it with the plugin and serves the result.
 *   Pass a served app in `remotes` to make a host load it, by the name the host registers it under.
 *   It is loaded through `remoteEntry.js`, or the file given as its `entry`.
 * - `devApp()` takes the same options as `app()`, but starts a dev server. `writeFiles()` changes the
 *   running app, and `restart()` starts a new server that reuses the optimizer cache.
 * - `serveFiles()` serves files as they are, for hosts that are not built by Vite.
 * - `open()` opens an app in a new page and collects its errors. Its `prepare` callback runs before
 *   the page navigates, to register routes, listeners or init scripts. The returned `waitFor()`
 *   reports the collected errors and the HTML when its condition is never met.
 * - `openAndRecord()` opens an app like `open()`, and also returns its `requests` (see requests.ts).
 *   They are complete when `waitFor()` resolves.
 *
 * When the test finishes, the browser closes before the servers, because servers wait for open
 * connections.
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
  type Rollup,
  type UserConfig,
  type ViteDevServer,
} from 'vite';
import { onTestFinished } from 'vitest';
import { federation } from '../../src';
import { createBrowser, getOrigin, serveDirectory, type StaticServer } from './browser';
import { getBuildOutput, type FederationOptions } from './build';
import { recordRequests } from './requests';
import { createWorkspace, writeFiles, type Files, type ProjectOptions } from './workspace';

interface ViteConfigOptions {
  root: string;
  federation: FederationOptions;
  alias?: Record<string, string>;
  viteConfig?: UserConfig;
}

interface AppOptions extends ProjectOptions, Omit<ViteConfigOptions, 'root'> {
  remotes?: Record<string, Pick<StaticServer, 'origin'> & { entry?: string }>;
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
      server: { host: '127.0.0.1', port: 0, cors: true },
      plugins: [federation({ filename: 'remoteEntry.js', dts: false, ...options })],
    },
    viteConfig
  );
}

export async function createFederationTest() {
  const { createProject } = await createWorkspace();
  const browser = await createBrowser();
  const servers = new Set<Pick<StaticServer, 'close'>>();
  const appNames = new Map<string, string>();
  let projects = 0;

  onTestFinished(async () => {
    await browser.close();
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

  async function createApp({
    federation: options,
    remotes = {},
    alias,
    viteConfig,
    ...project
  }: AppOptions): Promise<ViteConfigOptions> {
    const servedRemotes = Object.entries(remotes).map(
      ([name, { origin, entry = 'remoteEntry.js' }]) => [
        name,
        { name, type: 'module', entry: `${origin}/${entry}` },
      ]
    );
    return {
      root: await createProject(`${++projects}-${options.name}`, project),
      federation: {
        ...options,
        remotes: { ...options.remotes, ...Object.fromEntries(servedRemotes) },
      },
      alias,
      viteConfig,
    };
  }

  async function app(options: AppOptions): Promise<App> {
    const config = await createApp(options);
    const { output } = getBuildOutput(await build(createViteConfig(config)));

    const outDir = path.join(config.root, 'dist');
    const server = await serve(outDir);
    appNames.set(server.origin, options.federation.name);
    return { ...server, outDir, output };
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

  async function open({ origin }: Pick<StaticServer, 'origin'>, prepare?: (page: Page) => unknown) {
    const page = await browser.newPage();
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

    await prepare?.(page);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });

    async function waitFor(condition: string | (() => unknown)) {
      try {
        await page.waitForFunction(condition, undefined, { timeout: 15_000 });
      } catch (cause) {
        const content = await page.content();
        const report = { pageErrors, consoleErrors, failedRequests, content };
        throw new Error(`${cause}\n${JSON.stringify(report, null, 2)}`, { cause });
      }
    }

    return { page, pageErrors, consoleErrors, waitFor };
  }

  async function openAndRecord(app: Pick<StaticServer, 'origin'>) {
    let recorder!: Awaited<ReturnType<typeof recordRequests>>;
    const { waitFor, ...opened } = await open(app, async (page) => {
      recorder = await recordRequests(page, (origin) => appNames.get(origin) ?? origin);
    });

    return {
      ...opened,
      requests: recorder.requests,
      async waitFor(condition: () => unknown) {
        await waitFor(condition);
        await recorder.settled();
      },
    };
  }

  return { app, devApp, open, openAndRecord, serveFiles };
}
