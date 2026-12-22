import { fork } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Alias, Rollup } from 'vite';
import { getScannableModuleSource } from './htmlEntryUtils';
import { resolveImportPath } from './packageUtils';
import { escapeRegExp } from './regexEscape';
import { findSharedKey, type SharedKeyLookup } from './sharedKeyMatcher';

export interface EntryImport {
  source: string;
  isPreloaded: boolean;
}

export interface EntryScan {
  imports: EntryImport[];
  hasJsxSource: boolean;
}

export interface EntryScanOptions {
  root: string;
  entryFiles: string[];
  exposes: string[];
  aliases: Pick<Alias, 'find' | 'replacement'>[];
  remotes: string[];
  shared: SharedKeyLookup;
}

type ScanPlugin = Pick<Rollup.Plugin, 'name' | 'resolveId' | 'load' | 'buildEnd'>;
type Scan = (options: Record<string, unknown> & { plugins: ScanPlugin[] }) => Promise<unknown>;

const HTML_MODULE_SCRIPT_RE =
  /<script\b(?=[^>]*\btype=["']module["'])(?=[^>]*\bsrc=(['"])([^'"]+)\1)[^>]*>/gi;

async function loadScan(): Promise<Scan> {
  const viteRequire = createRequire(resolveImportPath('vite'));
  const { scan } = await import(pathToFileURL(viteRequire.resolve('rolldown/experimental')).href);
  return scan;
}

export function findRemoteName(source: string, remotes: string[]): string | undefined {
  return remotes.find((name) => source === name || source.startsWith(`${name}/`));
}

function getStartupEntries({ root, entryFiles }: EntryScanOptions): string[] {
  const files = entryFiles.length ? entryFiles : [path.join(root, 'index.html')];

  return files.flatMap((file) => {
    if (!file.endsWith('.html')) return [file];
    if (!existsSync(file)) return [];

    return Array.from(readFileSync(file, 'utf8').matchAll(HTML_MODULE_SCRIPT_RE), ([, , src]) =>
      src.startsWith('/') ? path.join(root, src) : path.resolve(path.dirname(file), src)
    ).map((entry) => entry.replace(/[?#].*$/, ''));
  });
}

/**
 * Collects the federated imports reachable from the app's entries and exposes with Rolldown's
 * native scan, which reads, parses and resolves the source files outside of JavaScript.
 */
export async function scanEntryImports(options: EntryScanOptions): Promise<EntryScan> {
  const { aliases, remotes, shared } = options;
  const root = path.resolve(options.root);
  const realRoot = realpathSync(root);
  const scan = await loadScan();
  const startupEntries = getStartupEntries(options);
  const exposes = options.exposes.map((expose) =>
    expose.startsWith('.') ? path.resolve(root, expose) : expose
  );
  const input = [...new Set([...startupEntries, ...exposes])];
  if (!input.length) return { imports: [], hasJsxSource: false };

  const importers = new Map<string, Set<string>>();
  const result: EntryScan = { imports: [], hasJsxSource: false };

  const resolveAlias = (source: string): string | undefined => {
    const matched = aliases.find(({ find }) =>
      typeof find === 'string'
        ? source === find || source.startsWith(`${find}/`)
        : find.test(source)
    );
    if (matched) return path.resolve(root, source.replace(matched.find, matched.replacement));
    if (path.isAbsolute(source)) {
      return source.startsWith(root + path.sep) ? source : path.join(root, source);
    }
  };

  await scan({
    input,
    cwd: root,
    logLevel: 'silent',
    tsconfig: false,
    moduleTypes: { '.js': 'jsx' },
    resolve: { extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.vue', '.svelte'] },
    transform: { jsx: 'preserve', typescript: { onlyRemoveTypeImports: true } },
    plugins: [
      {
        name: 'module-federation:native-entry-scan',
        async resolveId(source, importer, { kind }: { kind?: string } = {}) {
          const request = source.replace(/[?#].*$/, '');

          if (importer && (findRemoteName(request, remotes) || findSharedKey(request, shared))) {
            const staticImporters = importers.get(request) ?? new Set();
            if (kind === 'import-statement') staticImporters.add(importer);
            importers.set(request, staticImporters);
            return { id: source, external: true };
          }

          const local = request.startsWith('.') ? request : resolveAlias(request);
          const resolved = local && (await this.resolve(local, importer, { skipSelf: true }));
          if (resolved) return resolved;

          return importer ? { id: source, external: true } : '\0missing-entry';
        },
        load: {
          filter: {
            id: {
              exclude: new RegExp(
                `^${escapeRegExp(realRoot)}[\\\\/](?!.*[\\\\/]node_modules[\\\\/]).*\\.[cm]?[jt]sx?$`
              ),
            },
          },
          async handler(id) {
            const isComponent = id.startsWith(realRoot + path.sep) && /\.(?:vue|svelte)$/.test(id);
            const code = isComponent
              ? getScannableModuleSource(id, await readFile(id, 'utf8'))
              : '';
            return { code, moduleType: 'tsx' };
          },
        },
        async buildEnd(error) {
          if (error) return;
          const startupIds = new Set<string>();
          for (const entry of startupEntries) {
            const resolved = await this.resolve(entry);
            if (resolved) startupIds.add(resolved.id);
          }

          const isStartupModule = (ids: Iterable<string>) => {
            const visited = new Set(ids);
            for (const id of visited) {
              if (startupIds.has(id)) return true;
              for (const importer of this.getModuleInfo(id)?.importers ?? []) visited.add(importer);
            }
            return false;
          };

          result.hasJsxSource = Array.from(this.getModuleIds()).some((id) => /\.[jt]sx$/.test(id));
          result.imports = Array.from(importers, ([source, staticImporters]) => ({
            source,
            isPreloaded: isStartupModule(staticImporters),
          })).sort((a, b) => a.source.localeCompare(b.source));
        },
      } as ScanPlugin,
    ],
  });

  return result;
}

/**
 * Runs `scanEntryImports` in a short-lived process. Rolldown keeps the memory of a scan until its
 * process exits, which would otherwise stay with the dev server.
 */
export function runEntryScan(options: EntryScanOptions): Promise<EntryScan> {
  return new Promise((resolve, reject) => {
    const child = fork(resolveImportPath('@module-federation/vite/nativeEntryScanProcess'), {
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });

    child.once('message', (result) => resolve(result as EntryScan));
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the scan process exited with code ${code}`)));
    child.send(options);
  });
}
