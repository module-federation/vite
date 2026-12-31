import type { Rolldown } from 'vite';
import { bindContainerScope } from './containerScope';
import type { HookContext, ModuleInfo } from './viteTypes';

type CacheOptions = Pick<Rolldown.InputOptions, 'experimental' | 'plugins'>;

export function addCacheKeyInput<T extends object>(
  inputOptions: T & CacheOptions,
  getValue: () => unknown
): T {
  const { experimental } = inputOptions;
  if (!experimental?.cache) return inputOptions;
  const cacheKey = JSON.stringify([experimental.cache.cacheKey, getValue()]);
  return {
    ...inputOptions,
    experimental: { ...experimental, cache: { ...experimental.cache, cacheKey } },
  };
}

export function restoreCachedModules<T extends object>(
  inputOptions: T & CacheOptions,
  moduleParsed: (module: ModuleInfo) => void
): T {
  if (!inputOptions.experimental?.cache) return inputOptions;
  const plugin = {
    name: 'module-federation-restore-cached-modules',
    moduleParsed: bindContainerScope(moduleParsed),
  };
  return { ...inputOptions, plugins: [plugin, inputOptions.plugins] };
}

export function markNotCacheable(
  context: (HookContext & { markNotCacheable?(): void }) | undefined
) {
  try {
    context?.markNotCacheable?.();
  } catch {
    // The dev server of Vite 8 has no cache, and its method throws "Not implemented".
  }
}
