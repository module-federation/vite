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
  /** Aliases to files, relative to `root`. */
  alias?: Record<string, string>;
  viteConfig?: UserConfig;
}

interface AppOptions extends ProjectOptions, Omit<ViteConfigOptions, 'root'> {
  /** Apps to load as remotes, by the name the host registers them under. */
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

/** Builds, serves and opens federated apps. Everything is cleaned up when the test finishes. */
export async function createFederationTest() {
  const { createProject } = await createWorkspace();
  const browser = await createBrowser();
  const servers: StaticServer[] = [];

  onTestFinished(async () => {
    // Servers wait for open connections, so the browser has to close first.
    await browser.close();
    await Promise.all(servers.map((server) => server.close()));
  }, 60_000);

  async function serve(directory: string) {
    const server = await serveDirectory(directory);
    servers.push(server);
    return server;
  }

  /** Serves files as they are, for hosts that are not built by Vite. */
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

  /** `prepare` runs before the page navigates, to register routes, listeners or init scripts. */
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

    /** Waits until `condition` is truthy in the page, and reports what went wrong if it never is. */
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
