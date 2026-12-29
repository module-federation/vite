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

/** Runs `callback` with its own settings, so that `dev.localRemotes` servers keep the host's intact. */
export function runInContainerScope<T>(scope: ContainerScope, callback: () => T): T {
  return storage.run(scope, callback);
}

/**
 * Keeps the current scope for a callback of a native bundler, which calls it outside of the async
 * context it was registered in.
 */
export function bindContainerScope<This, Args extends unknown[], Result>(
  callback: (this: This, ...args: Args) => Result
): (this: This, ...args: Args) => Result {
  const scope = storage.getStore();
  return function (...args) {
    return storage.run(scope, () => callback.apply(this, args));
  };
}
