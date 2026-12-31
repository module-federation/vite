import { AsyncLocalStorage } from 'node:async_hooks';

/** Settings that a container's `config` hooks store for helpers that get no federation options. */
export interface ContainerScope {
  packageDetectionCwd?: string;
  workspaceEntryConditions?: string[];
}

// On `globalThis` because a local remote can resolve another installed copy of this plugin.
const STORAGE_KEY = Symbol.for('@module-federation/vite/containerScope');
const registry = globalThis as { [STORAGE_KEY]?: AsyncLocalStorage<ContainerScope | undefined> };
const storage = (registry[STORAGE_KEY] ??= new AsyncLocalStorage());

const processScope: ContainerScope = {};

export function getContainerScope(): ContainerScope {
  return storage.getStore() ?? processScope;
}

/** Runs `callback` with its own settings, so that local remotes keep those of the host intact. */
export function runInContainerScope<T>(scope: ContainerScope, callback: () => T): T {
  return storage.run(scope, callback);
}

/**
 * Keeps the current scope for a callback that a native bundler or the dev server calls outside of the
 * async context it was registered in.
 */
export function bindContainerScope<This, Args extends unknown[], Result>(
  callback: (this: This, ...args: Args) => Result
): (this: This, ...args: Args) => Result {
  const scope = storage.getStore();
  return function (...args) {
    return storage.run(scope, () => callback.apply(this, args));
  };
}

/** Keeps the current scope for a hook, which is a function or an object with a `handler`. */
export function bindHook<Hook>(hook: Hook): Hook;
export function bindHook(hook: any) {
  if (typeof hook === 'function') return bindContainerScope(hook);
  if (typeof hook?.handler !== 'function') return hook;
  return { ...hook, handler: bindContainerScope(hook.handler) };
}

/**
 * Gives the hooks of a `federation()` call a scope of their own, which starts with the current
 * settings. Copies the plugins, because several calls can share one.
 */
export function bindPluginsToScope<T extends object>(plugins: (T | Promise<T[]>)[]) {
  const bindPlugin = (plugin: T) =>
    Object.fromEntries(Object.entries(plugin).map(([name, hook]) => [name, bindHook(hook)])) as T;
  return runInContainerScope({ ...getContainerScope() }, () =>
    plugins.map((plugin) =>
      plugin instanceof Promise
        ? plugin.then((loaded) => loaded.map(bindPlugin))
        : bindPlugin(plugin)
    )
  );
}
