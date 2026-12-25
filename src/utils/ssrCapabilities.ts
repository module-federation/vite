import type { BuildOptions, ConfigEnv, ResolvedConfig } from 'vite';

export type MfCommand = ConfigEnv['command'];

/** A browser-safe generated expression that is true only in Node.js. */
// Use Vite's environment flag rather than process.versions.node. Frameworks
// such as Nuxt can expose a browser process shim containing versions.node,
// which made client remote wrappers enter the SSR bootstrap and silently
// resolve through its fallback instead of fetching the browser remote entry.
export const SERVER_ENV_GUARD = 'import.meta.env.SSR';

export const SSR_ENTRY_LOADER_SPECIFIER = '@module-federation/vite/ssrEntryLoader' as const;
export const SSR_ONLY_RUNTIME_PLUGINS = new Set<string>([SSR_ENTRY_LOADER_SPECIFIER]);

/** The environment fields that mark a server graph, on Vite 5–8 shapes. */
export type SsrEnvironmentConfig = {
  consumer?: ResolvedConfig['environments'][string]['consumer'];
  build?: Pick<BuildOptions, 'ssr'>;
};

type SsrConfig = SsrEnvironmentConfig & {
  environments?: Record<string, SsrEnvironmentConfig>;
};

/**
 * Whether a Vite environment builds a server graph.
 *
 * Vite 6+ sets `consumer` on the environment config; `build.ssr` covers the
 * legacy `vite build --ssr` flag. Environment names are user-defined, so `ssr`
 * and `server` are only a fallback for configs that carry neither field.
 */
export function isServerEnvironment(
  name: string | undefined,
  config: SsrEnvironmentConfig | undefined
): boolean {
  return (
    config?.consumer === 'server' ||
    Boolean(config?.build?.ssr) ||
    name === 'ssr' ||
    name === 'server'
  );
}

/**
 * Whether a resolved Vite config includes a server graph: the legacy
 * `build.ssr` flag, or any server environment. Vite always registers an `ssr`
 * environment for `serve`, so this only gates builds.
 */
export function isSsrConfig(config: SsrConfig): boolean {
  if (Boolean(config.build?.ssr)) return true;
  return Object.entries(config.environments ?? {}).some(([name, environment]) =>
    isServerEnvironment(name, environment)
  );
}

/**
 * Whether the server-side runtime is available: `ssrEntryLoader` is injected and
 * dev remote wrappers import the runtime bootstrap.
 *
 * - Vite 8+ server environments: ModuleRunner + FetchableDevEnvironment for
 *   `/__mf_ssr__/` entries.
 * - SSR builds on any Vite major: HTTP fetch + temp-file import via
 *   ssrEntryLoader.
 */
export function supportsSsrRuntime(
  viteMajor: number,
  command: MfCommand,
  hasRemotes: boolean,
  isSsr: boolean
): boolean {
  return hasRemotes && isSsr && (command === 'build' || viteMajor >= 8);
}
