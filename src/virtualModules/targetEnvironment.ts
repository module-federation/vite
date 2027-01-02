/**
 * Describes the Vite environment that federation runs in: the values that generated modules depend
 * on, and the `apply` conditions of plugins that only run where Vite bundles, or where it doesn't.
 *
 * Federation runs the pipeline of a build wherever Vite bundles the client, so also in dev with
 * `experimental.bundledDev`. Vite can bundle a server in dev too. It runs the same code as an
 * unbundled server, because the server of a host loads remotes through their dev server either way.
 *
 * One `federation()` call can serve several environments, so these values can't be part of its
 * options. They are worked out here, once per hook, and the generators only read the result.
 */
import type { UserConfig } from 'vite';
import { getSharedExportConditions } from '../utils/sharedExportConditions';
import { isServerContext } from '../utils/remoteConsumerTarget';
import type { MfCommand } from '../utils/ssrCapabilities';
import type { HookContext, ViteConfig, VitePlugin } from '../utils/viteTypes';

export interface TargetEnvironment {
  isBundled: boolean;
  exportConditions?: string[];
  resolveExtensions?: string[];
  awaitsRemotes?: boolean;
}

type BundlingConfig = Pick<UserConfig, 'environments' | 'experimental'> | ViteConfig;

export function isClientBundled(config: BundlingConfig, command: MfCommand): boolean {
  return (
    config.environments?.client?.isBundled ??
    (command === 'build' || Boolean(config.experimental?.bundledDev))
  );
}

export function isGraphBundled(ctx: HookContext | null | undefined, command: MfCommand): boolean {
  const { consumer, isBundled = command === 'build' } = ctx?.environment?.config ?? {};
  return isBundled && (command === 'build' || consumer !== 'server');
}

export const bundledOnly = {
  apply: (config, { command }) => isClientBundled(config, command),
  applyToEnvironment: (environment) => isGraphBundled({ environment }, environment.config.command),
} satisfies Pick<VitePlugin, 'apply' | 'applyToEnvironment'>;

export const unbundledDevOnly = {
  apply: (config, { command }) => !isClientBundled(config, command),
} satisfies Pick<VitePlugin, 'apply'>;

export const bundledDevOnly = {
  apply: (config, { command }) => command === 'serve' && isClientBundled(config, command),
  applyToEnvironment: ({ name }) => name === 'client',
} satisfies Pick<VitePlugin, 'apply' | 'applyToEnvironment'>;

/** For hooks that run before Vite has created its environments. */
export function getClientEnvironment(
  config: BundlingConfig,
  command: MfCommand
): TargetEnvironment {
  return { isBundled: isClientBundled(config, command) };
}

export function isSsrBuild(config: ViteConfig): boolean {
  return config.command === 'build' && Boolean(config.build?.ssr);
}

export function getTargetEnvironment(
  config: ViteConfig,
  context: HookContext,
  { ssr = false }: { ssr?: boolean } = {}
) {
  const environmentConfig = context.environment?.config;
  return {
    isBundled: isGraphBundled(context, config.command),
    exportConditions: getSharedExportConditions({
      environmentConditions: environmentConfig?.resolve?.conditions,
      isProduction: environmentConfig?.isProduction ?? config.isProduction,
      isSsr: isServerContext(context, ssr || isSsrBuild(config)),
      rootConditions: config.resolve?.conditions,
      ssrConditions: config.ssr?.resolve?.conditions,
      ssrTarget: config.ssr?.target,
    }),
    resolveExtensions: environmentConfig?.resolve?.extensions,
    awaitsRemotes: canAwaitRemotes(config, context, ssr),
  } satisfies TargetEnvironment;
}

// Vite 5-7 compatibility: esbuild fails on top-level await when a target lacks it.
const TOP_LEVEL_AWAIT_TARGET_RE =
  /^(?:esnext|es20(?:2[2-9]|[3-9]\d)|(?:chrome|edge|firefox)(?:89|9\d|\d{3})|(?:ios|node|safari)(?:1[5-9]|[2-9]\d))/i;

// Nitro 2 transpiles the finished server build to ES2019, where top-level await fails the build. It
// keeps that target to itself, so recognize the frameworks that use it by their plugins.
const NITRO_2_PLUGIN_RE = /^(?:nuxt|vinxi):/;

function canAwaitRemotes(config: ViteConfig, context: HookContext, ssr: boolean): boolean {
  const { target, rollupOptions } = context.environment?.config?.build ?? config.build ?? {};
  return (
    isGraphBundled(context, config.command) &&
    isServerContext(context, ssr || isSsrBuild(config)) &&
    [target || []].flat().every((name) => TOP_LEVEL_AWAIT_TARGET_RE.test(name)) &&
    [rollupOptions?.output]
      .flat()
      .every((output) => /^(?:es|esm|module)$/.test(output?.format ?? 'es')) &&
    !config.plugins?.some(({ name }) => NITRO_2_PLUGIN_RE.test(name))
  );
}
