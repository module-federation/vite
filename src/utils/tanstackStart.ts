import type { ViteConfig } from './viteTypes';

/**
 * TanStack Start expects a single client application entry, so exposed modules are not emitted as
 * entries of their own there.
 */
export function isTanStackStart(config: Pick<ViteConfig, 'plugins'>): boolean {
  return config.plugins?.some((plugin) => plugin.name === 'tanstack-start-core:config') ?? false;
}
