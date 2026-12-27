/**
 * Runs the plugin through Vite, so that tests use it like a user does.
 *
 * Vite decides which hooks run, in which order and with which context. That includes `apply`,
 * `enforce`, environments and hook filters, which are skipped when a test calls a hook itself.
 *
 * - `resolveViteConfig()` returns the config that Vite resolves with the plugin.
 * - `startDevServer()` returns a dev server that closes when the test ends. It doesn't listen on a
 *   port: request modules with `server.transformRequest()` and pages with
 *   `server.transformIndexHtml()`.
 * - `buildApp()` returns the output files of a build, without writing them.
 *
 * All of them create a temporary project (see tempProject.ts) from `files`, and pass `federation`
 * to the plugin. `vite` is merged into the Vite config. `root` is the directory of the app in the
 * project, for apps that are part of a workspace.
 *
 * The plugin looks up packages in the project of the last config, so this is reset after each test.
 *
 * Use `callHook()` (see viteHookHelpers.ts) for what Vite can't reproduce reliably, such as the
 * timing of hooks or a resolver that fails once.
 */
import path from 'node:path';
import type { RollupOutput } from 'rollup';
import {
  build,
  createServer,
  mergeConfig,
  resolveConfig,
  type InlineConfig,
  type UserConfig,
} from 'vite';
import { onTestFinished } from 'vitest';
import { federation } from '../../index';
import { setPackageDetectionCwd } from '../packageUtils';
import { createTempProject } from './tempProject';

interface ProjectOptions {
  files?: Parameters<typeof createTempProject>[0];
  root?: string;
  federation?: Partial<Parameters<typeof federation>[0]>;
  vite?: UserConfig;
}

function createConfig(
  { files, root = '', federation: options, vite = {} }: ProjectOptions,
  defaults: UserConfig = {}
): InlineConfig {
  onTestFinished(() => setPackageDetectionCwd(process.cwd()));
  const config: InlineConfig = {
    configFile: false,
    root: path.join(createTempProject(files), root),
    logLevel: 'silent',
    plugins: [federation({ name: 'app', dts: false, ...options })],
  };
  return mergeConfig(mergeConfig(config, defaults), vite);
}

export function resolveViteConfig(options: ProjectOptions, command: 'build' | 'serve') {
  return resolveConfig(createConfig(options), command);
}

export async function startDevServer(options: ProjectOptions) {
  const server = await createServer(
    createConfig(options, {
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    })
  );
  onTestFinished(() => server.close());
  return server;
}

export async function buildApp(options: ProjectOptions) {
  const { output } = (await build(
    createConfig(options, { build: { write: false, minify: false, target: 'esnext' } })
  )) as unknown as RollupOutput;
  return output;
}
