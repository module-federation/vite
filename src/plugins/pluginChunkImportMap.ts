/**
 * Makes the container work with `build.chunkImportMap`, whose import map Vite only puts into the
 * HTML of the app itself.
 *
 * - The remote entry and its static imports run before the remote can add an import map, so they
 *   refer to each other by file name. Together they are called loaders here.
 * - The remote entry of a remote adds the import map when it runs, then loads everything else.
 * - Where the page does not accept the import map, it loads copies of the chunks that refer to each
 *   other by file name instead. Their names are content hashes, so they can be cached like the
 *   chunks themselves.
 */
import * as path from 'node:path';
import { isCSSRequest } from 'vite';
import { findRemoteEntryFile } from '../utils/bundleHelpers';
import { markNotCacheable } from '../utils/persistentCache';
import {
  disableServerChunkImportMap,
  type FileReference,
  findChunkImportMap,
  findFileReferences,
  readStableNames,
} from '../utils/chunkImportMap';
import { CodeRewriter } from '../utils/codeRewriter';
import { getExposesCssMapPlaceholder, REMOTE_ENTRY_ID } from '../virtualModules';
import { collectStaticChunks } from '../utils/cssModuleHelpers';
import { sha256 } from '../utils/hash';
import {
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import type { CodeChunk, OutputBundle, VitePlugin } from '../utils/viteTypes';

const HASH_LENGTH = 8;

const hashContents = (contents: string[]) => sha256(contents.join('\0'));

/**
 * Gives a file a name for other contents. A name that ends with a content hash keeps its length, so
 * that the source maps of its importers stay valid.
 */
function renameByContent(fileName: string, isHashed: boolean, contents: string[]) {
  const digest = hashContents([fileName, ...contents]).slice(0, HASH_LENGTH);
  const { dir, name, ext } = path.posix.parse(fileName);
  const renamed =
    isHashed && name.length > HASH_LENGTH
      ? name.slice(0, -HASH_LENGTH) + digest
      : `${name}-${digest}`;
  return path.posix.join(dir, renamed + ext);
}

function rewriteReferences(
  code: string,
  references: FileReference[],
  replace: (reference: FileReference) => string
) {
  const rewriter = new CodeRewriter(code);
  for (const reference of references) {
    rewriter.overwrite(reference.start, reference.end, replace(reference));
  }
  return rewriter.toString();
}

/**
 * Returns the file that a loader has to request, from a table of `[mapped, unmapped]` paths.
 *
 * The first call adds the import map of the remote to the page, which cannot be done earlier: the
 * page belongs to the host, and its other import maps are already in use. The browser drops the map,
 * or some of its rules, when it does not support several import maps (Firefox), when a CSP blocks
 * the script, or when another version of the remote is already on the page. `import.meta.resolve()`
 * tells whether the names resolve to this build. It is not called before the map is added, because
 * a name that was resolved once can no longer be mapped.
 *
 * It is a function declaration at the end of the file, so that the code before it keeps its position
 * in the source map and can still call it. It runs as is in every browser with `import.meta`.
 */
function getChunkLoaderCode(
  fileName: string,
  paths: [mapped: string, unmapped: string][],
  stableNames: Record<string, string>
) {
  const root = path.posix.relative(path.posix.dirname(fileName), '.');
  return `
function __mfChunk(index) {
  if (__mfChunk.column === undefined) __mfChunk.column = __mfMapChunks() ? 0 : 1;
  return ${JSON.stringify(paths)}[index][__mfChunk.column];
}
function __mfMapChunks() {
  try {
    var files = ${JSON.stringify(stableNames)};
    var root = new URL(${JSON.stringify(root ? `${root}/` : './')}, import.meta.url);
    var known = {}, urls = {}, imports = {}, name, url;
    document.querySelectorAll('script[type=importmap]').forEach(function (script) {
      var existing = JSON.parse(script.textContent).imports;
      for (var key in existing) known[new URL(key, document.baseURI).href] = true;
    });
    for (name in files) {
      url = new URL(name, root).href;
      urls[url] = new URL(files[name], root).href;
      if (!known[url]) imports[url] = urls[url];
    }
    if (Object.keys(imports).length) {
      var script = document.createElement('script');
      var nonce = document.querySelector('meta[property=csp-nonce],script[nonce]');
      if (nonce) script.nonce = nonce.nonce || nonce.getAttribute('nonce');
      script.type = 'importmap';
      script.textContent = JSON.stringify({ imports: imports });
      document.head.appendChild(script);
    }
    for (url in urls) if (import.meta.resolve(url) !== urls[url]) return false;
    return true;
  } catch (error) {
    return false;
  }
}
`;
}

export default function pluginChunkImportMap(
  options: NormalizedModuleFederationOptions
): VitePlugin[] {
  const collectLoaders = (bundle: OutputBundle) => {
    const entry = findRemoteEntryFile(options.filename, bundle);
    return entry ? (collectStaticChunks(bundle, [entry]) as CodeChunk[]) : [];
  };

  const cssSources = new Map<string, string>();

  return [
    {
      // Vite emits the single file of `cssCodeSplit: false` after the names are final, so they have
      // to cover the CSS itself. This plugin has no `enforce`, so it gets the compiled CSS.
      name: 'module-federation-chunk-import-map-css',
      apply: 'build',
      applyToEnvironment: ({ config: { build } }) => !!build.chunkImportMap && !build.cssCodeSplit,
      transform: {
        cache: true,
        handler(code, id) {
          // Vite 5 has no environments, so it does not skip this plugin.
          if (this.environment && isCSSRequest(id)) {
            cssSources.set(id, code);
            markNotCacheable(this);
          }
        },
      },
    },
    {
      name: 'module-federation-chunk-import-map-names',
      enforce: 'pre',
      apply: 'build',
      configEnvironment: disableServerChunkImportMap,
      // Pre: the other plugins then see the final names, and write them to HTML and manifests.
      generateBundle: {
        order: 'pre',
        handler(_options, bundle) {
          const importMap = findChunkImportMap(this, bundle);
          if (!importMap) return;
          const stableNames = readStableNames(this, bundle);
          const hashedFiles = new Set(stableNames.values());
          const renamed = new Map<string, string>();
          const files = Object.keys(bundle);
          const css = [...cssSources.values()];

          const loaders = collectLoaders(bundle);
          for (const chunk of Object.values(bundle)) {
            // The CSS map of the exposes is filled in later, with file names.
            if (
              chunk.type === 'chunk' &&
              hashedFiles.has(chunk.fileName) &&
              chunk.code.includes(getExposesCssMapPlaceholder())
            ) {
              const contents = [...files.filter((file) => file.endsWith('.css')), ...css];
              renamed.set(chunk.fileName, renameByContent(chunk.fileName, true, contents.sort()));
            }
          }
          for (const loader of loaders) {
            if (!hashedFiles.has(loader.fileName)) continue;
            // A loader refers to other files by name, but its own name only covers its content.
            const imported = collectStaticChunks(bundle, [loader.fileName]);
            const isLazyLoader = imported.some((chunk) => chunk.dynamicImports.length > 0);
            if (imported.length === 1 && !isLazyLoader) continue;
            const contents = isLazyLoader
              ? [...files, ...css]
              : imported.map((chunk) => chunk.fileName);
            renamed.set(loader.fileName, renameByContent(loader.fileName, true, contents.sort()));
          }
          if (!renamed.size) return;

          const rename = (file: string) => renamed.get(file) ?? file;
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== 'chunk') continue;
            if (chunk.imports?.some((file) => renamed.has(file))) {
              chunk.imports = chunk.imports.map(rename);
            }
            if (chunk.dynamicImports.some((file) => renamed.has(file))) {
              chunk.dynamicImports = chunk.dynamicImports.map(rename);
            }
            const fileName = renamed.get(chunk.fileName);
            if (!fileName) continue;
            const sourceMap = bundle[`${chunk.fileName}.map`];
            if (sourceMap) {
              sourceMap.fileName = `${fileName}.map`;
              chunk.code = chunk.code.replace(
                /(\/\/# sourceMappingURL=(?:\S*\/)?)\S*(?=\s*$)/,
                (_comment, start: string) =>
                  `${start}${encodeURI(path.posix.basename(sourceMap.fileName))}`
              );
            }
            chunk.fileName = fileName;
          }
          const { asset, imports, base } = importMap;
          for (const [stable, file] of Object.entries(imports)) {
            imports[stable] = base + rename(file.slice(base.length));
          }
          asset.source = JSON.stringify({ imports });
        },
      },
    },
    {
      name: 'module-federation-chunk-import-map',
      enforce: 'post',
      apply: 'build',
      // Post: every other plugin is done with the code of the chunks.
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const stableNames = readStableNames(this, bundle);
          if (!stableNames.size) return;
          const hashedFiles = new Set(stableNames.values());
          const loaders = collectLoaders(bundle);
          const loaderFiles = new Set(loaders.map((loader) => loader.fileName));

          const referencesByChunk = new Map<CodeChunk, FileReference[]>();
          const getReferences = (chunk: CodeChunk) => {
            let references = referencesByChunk.get(chunk);
            if (!references) {
              references = findFileReferences(chunk.code, chunk.fileName, stableNames, (file) =>
                Object.hasOwn(bundle, file)
              );
              referencesByChunk.set(chunk, references);
            }
            return references;
          };

          /** The chunks that these files load, themselves included, without the loaders. */
          const collectChunks = (files: string[]) => {
            const chunks = new Set<CodeChunk>();
            const queue = [...files];
            for (const file of queue) {
              const chunk = bundle[file];
              if (chunk?.type !== 'chunk' || loaderFiles.has(file)) continue;
              // Another federation instance of this build handles its own remote entry.
              if (chunk.facadeModuleId?.startsWith(REMOTE_ENTRY_ID)) continue;
              if (chunks.has(chunk as CodeChunk)) continue;
              chunks.add(chunk as CodeChunk);
              queue.push(...getReferenced(chunk as CodeChunk));
            }
            return [...chunks];
          };

          /** Covers what the copy of a chunk is made from, except for the names of other copies. */
          const contentHashes = new Map<CodeChunk, string>();
          const getContentHash = (chunk: CodeChunk) => {
            let contentHash = contentHashes.get(chunk);
            if (!contentHash) {
              contentHash = hashContents([chunk.code, ...getReferenced(chunk)]);
              contentHashes.set(chunk, contentHash);
            }
            return contentHash;
          };

          /** The name of the copy of a chunk, or of the chunk if it works without an import map. */
          const unmappedNames = new Map<string, string>();
          const getUnmappedName = (file: string) => {
            let unmappedName = unmappedNames.get(file);
            if (unmappedName) return unmappedName;
            const chunks = collectChunks([file]);
            const needsCopy = chunks.some((chunk) =>
              getReferences(chunk).some((reference) => reference.isStable)
            );
            unmappedName = needsCopy
              ? renameByContent(file, hashedFiles.has(file), chunks.map(getContentHash))
              : file;
            unmappedNames.set(file, unmappedName);
            return unmappedName;
          };

          // The page of a host is its own HTML, which already has the import map.
          const isRemote = isRemoteContainer(options);
          const chunks = isRemote ? collectChunks(loaders.flatMap(getReferenced)) : [];
          const usedFiles = new Set([...loaders, ...chunks].flatMap(getReferenced));
          const usedNames = Object.fromEntries(
            [...stableNames].filter(([, file]) => usedFiles.has(file))
          );

          for (const chunk of chunks) {
            const fileName = getUnmappedName(chunk.fileName);
            if (fileName === chunk.fileName || Object.hasOwn(bundle, fileName)) continue;
            const source = rewriteReferences(chunk.code, getReferences(chunk), (reference) =>
              JSON.stringify(reference.toLiteral(getUnmappedName(reference.file)))
            );
            this.emitFile({ type: 'asset', fileName, source });
          }

          for (const loader of loaders) {
            // Another federation instance of this build can have the same static import.
            if (loader.code.includes('function __mfChunk(')) continue;
            const references = getReferences(loader);
            if (!references.some((reference) => reference.isStable)) continue;
            const paths: [mapped: string, unmapped: string][] = [];
            loader.code = rewriteReferences(loader.code, references, (reference) => {
              const mapped = reference.toLiteral(reference.file);
              const unmapped = isRemote
                ? reference.toLiteral(getUnmappedName(reference.file))
                : mapped;
              if (reference.isStatic || mapped === unmapped) return JSON.stringify(mapped);
              const call = `__mfChunk(${paths.push([mapped, unmapped]) - 1})`;
              return call.padEnd(reference.end - reference.start);
            });
            if (paths.length) loader.code += getChunkLoaderCode(loader.fileName, paths, usedNames);
          }

          function getReferenced(chunk: CodeChunk) {
            return getReferences(chunk).map((reference) => reference.file);
          }
        },
      },
    },
  ];
}
