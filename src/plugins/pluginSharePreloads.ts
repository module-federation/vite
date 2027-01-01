/**
 * Tells the runtime which chunks a share or an expose needs, so that it can preload them together
 * instead of finding them one request after the other.
 */
import * as path from 'node:path';
import { isCSSRequest, type Rollup } from 'vite';
import { bundledOnly } from '../virtualModules/targetEnvironment';
import { CodeRewriter } from '../utils/codeRewriter';
import { collectStaticChunks } from '../utils/cssModuleHelpers';
import {
  getNormalizeShareItem,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { isRolldownRuntime } from '../utils/deferredPrebuildHelper';
import { isServerBuildContext } from '../utils/remoteConsumerTarget';
import { LOAD_SHARE_TAG, PREBUILD_TAG } from '../virtualModules/shareTags';
import { getVirtualExposesId } from '../virtualModules/virtualExposes';
import {
  getExposePreloadsPlaceholder,
  getLocalSharedPackagePath,
  getSharePreloadsPlaceholder,
  getUsedShares,
} from '../virtualModules/virtualRemoteEntry';
import type { ViteConfig, VitePlugin } from '../utils/viteTypes';

const isRemovedCssChunk = ({ moduleIds, modules }: Rollup.RenderedChunk) =>
  moduleIds.some(isCSSRequest) &&
  Object.values(modules).every(({ renderedLength }) => renderedLength === 0);

type RenderedChunks = Record<string, Rollup.RenderedChunk>;

// Share wrappers import a chunk with Rolldown's helpers only for one that generateBundle inlines.
const isDeferredFallbackImport = (importer: string, imported: string, chunks: RenderedChunks) =>
  importer.includes(LOAD_SHARE_TAG) &&
  (imported.includes(PREBUILD_TAG) || chunks[imported]?.moduleIds.some(isRolldownRuntime));

function getFinalStaticImports(chunks: RenderedChunks) {
  return Object.fromEntries(
    Object.entries(chunks)
      .filter(([, chunk]) => !isRemovedCssChunk(chunk))
      .map(([fileName, { type, imports, dynamicImports, modules }]) => [
        fileName,
        {
          type,
          fileName,
          modules,
          dynamicImports,
          imports: imports.filter((id) => !isDeferredFallbackImport(fileName, id, chunks)),
        },
      ])
  );
}

function createPreloadCollector(renderedChunks: RenderedChunks, entry: Rollup.RenderedChunk) {
  const chunks = getFinalStaticImports(renderedChunks);
  const loaded = new Set(collectStaticChunks(chunks, [entry.fileName]));
  const directory = path.posix.dirname(entry.fileName);

  return (roots: string[]) =>
    collectStaticChunks(chunks, roots)
      .filter((chunk) => !loaded.has(chunk))
      .map((chunk) => path.posix.relative(directory, chunk.fileName));
}

async function collectSharePreloads(
  context: Pick<Rollup.PluginContext, 'resolve'>,
  options: NormalizedModuleFederationOptions,
  chunks: RenderedChunks,
  collectPreloads: (roots: string[]) => string[]
) {
  const sharePreloads: Record<string, string[]> = {};

  for (const pkg of getUsedShares(options)) {
    const shareItem = getNormalizeShareItem(pkg, options);
    if (!shareItem || shareItem.shareConfig.import === false || shareItem.shareConfig.treeShaking)
      continue;

    const resolved = await context.resolve(getLocalSharedPackagePath(pkg, shareItem, options));
    const provider =
      resolved && Object.values(chunks).find((chunk) => chunk.moduleIds.includes(resolved.id));
    if (!provider) continue;

    sharePreloads[pkg] = collectPreloads([provider.fileName]);
  }

  return sharePreloads;
}

async function collectExposePreloads(
  context: Pick<Rollup.PluginContext, 'resolve'>,
  options: NormalizedModuleFederationOptions,
  chunks: RenderedChunks,
  collectPreloads: (roots: string[]) => string[],
  entry: Rollup.RenderedChunk
) {
  const exposes = Object.entries(options.exposes);
  if (!exposes.length) return {};
  const exposePreloads: Record<string, string[]> = {};
  const targetsByModule = new Map<string | null, Set<string>>();

  for (const fileName of entry.dynamicImports) {
    const { facadeModuleId = null, moduleIds = [] } = chunks[fileName] ?? {};

    for (const id of [facadeModuleId, ...moduleIds]) {
      const targets = targetsByModule.get(id) ?? new Set();
      targetsByModule.set(id, targets.add(fileName));
    }
  }

  for (const [exposeKey, expose] of exposes) {
    const resolved = await context.resolve(expose.import, getVirtualExposesId(options));
    if (!resolved) continue;

    exposePreloads[exposeKey] = collectPreloads([...(targetsByModule.get(resolved.id) ?? [])]);
  }

  return exposePreloads;
}

const quotedPattern = (placeholder: string) => new RegExp(`(["'\`])${placeholder}\\1`);

export default function pluginSharePreloads(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const tables = [
    { pattern: quotedPattern(getSharePreloadsPlaceholder(options)), collect: collectSharePreloads },
    {
      pattern: quotedPattern(getExposePreloadsPlaceholder(options)),
      collect: collectExposePreloads,
    },
  ];

  let viteConfig: ViteConfig;

  return {
    name: 'module-federation-share-preloads',
    ...bundledOnly,

    configResolved(config) {
      viteConfig = config;
    },

    async renderChunk(code, chunk, { format, sourcemap }, { chunks }) {
      const matches = tables.flatMap(({ pattern, collect }) => {
        const match = pattern.exec(code);

        return match ? [{ match, collect }] : [];
      });

      if (!matches.length) return null;

      const { modulePreload } = (this.environment?.config ?? viteConfig).build;
      const preloadable =
        format === 'es' && modulePreload !== false && !isServerBuildContext(this, viteConfig);

      const rewriter = new CodeRewriter(code);

      // Both tables use the same chunk graph. Avoid building it until a preload needs it.
      let collector: ReturnType<typeof createPreloadCollector> | undefined;
      const collectPreloads = (roots: string[]) => {
        collector ??= createPreloadCollector(chunks, chunk);
        return collector(roots);
      };

      for (const { match, collect } of matches) {
        const preloads = preloadable
          ? await collect(this, options, chunks, collectPreloads, chunk)
          : {};
        rewriter.overwrite(match.index, match.index + match[0].length, JSON.stringify(preloads));
      }

      return {
        code: rewriter.toString(),
        map: sourcemap ? rewriter.generateMap(chunk.fileName) : null,
      };
    },
  };
}
