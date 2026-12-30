/**
 * Points imports of a remote, such as `import('remote/Button')`, at the generated wrapper that
 * loads it with the federation runtime.
 */
import type { UserConfig } from 'vite';
import { version as viteVersion } from 'vite';
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { resolveRemoteConsumer } from '../utils/remoteConsumerTarget';
import { getSsrCapabilities, isSsrConfig } from '../utils/ssrCapabilities';
import { getInstalledPackageEntry } from '../utils/packageUtils';
import { filterId } from '../utils/pathNormalization';
import { escapeRegExp } from '../utils/regexEscape';
import {
  getReactIslandImportRemoteId,
  getReactIslandServerImportId,
  loadReactIslandConsumerModule,
  resolveReactIslandConsumerId,
} from '../utils/reactIsland';
import { addUsedRemote, getRemoteVirtualModule } from '../virtualModules';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import { getTargetEnvironment } from '../virtualModules/targetEnvironment';
import type { HookContext, ViteConfig, VitePlugin } from '../utils/viteTypes';
import type { EntryAlias } from '../utils/entryScan';

function isNodeModulesImporter(importer?: string) {
  return importer?.includes('/node_modules/') || importer?.includes('\\node_modules\\');
}

function appendAlias(config: UserConfig, alias: EntryAlias) {
  config.resolve ??= {};
  const existingAlias = config.resolve.alias;
  if (!existingAlias) {
    config.resolve.alias = [alias];
    return;
  }
  if (Array.isArray(existingAlias)) {
    existingAlias.push(alias);
    return;
  }
  config.resolve.alias = [
    ...Object.entries(existingAlias).map(([find, replacement]) => ({ find, replacement })),
    alias,
  ];
}

export default function (options: NormalizedModuleFederationOptions): VitePlugin {
  let viteConfig: ViteConfig;
  let root = process.cwd();
  let enableSsrInit = false;
  let hasMultiEnvironment = false;
  const { remotes } = options;
  const remoteSpecifiers = Object.keys(remotes).map(
    (remoteAlias) => new RegExp(`^${escapeRegExp(remoteAlias)}(?:[/?]|$)`)
  );

  function resolveRemoteId(
    pluginContext: HookContext,
    source: string,
    importer: string | undefined,
    remoteName: string
  ) {
    if (source === remoteName) {
      const installedPackageEntry = getInstalledPackageEntry(source, { cwd: root });
      if (installedPackageEntry && (importer === undefined || isNodeModulesImporter(importer))) {
        return installedPackageEntry;
      }
    }
    const consumer = resolveRemoteConsumer(pluginContext, hasMultiEnvironment);
    const remoteModule = getRemoteVirtualModule(
      source,
      options,
      getTargetEnvironment(viteConfig, pluginContext),
      enableSsrInit,
      consumer
    );
    addUsedRemote(remoteName, source, options);
    // Return the same "\0" id the virtual-module resolver produces so a
    // Rolldown lazy-compilation wrapper (Vite bundled dev) re-resolving this
    // id registers the module under the id the importer already holds.
    return remoteModule.getResolvedId();
  }

  return {
    name: 'proxyRemotes',
    enforce: 'pre',
    applyToEnvironment() {
      return true;
    },
    config(config) {
      root = config.root || process.cwd();
      Object.keys(remotes).forEach((remoteAlias) => {
        appendAlias(config, {
          find: new RegExp(`^(${escapeRegExp(remoteAlias)}(\/.*|$))`),
          replacement: '$1',
        });
      });
    },
    configResolved(config) {
      viteConfig = config;
      hasMultiEnvironment = Boolean(config.environments?.ssr);
      enableSsrInit = getSsrCapabilities(
        parseInt(viteVersion, 10),
        config.command,
        hasRemotes(options),
        isSsrConfig(config)
      ).enableSsrInitBootstrap;
    },
    resolveId: {
      filter: { id: [FEDERATION_ID_RE, ...remoteSpecifiers] },
      handler(source, importer) {
        const resolvedIslandConsumerId = resolveReactIslandConsumerId(source);
        if (resolvedIslandConsumerId) return resolvedIslandConsumerId;

        const islandRemoteId = getReactIslandImportRemoteId(source);
        if (islandRemoteId) {
          for (const remoteAlias of Object.keys(remotes)) {
            if (islandRemoteId !== remoteAlias && !islandRemoteId.startsWith(`${remoteAlias}/`)) {
              continue;
            }
            addUsedRemote(remoteAlias, islandRemoteId, options);
            return `\0${getReactIslandServerImportId(islandRemoteId)}`;
          }
        }

        if (!filterId(source)) return;
        for (const remoteAlias of Object.keys(remotes)) {
          if (source !== remoteAlias && !source.startsWith(`${remoteAlias}/`)) continue;
          return resolveRemoteId(this, source, importer, remoteAlias);
        }
      },
    },

    load: {
      filter: { id: FEDERATION_ID_RE },
      handler(id) {
        return loadReactIslandConsumerModule(id);
      },
    },
  };
}
