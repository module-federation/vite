/**
 * Converts `resolve.alias` to its array form, so that other plugins can add aliases to it.
 */
import type { Alias, AliasOptions, UserConfig } from 'vite';
import type { VitePlugin } from './viteTypes';

function toAliasArray(alias: AliasOptions | undefined): Alias[] {
  if (!alias) return [];
  if (Array.isArray(alias)) return alias;
  return Object.entries(alias).map(([find, replacement]) => ({ find, replacement }));
}

export function appendAlias(config: UserConfig, alias: Alias) {
  config.resolve ??= {};
  const aliases = toAliasArray(config.resolve.alias);
  aliases.push(alias);
  config.resolve.alias = aliases;
}

export default {
  name: 'alias-transform-plugin',
  config(config) {
    config.resolve ??= {};
    config.resolve.alias = toAliasArray(config.resolve.alias);
  },
} satisfies VitePlugin;
