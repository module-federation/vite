/**
 * Converts `resolve.alias` to its array form, so that other plugins can add aliases to it.
 */
import type { VitePlugin } from './viteTypes';

export default {
  name: 'alias-transform-plugin',
  config: (config) => {
    if (!config.resolve) config.resolve = {};
    if (!config.resolve.alias) config.resolve.alias = [];
    const { alias } = config.resolve;
    if (typeof alias === 'object' && !Array.isArray(alias)) {
      config.resolve.alias = Object.entries(alias).map(([find, replacement]) => ({
        find,
        replacement,
      }));
    }
  },
} satisfies VitePlugin;
