import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Alias, AliasOptions } from 'vite';
import { rewriteEntryScripts } from './htmlEntryUtils';

export type EntryAlias = Pick<Alias, 'find' | 'replacement'>;

export const ENTRY_SOURCE_EXTENSIONS = [
  '.mjs',
  '.js',
  '.mts',
  '.ts',
  '.jsx',
  '.tsx',
  '.vue',
  '.svelte',
];

export function getEntryAliases(alias: AliasOptions = []): EntryAlias[] {
  return Array.isArray(alias)
    ? alias.map(({ find, replacement }) => ({ find, replacement }))
    : Object.entries(alias).map(([find, replacement]) => ({ find, replacement }));
}

export function resolveEntryAlias(
  request: string,
  aliases: EntryAlias[],
  root: string
): string | undefined {
  const matched = aliases.find(({ find }) =>
    typeof find === 'string'
      ? request === find || request.startsWith(`${find}/`)
      : find.test(request)
  );

  return matched && path.resolve(root, request.replace(matched.find, matched.replacement));
}

export function getHtmlModuleScripts(htmlFile: string): string[] {
  if (!existsSync(htmlFile)) return [];

  const sources: string[] = [];
  rewriteEntryScripts(readFileSync(htmlFile, 'utf8'), (src) => {
    sources.push(src);
    return src;
  });
  return sources;
}

export function findRemoteName(source: string, remotes: string[]): string | undefined {
  return remotes.find((name) => source === name || source.startsWith(`${name}/`));
}
