/**
 * Makes Vite's dependency optimizer aware of shares.
 *
 * - Pre-bundled dependencies import the wrapper of a share instead of bundling their own copy.
 * - Linked shares and exposes are scanned as entries. The scanner cannot see through the generated
 *   wrappers, and every dependency it finds late starts another optimizer pass.
 */
import { existsSync } from 'fs';
import * as path from 'node:path';
import {
  excludeSharedSubDependencies,
  getSharedPackageFromFile,
  isSharedPackageDependency,
  keepsOwnPackageEdge,
} from './pluginProxySharedModule_preBuild';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { bindContainerScope } from '../utils/containerScope';
import { addBundledPackage } from '../utils/shareDependents';
import {
  hasShared,
  type NormalizedModuleFederationOptions,
  type ShareItem,
} from '../utils/normalizeModuleFederationOptions';
import {
  getIsRolldown,
  getInstalledPackageEntry,
  getInstalledPackageJson,
  getPackageName,
  getPackageNameFromNodeModulePath,
} from '../utils/packageUtils';
import { isAssetLikeImport } from '../utils/pathNormalization';
import { createViteEncodedIdPrefixRegExp } from '../utils/VirtualModule';
import { LOAD_SHARE_TAG } from '../virtualModules';
import { addUsedShares } from '../virtualModules/virtualRemoteEntry';
import {
  getLoadShareModulePath,
  writeLoadShareModule,
  writePreBuildLibPath,
} from '../virtualModules/virtualShared_preBuild';
import type { VitePlugin } from '../utils/viteTypes';
import { selectProject } from '../virtualModules/selectProject';
import { getClientEnvironment } from '../virtualModules/targetEnvironment';

function isSharedResolverInternalImporter(importer: string | undefined): boolean {
  return !!importer && (importer.includes(LOAD_SHARE_TAG) || importer.includes('__prebuild__'));
}

function isCommonJsImporter(importer: string | undefined): boolean {
  return !!importer && (importer.endsWith('.cjs') || importer.includes('/cjs/'));
}

function isReactDomSelfReference(source: string, importer: string | undefined): boolean {
  return source === 'react-dom' && getPackageNameFromNodeModulePath(importer ?? '') === 'react-dom';
}

/**
 * Vite's dependency scanner cannot see through the virtual loadShare modules
 * generated for shared packages. As a result, dependencies of a linked/shared
 * package may be discovered one request at a time and each discovery starts a
 * new optimizer pass. Seed the optimizer with the complete dependency graph
 * before the first request instead.
 *
 * Vite then resolves the package's own dependency graph using its normal
 * scanner, preserving package and peer-dependency resolution semantics.
 */
function collectLinkedSharedEntries(
  shared: NormalizedModuleFederationOptions['shared'],
  projectRoot: string,
  exposes: NormalizedModuleFederationOptions['exposes']
): string[] {
  const additions = new Set<string>();

  for (const [packageName, share] of Object.entries(shared)) {
    if (share.shareConfig.import === false) continue;
    const configuredImport = share.shareConfig.import;
    if (typeof configuredImport === 'string') {
      const entry = path.isAbsolute(configuredImport)
        ? configuredImport
        : path.resolve(projectRoot, configuredImport);
      if (existsSync(entry) && !entry.replaceAll('\\', '/').includes('/node_modules/')) {
        additions.add(entry);
        continue;
      }
    }
    const installed = getInstalledPackageJson(packageName, { cwd: projectRoot });
    if (!installed || installed.dir.replaceAll('\\', '/').includes('/node_modules/')) continue;
    const entry = getInstalledPackageEntry(packageName, { cwd: projectRoot });
    if (entry && existsSync(entry)) additions.add(entry);
  }

  for (const expose of Object.values(exposes)) {
    const source = expose.import;
    if (source.startsWith('.') || path.isAbsolute(source)) {
      const entry = path.resolve(projectRoot, source);
      if (existsSync(entry)) additions.add(entry);
    }
  }

  return [...additions];
}

export default function pluginOptimizeShared(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const { shared } = options;
  return {
    name: 'module-federation-optimize-shared',
    enforce: 'pre',
    apply: 'serve',
    config(config, { command: _command, mode }) {
      const root = selectProject(config, mode);
      const isRolldown = getIsRolldown(this);

      if (hasShared(options)) {
        excludeSharedSubDependencies(shared);
        config.optimizeDeps = config.optimizeDeps || {};
        config.optimizeDeps.include = config.optimizeDeps.include || [];
        const { optimizeDeps } = config;
        // Many imports resolve to the same wrapper during one optimization pass.
        // Start fresh on the next pass; load hooks still refresh environment-specific code.
        const preparedShares = new Map<string, ShareItem>();
        const writeSharedModules = bindContainerScope((source: string, shareItem: ShareItem) => {
          if (preparedShares.get(source) === shareItem) return;
          writeLoadShareModule(source, shareItem, options, getClientEnvironment(_command));
          if (shareItem.shareConfig.import !== false) {
            writePreBuildLibPath(source, shareItem, options);
          }
          preparedShares.set(source, shareItem);
        });
        const isSharedDependency = bindContainerScope(isSharedPackageDependency);
        if (isRolldown) {
          optimizeDeps.rolldownOptions ??= {};
          const optimizerPlugins = [optimizeDeps.rolldownOptions.plugins ?? []].flat();
          optimizeDeps.rolldownOptions.plugins = optimizerPlugins;
          optimizerPlugins.push({
            name: 'module-federation:optimize-shared-resolver',
            buildStart() {
              preparedShares.clear();
            },
            load(id) {
              const optimizedRequirePrefix = 'module-federation:optimized-require-';
              if (!id.startsWith(optimizedRequirePrefix)) return;
              const sourcePackage = id.slice(optimizedRequirePrefix.length);
              const loadSharePath = getLoadShareModulePath(sourcePackage, options);
              // Keep the raw virtual id in Rolldown's generated optimized
              // dependency. Vite runs import analysis over the emitted file;
              // an already browser-encoded /@id/__x00__ specifier is treated
              // as an ordinary absolute import there and cannot be resolved.
              // The raw id is external to the optimizer, then resolved by the
              // federation virtual-module plugin when the file is served.
              const source = JSON.stringify(loadSharePath);
              return (
                'import * as __mfShared from ' +
                source +
                ';\n' +
                'export * from ' +
                source +
                ';\n' +
                'export default __mfShared.default ?? __mfShared;'
              );
            },
            resolveId(source, importer, resolveOptions?: { kind?: string }) {
              if (createViteEncodedIdPrefixRegExp('virtual:mf:').test(source)) {
                return { id: source, external: true };
              }
              if (isSharedResolverInternalImporter(importer)) return;
              const key = findSharedKey(source, shared);
              if (!key) return;
              const importerPackage = getSharedPackageFromFile(importer, shared, root);
              const reactDomSelfReference = isReactDomSelfReference(source, importer);
              if (
                !reactDomSelfReference &&
                ((importerPackage === getPackageName(key) &&
                  keepsOwnPackageEdge(source, importer, key, shared, root)) ||
                  (importerPackage && isSharedDependency(key, importerPackage)))
              )
                return;
              if (isAssetLikeImport(source)) return;
              const shareItem = shared[key];
              const isReactSingleton =
                source === 'react' && key === 'react' && shareItem.shareConfig.singleton === true;
              const isReactRequire =
                resolveOptions?.kind?.startsWith('require') && isReactSingleton;
              const isReactDomRequire =
                resolveOptions?.kind?.startsWith('require') &&
                isReactDomSelfReference(source, importer);
              // The package's own CommonJS files must not reach the local copy of an
              // `import: false` share.
              const isConsumeOnlySelfReference =
                shareItem.shareConfig.import === false && importerPackage === getPackageName(key);
              const isConsumeOnlyRequire =
                resolveOptions?.kind?.startsWith('require') && isConsumeOnlySelfReference;
              if (
                resolveOptions?.kind?.startsWith('require') &&
                !isReactRequire &&
                !isReactDomRequire &&
                !isConsumeOnlyRequire
              )
                return;
              if (
                isCommonJsImporter(importer) &&
                !isReactSingleton &&
                !isReactDomRequire &&
                !isConsumeOnlySelfReference
              )
                return;
              if (resolveOptions?.kind !== 'entry-point') addUsedShares(source, options);
              addBundledPackage(importer, options);
              if (isReactRequire || isReactDomRequire || isConsumeOnlyRequire) {
                writeSharedModules(source, shareItem);
                return { id: `module-federation:optimized-require-${source}` };
              }
              const loadSharePath = getLoadShareModulePath(source, options);
              writeSharedModules(source, shareItem);
              return { id: loadSharePath, external: true };
            },
          });
        } else {
          optimizeDeps.esbuildOptions ??= {};
          optimizeDeps.esbuildOptions.plugins ??= [];
          optimizeDeps.esbuildOptions.plugins.push({
            name: 'module-federation:optimize-shared-proxy',
            setup(build) {
              build.onStart(() => {
                preparedShares.clear();
              });
              build.onResolve(
                { filter: createViteEncodedIdPrefixRegExp('virtual:mf:') },
                (args) => ({
                  path: args.path,
                  external: true,
                })
              );
              build.onResolve({ filter: /.*/ }, (args) => {
                if (args.kind === 'entry-point') return;
                if (!args.importer || args.namespace === 'mf-shared') return;
                if (isSharedResolverInternalImporter(args.importer)) return;
                const key = findSharedKey(args.path, shared);
                if (!key || isAssetLikeImport(args.path)) return;
                const importerPackage = getSharedPackageFromFile(args.importer, shared, root);
                if (
                  importerPackage === getPackageName(args.path) &&
                  !isReactDomSelfReference(args.path, args.importer) &&
                  keepsOwnPackageEdge(args.path, args.importer, key, shared, root)
                )
                  return;
                if (importerPackage && isSharedDependency(key, importerPackage)) return;
                addUsedShares(args.path, options);
                addBundledPackage(args.importer, options);
                if (args.kind === 'import-statement' || args.kind === 'dynamic-import') {
                  const shareItem = shared[key];
                  const loadSharePath = getLoadShareModulePath(args.path, options);
                  writeSharedModules(args.path, shareItem);
                  return { path: loadSharePath, external: true };
                }
                return { path: args.path, namespace: 'mf-shared' };
              });
              build.onLoad({ filter: /.*/, namespace: 'mf-shared' }, (args) => {
                const key = findSharedKey(args.path, shared);
                if (!key) return;
                const shareItem = shared[key];
                const loadSharePath = getLoadShareModulePath(args.path, options);
                writeSharedModules(args.path, shareItem);
                return {
                  loader: 'js',
                  resolveDir: root,
                  contents: `import * as __mfShared from ${JSON.stringify(loadSharePath)};
export * from ${JSON.stringify(loadSharePath)};
export default __mfShared.default ?? __mfShared;`,
                };
              });
            },
          });
        }
      }

      const generatedEntries = collectLinkedSharedEntries(shared, root, options.exposes);
      if (generatedEntries.length > 0) {
        config.optimizeDeps ??= {};
        const outDir = config.build?.outDir ?? 'dist';
        const { entries } = config.optimizeDeps;
        // include/exclude are left to Vite: since 5.1 its optimizer config hash
        // dedupes and sorts them itself.
        config.optimizeDeps.entries = [
          ...new Set([
            ...(entries === undefined
              ? [
                  '**/*.html',
                  '!**/node_modules/**',
                  `!**/${outDir.replace(/\\/g, '/')}/**`,
                  '!**/__tests__/**',
                  '!**/coverage/**',
                ]
              : typeof entries === 'string'
                ? [entries]
                : entries),
            ...generatedEntries,
          ]),
        ];
      }
    },
  };
}
