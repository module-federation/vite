/**
 * Builds, serves and opens federated apps in a browser.
 *
 * `createFederationTest()` returns functions that are bound to the current test:
 *
 * - `app()` creates a project (see workspace.ts), builds it with the plugin and serves the result.
 *   Pass a served app in `remotes` to make a host load it, by the name the host registers it under.
 * - `serveFiles()` serves files as they are, for hosts that are not built by Vite.
 * - `open()` opens an app in a new page and collects its errors. Its `prepare` callback runs before
 *   the page navigates, to register routes, listeners or init scripts. The returned `waitFor()`
 *   reports the collected errors and the HTML when its condition is never met.
 *
 * When the test finishes, the browser closes before the servers, because servers wait for open
 * connections.
 *
 * `createViteConfig()` is the config that `app()` builds with, for tests that call Vite themselves.
 * Paths in `alias` are relative to `root`.
 */
import type { Page } from '@playwright/test';
import path from 'node:path';
import type { RollupOutput } from 'rollup';
import { build, mergeConfig, type InlineConfig, type UserConfig } from 'vite';
import { onTestFinished } from 'vitest';
import { federation } from '../../src';
import { createBrowser, serveDirectory, type StaticServer } from './browser';
import { createWorkspace, type ProjectOptions } from './workspace';

type FederationOptions = Parameters<typeof federation>[0];

interface ViteConfigOptions {
  root: string;
  federation: FederationOptions;
  alias?: Record<string, string>;
  viteConfig?: UserConfig;
}

interface AppOptions extends ProjectOptions, Omit<ViteConfigOptions, 'root'> {
  remotes?: Record<string, App>;
}

interface App extends StaticServer {
  outDir: string;
  output: RollupOutput['output'];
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
      logLevel: 'silent',
      resolve: {
        alias: Object.fromEntries(
          Object.entries(alias).map(([name, file]) => [name, path.resolve(root, file)])
        ),
      },
      build: { target: 'chrome91' },
      plugins: [federation({ filename: 'remoteEntry.js', dts: false, ...options })],
    },
    viteConfig
  );
}

export async function createFederationTest() {
  const { createProject } = await createWorkspace();
  const browser = await createBrowser();
  const servers: StaticServer[] = [];

  onTestFinished(async () => {
    await browser.close();
    await Promise.all(servers.map((server) => server.close()));
  }, 60_000);

  async function serve(directory: string) {
    const server = await serveDirectory(directory);
    servers.push(server);
    return server;
  }

  async function serveFiles(files: ProjectOptions['files']) {
    return serve(await createProject('static', { files }));
  }

  async function app({
    federation: options,
    remotes = {},
    alias,
    viteConfig,
    ...project
  }: AppOptions): Promise<App> {
    const root = await createProject(options.name, project);
    const servedRemotes = Object.entries(remotes).map(([name, { origin }]) => [
      name,
      { name, type: 'module', entry: `${origin}/remoteEntry.js` },
    ]);

    const { output } = (await build(
      createViteConfig({
        root,
        federation: {
          ...options,
          remotes: { ...options.remotes, ...Object.fromEntries(servedRemotes) },
        },
        alias,
        viteConfig,
      })
    )) as unknown as RollupOutput;

    const outDir = path.join(root, 'dist');
    return { ...(await serve(outDir)), outDir, output };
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
      if (!response.ok()) failedRequests.push(`${response.status()} ${response.url()}`);
    });

    await prepare?.(page);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });

    async function waitFor(condition: () => unknown) {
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

  return { app, open, serveFiles };
}
