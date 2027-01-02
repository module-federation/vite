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
  runsBeforeInit?: boolean;
  exportConditions?: string[];
  resolveExtensions?: string[];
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

export function keepsEntryExports(config: ViteConfig, context?: HookContext): boolean {
  const { build } = context?.environment?.config ?? config.environments?.client ?? config;
  return Boolean((build ?? config.build)?.rollupOptions?.preserveEntrySignatures);
}

export function getTargetEnvironment(
  config: ViteConfig,
  context: HookContext,
  { ssr = false }: { ssr?: boolean } = {}
) {
  const environmentConfig = context.environment?.config;
  const isBundled = isGraphBundled(context, config.command);
  const isServer = isServerContext(context, ssr || isSsrBuild(config));
  return {
    isBundled,
    runsBeforeInit:
      !isServer && (isBundled ? keepsEntryExports(config, context) : config.appType === 'custom'),
    exportConditions: getSharedExportConditions({
      environmentConditions: environmentConfig?.resolve?.conditions,
      isProduction: environmentConfig?.isProduction ?? config.isProduction,
      isSsr: isServer,
      rootConditions: config.resolve?.conditions,
      ssrConditions: config.ssr?.resolve?.conditions,
      ssrTarget: config.ssr?.target,
    }),
    resolveExtensions: environmentConfig?.resolve?.extensions,
  } satisfies TargetEnvironment;
}
