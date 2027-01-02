import * as path from 'node:path';
import * as vite from 'vite';
import { collectStaticChunks, type PreloadMap } from './cssModuleHelpers';
import { isServerEnvironment } from './ssrCapabilities';
import type { CodeBundle, HookContext, OutputBundle } from './viteTypes';

/**
 * With `build.chunkImportMap` (Vite 8.1+), chunks refer to each other by a stable name that an
 * import map resolves to the content-hashed file, so a changed chunk does not rename its importers.
 * Maps each stable name to its file. Empty when the option is off.
 */
export type StableNames = ReadonlyMap<string, string>;

/**
 * A `configEnvironment` hook that turns the option off in server builds: Node has no import maps, so
 * it cannot load chunks that refer to each other by stable name.
 */
export function disableServerChunkImportMap(name: string, config: vite.EnvironmentOptions) {
  // Vite sets the default consumer after this hook.
  const consumer = config.consumer ?? (name === 'client' ? 'client' : 'server');
  if (!config.build?.chunkImportMap || !isServerEnvironment(name, { ...config, consumer })) return;
  // Rolldown falls back to its own option.
  const hasRolldownOption = config.build.rolldownOptions?.experimental?.chunkImportMap;
  const rolldownOptions = { experimental: { chunkImportMap: false } };
  return { build: { chunkImportMap: false, ...(hasRolldownOption && { rolldownOptions }) } };
}

/** The import map asset of the bundle, which Vite inlines into HTML. */
export function findChunkImportMap(context: HookContext | undefined, bundle: OutputBundle) {
  const config = context?.environment?.config;
  if (!config?.build?.chunkImportMap) return;
  const options = config.build.rolldownOptions?.experimental?.chunkImportMap;
  const fileName = (typeof options === 'object' && options.fileName) || 'importmap.json';
  const asset = bundle[fileName];
  if (asset?.type !== 'asset' || asset.source === undefined) return;
  const { source } = asset;
  const { imports } = JSON.parse(
    typeof source === 'string' ? source : new TextDecoder().decode(source)
  ) as { imports: Record<string, string> };
  return { asset, imports, base: config.base ?? '/' };
}

export function readStableNames(
  context: HookContext | undefined,
  bundle: OutputBundle
): StableNames {
  const importMap = findChunkImportMap(context, bundle);
  if (!importMap) return new Map();
  const { imports, base } = importMap;
  return new Map(
    Object.entries(imports).map(([stable, file]) => [
      stable.slice(base.length),
      file.slice(base.length),
    ])
  );
}

/** The inverse of `readStableNames()`, for code that has to write the stable name of a file. */
export function readStableNamesByFile(
  context: HookContext | undefined,
  bundle: OutputBundle
): ReadonlyMap<string, string> {
  return new Map([...readStableNames(context, bundle)].map(([stable, file]) => [file, stable]));
}

export interface FileReference {
  /** Position of the string literal, quotes included. */
  start: number;
  end: number;
  file: string;
  /** Whether the literal holds the stable name, not the file name. */
  isStable: boolean;
  /** Whether it is the source of an `import` or `export` statement, which takes only a literal. */
  isStatic: boolean;
  /** The content of the literal for another file, with the same kind of path. */
  toLiteral: (file: string) => string;
}

// A name can hold spaces and other quotes, as in `import("./it's a page-HASH.js")`.
const FILE_LITERAL_RE = /(["'`])((?:(?!\1)[^\\\n])+\.(?:[cm]?js|css))\1/g;

/**
 * Finds the string literals of a chunk that name an output file. They are relative to the chunk
 * (imports, or Vite's preload lists with a relative `base`), relative to the output directory, or a
 * bare file name (the CSS that `cssInjection: 'manual'` leaves out of the preload lists).
 *
 * Outside of imports, only a name with a content hash counts: `index.js` can be data of the app.
 */
export function findFileReferences(
  code: string,
  fileName: string,
  stableNames: StableNames,
  isOutputFile: (file: string) => boolean
): FileReference[] {
  const directory = path.posix.dirname(fileName);
  // Every Vite with stable names exports `parseSync`.
  const { staticImports, staticExports, dynamicImports } = vite.parseSync(fileName, code).module;
  const getStart = (entry: { moduleRequest: { start: number } | null }) =>
    entry.moduleRequest?.start;
  const exportEntries = staticExports.flatMap(({ entries }) => entries);
  const staticStarts = new Set([...staticImports, ...exportEntries].map(getStart));
  const dynamicStarts = new Set(dynamicImports.map(getStart));
  const hashedFiles = new Set(stableNames.values());

  const references: FileReference[] = [];
  for (const match of code.matchAll(FILE_LITERAL_RE)) {
    const isStatic = staticStarts.has(match.index);
    const isImport = isStatic || dynamicStarts.has(match.index);
    const literal = match[2];
    const relativeName = path.posix.join(directory, literal);
    const names = [relativeName];
    if (!literal.startsWith('.')) names.unshift(literal);
    if (!literal.includes('/')) {
      for (const name of stableNames.keys())
        if (path.posix.basename(name) === literal) names.push(name);
    }
    for (const name of names) {
      const file = stableNames.get(name) ?? name;
      if (file === name && !(isImport ? isOutputFile(name) : hashedFiles.has(name))) continue;
      references.push({
        start: match.index,
        end: match.index + match[0].length,
        file,
        isStable: file !== name,
        isStatic,
        toLiteral: (target) => {
          if (name === literal) return target;
          if (name !== relativeName) return path.posix.basename(target);
          const relative = path.posix.relative(directory, target);
          return literal.startsWith('./') && !relative.startsWith('.') ? `./${relative}` : relative;
        },
      });
      break;
    }
  }
  return references;
}

/**
 * Finds the chunks whose static imports need the import map. The entries and their static imports
 * are not among them: they refer to each other by file name.
 */
export function findFilesWithMappedImports(
  context: HookContext | undefined,
  bundle: OutputBundle,
  entryFiles: string[],
  filesMap: PreloadMap
) {
  const stableNames = readStableNames(context, bundle);
  const files = new Set<string>();
  if (!stableNames.size) return files;

  // Only sync preloads can resolve a name before the remote installs its import map.
  const candidates = new Set(Object.values(filesMap).flatMap(({ js }) => js.sync));
  const loaders = new Set(collectStaticChunks(bundle, entryFiles).map(({ fileName }) => fileName));
  for (const file of candidates) {
    const chunk = (bundle as CodeBundle)[file];
    if (chunk?.type !== 'chunk' || loaders.has(chunk.fileName)) continue;
    const references = findFileReferences(chunk.code, chunk.fileName, stableNames, () => false);
    if (references.some(({ isStatic }) => isStatic)) files.add(chunk.fileName);
  }
  return files;
}
