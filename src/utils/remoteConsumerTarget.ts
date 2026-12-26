import type { NormalizedModuleFederationOptions } from './normalizeModuleFederationOptions';
import type { SsrEnvironmentConfig } from './ssrCapabilities';
import type { HookContext } from './viteTypes';

/** Where a remote virtual wrapper is consumed (Vite environment or legacy unified). */
type RemoteConsumerTarget = 'client' | 'server';

/**
 * `unified` keeps a single wrapper with runtime `typeof window` checks (Vite 5,
 * and Vite 6+ builds without an SSR environment). Split `client` / `server` when
 * an SSR environment exists.
 */
export type RemoteConsumer = RemoteConsumerTarget | 'unified';

export function getPluginEnvironmentName(ctx: HookContext | null | undefined): string | undefined {
  if (ctx == null || typeof ctx !== 'object') return undefined;
  const environment = ctx['environment'];
  if (environment == null || typeof environment !== 'object') return undefined;
  const name = environment['name'];
  return typeof name === 'string' ? name : undefined;
}

/**
 * Classify a plugin hook context's Vite environment. Environment names are
 * user-defined, so Vite's `config.consumer` is the semantic role; fall back to
 * the name only when it is missing. Returns `undefined` when the hook has no
 * environment context at all (Vite 5).
 */
export function resolveEnvironmentConsumerTarget(
  ctx: HookContext | null | undefined
): RemoteConsumerTarget | undefined {
  if (ctx == null || typeof ctx !== 'object') return undefined;
  const environment = ctx['environment'];
  if (environment == null || typeof environment !== 'object') return undefined;
  const consumer = environment.config?.consumer;
  if (consumer === 'client' || consumer === 'server') return consumer;
  const envName = getPluginEnvironmentName(ctx);
  return !envName || envName === 'client' ? 'client' : 'server';
}

/** Hooks without an environment context (Vite 5) keep their client build behavior. */
export function isClientEnvironment(ctx: HookContext | null | undefined): boolean {
  return resolveEnvironmentConsumerTarget(ctx) !== 'server';
}

/**
 * Whether a build hook runs for a server graph. Vite 6+ hooks carry an
 * environment; Vite 5 (and hooks invoked before `configResolved`) fall back to
 * the legacy root `build.ssr` flag.
 */
export function isServerBuildContext(
  ctx: HookContext | null | undefined,
  config: SsrEnvironmentConfig | undefined
): boolean {
  return isServerContext(ctx, Boolean(config?.build?.ssr));
}

/**
 * Whether a hook runs for a server graph. Hooks without an environment context
 * (Vite 5) use `legacySsr`, such as the root `build.ssr` flag or the load
 * hook's `ssr` option.
 */
export function isServerContext(ctx: HookContext | null | undefined, legacySsr: boolean): boolean {
  const target = resolveEnvironmentConsumerTarget(ctx);
  if (target) return target === 'server';
  return legacySsr;
}

export function resolveRemoteConsumer(
  ctx: HookContext | null | undefined,
  hasMultiEnvironment: boolean
): RemoteConsumer {
  if (!hasMultiEnvironment) return 'unified';
  return resolveEnvironmentConsumerTarget(ctx) ?? 'client';
}

/**
 * Whether a hook builds the dedicated `ssrEnvironment`. That build contains only
 * the SSR remote entry graph, so the browser remote entry, host bootstrap and
 * manifest are not emitted there.
 */
export function isDedicatedSsrEnvironment(
  ctx: HookContext | null | undefined,
  options: Pick<NormalizedModuleFederationOptions, 'ssrEnvironment'>
): boolean {
  return !!options.ssrEnvironment && getPluginEnvironmentName(ctx) === options.ssrEnvironment;
}
