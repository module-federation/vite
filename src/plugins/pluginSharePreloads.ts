import * as path from 'node:path';
import { isCSSRequest, type Plugin, type ResolvedConfig, type Rollup } from 'vite';
import { CodeRewriter } from '../utils/codeRewriter';
import { collectStaticChunks } from '../utils/cssModuleHelpers';
import {
  getNormalizeShareItem,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { isServerBuildContext } from '../utils/remoteConsumerTarget';
import {
  getLocalSharedPackagePath,
  getSharePreloadsPlaceholder,
  getUsedShares,
} from '../virtualModules/virtualRemoteEntry';

const isRemovedCssChunk = ({ moduleIds, modules }: Rollup.RenderedChunk) =>
  moduleIds.some(isCSSRequest) &&
  Object.values(modules).every(({ renderedLength }) => renderedLength === 0);

async function collectSharePreloads(
  context: Rollup.PluginContext,
  options: NormalizedModuleFederationOptions,
  chunks: Record<string, Rollup.RenderedChunk>,
  entry: Rollup.RenderedChunk
) {
  const loaded = new Set(collectStaticChunks(chunks, [entry.fileName]));
  const directory = path.posix.dirname(entry.fileName);
  const sharePreloads: Record<string, string[]> = {};

  for (const pkg of getUsedShares(options)) {
    const shareItem = getNormalizeShareItem(pkg, options);
    if (!shareItem || shareItem.shareConfig.import === false || shareItem.shareConfig.treeShaking)
      continue;

    const resolved = await context.resolve(getLocalSharedPackagePath(pkg, shareItem, options));
    const provider =
      resolved && Object.values(chunks).find((chunk) => chunk.moduleIds.includes(resolved.id));
    if (!provider) continue;

    sharePreloads[pkg] = collectStaticChunks(chunks, [provider.fileName])
      .filter((chunk) => !loaded.has(chunk) && !isRemovedCssChunk(chunks[chunk.fileName]))
      .map((chunk) => path.posix.relative(directory, chunk.fileName));
  }

  return sharePreloads;
}

export default function pluginSharePreloads(options: NormalizedModuleFederationOptions): Plugin {
  const placeholder = new RegExp(`(["'\`])${getSharePreloadsPlaceholder(options)}\\1`);
  let viteConfig: ResolvedConfig;

  return {
    name: 'module-federation-share-preloads',
    apply: 'build',

    configResolved(config) {
      viteConfig = config;
    },

    async renderChunk(code, chunk, { format, sourcemap }, { chunks }) {
      const match = placeholder.exec(code);
      if (!match) return null;

      const { modulePreload } = (this.environment?.config ?? viteConfig).build;
      const preloadable =
        format === 'es' && modulePreload !== false && !isServerBuildContext(this, viteConfig);
      const sharePreloads = preloadable
        ? await collectSharePreloads(this, options, chunks, chunk)
        : {};

      const rewriter = new CodeRewriter(code);
      rewriter.overwrite(match.index, match.index + match[0].length, JSON.stringify(sharePreloads));

      return {
        code: rewriter.toString(),
        map: sourcemap ? rewriter.generateMap(chunk.fileName) : null,
      };
    },
  };
}
