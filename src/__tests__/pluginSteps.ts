import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { federation } from '../index';
import { callHook } from '../utils/__tests__/viteHookHelpers';

const HOOKS = [
  'config',
  'configEnvironment',
  'configResolved',
  'configureServer',
  'buildApp',
  'buildStart',
  'load',
  'buildEnd',
  'renderStart',
  'generateBundle',
] as const;

/** Plugins that prepare one step together. A step has the name of its main plugin. */
const STEPS: Record<string, string[]> = {
  'vite:module-federation-virtual-modules': [
    'vite:module-federation-virtual-modules',
    'module-federation-recover-optimized-shares',
  ],
  'vite:module-federation-early-init': [
    'module-federation-ignore-generated-files',
    'vite:module-federation-early-init',
    'module-federation-configured-remotes',
    'module-federation-entry-scan',
    'module-federation-optimize-shared',
    'module-federation-configured-shares',
    'module-federation-ssr-entry-loader',
  ],
  'module-federation-esm-shims': [
    'module-federation-module-preload',
    'module-federation-chunks',
    'module-federation-esm-shims',
    'module-federation-untangle-share-chunks',
  ],
  'module-federation-vite': [
    'module-federation-vite',
    'module-federation-bundled-dev',
    'module-federation-runtime-defines',
    'module-federation-nitro',
  ],
};

/** Runs the hooks of several plugins one after the other, like Vite does. */
function combinePlugins(main: Plugin, plugins: Plugin[]): Plugin {
  const combined: Record<string, unknown> = { ...main };
  for (const name of HOOKS) {
    const users = plugins.filter((plugin) => plugin[name]);
    if (!users.length) continue;
    combined[name] = function (this: unknown, ...args: unknown[]) {
      const active = users.filter(({ apply }) => {
        if (name !== 'config' || !apply) return true;
        const [config, env] = args as [UserConfig, ConfigEnv];
        return typeof apply === 'function' ? apply(config, env) : apply === env.command;
      });
      const results = active.map((plugin) => callHook(plugin[name] as any, this, ...args));
      return results.some((result) => result instanceof Promise)
        ? Promise.all(results).then((values) => values.find((value) => value !== undefined))
        : results.find((result) => result !== undefined);
    };
  }
  return combined as unknown as Plugin;
}

/** Like `federation()`, but a plugin that belongs to a step runs the whole step. */
export function federationSteps(...args: Parameters<typeof federation>): any[] {
  const plugins: Plugin[] = federation(...args);
  return plugins.map((plugin) => {
    const step = STEPS[plugin?.name];
    return step
      ? combinePlugins(
          plugin,
          plugins.filter(({ name }) => step.includes(name))
        )
      : plugin;
  });
}
