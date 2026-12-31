/**
 * Remote side of `experiments.hostProvidesAllShared`. The remote ships only its own code:
 *
 * - one fixed-name, signature-preserving entry per expose (`./Button` → `Button.js`), so
 *   the host can map `<remote>/Button` to a stable URL;
 * - every shared key, and every configured remote, stays an external bare import that the
 *   host's import map resolves at runtime;
 * - a standard `mf-manifest.json` without `remoteEntry`, listing each expose's entry file.
 */
import * as path from 'node:path';
import type { Rollup } from 'vite';
import packageJson from '../../package.json' with { type: 'json' };
import { collectCssAssets } from '../utils/cssModuleHelpers';
import { markNotCacheable } from '../utils/persistentCache';
import {
  exposeEntryName,
  type HostProvidesAllSharedManifest,
  isRemoteSpecifier,
  sharedKeyOwning,
} from '../utils/hostProvidesAllShared';
import { mfWarn } from '../utils/logger';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { getBuildVersion, resolveTypesMeta } from './pluginMFManifest';
import type { VitePlugin } from '../utils/viteTypes';

/** CSS of a chunk and its static imports, dependencies first as in Vite's own HTML links. */
function collectChunkCss(
  bundle: Rollup.OutputBundle,
  fileName: string,
  seen = new Set<string>()
): string[] {
  const chunk = bundle[fileName];
  if (seen.has(fileName) || chunk?.type !== 'chunk') return [];
  seen.add(fileName);
  return [
    ...chunk.imports.flatMap((imported) => collectChunkCss(bundle, imported, seen)),
    ...(chunk.viteMetadata?.importedCss ?? []),
  ];
}

/** Adds stylesheet links when an expose entry runs, skipping the ones another expose added. */
function cssLinksCode(fileName: string, css: string[]): string {
  const urls = css.map((file) => path.posix.relative(path.posix.dirname(fileName), file));
  return `
if (typeof document !== "undefined") ${JSON.stringify(urls)}.forEach((url) => {
  const { href } = new URL(url, import.meta.url);
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((link) => link.href === href)) return;
  document.head.appendChild(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
});
`;
}

export function pluginHostProvidesAllSharedRemote(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const sharedKeys = Object.keys(options.shared);
  const remoteKeys = Object.keys(options.remotes);
  const isExternal = (id: string) => sharedKeys.includes(id) || isRemoteSpecifier(id, remoteKeys);
  const unsharedSubpaths = new Map<string, string>();
  let publicPath = '/';
  let root = process.cwd();
  let cssCodeSplit = true;

  return {
    name: 'module-federation:host-provides-all-shared-remote',
    enforce: 'pre',
    apply: 'build',
    config(config) {
      const root = path.resolve(config.root ?? process.cwd());
      const input = Object.fromEntries(
        Object.entries(options.exposes).map(([key, expose]) => [
          exposeEntryName(key),
          path.resolve(root, expose.import),
        ])
      );
      return {
        build: {
          rollupOptions: {
            input,
            external: isExternal,
            preserveEntrySignatures: 'strict',
            output: {
              entryFileNames: '[name].js',
              chunkFileNames: 'assets/[name]-[hash].js',
            },
          },
        },
      };
    },
    configEnvironment(_name, config) {
      if (!config.build?.chunkImportMap) return;
      mfWarn(
        '`build.chunkImportMap` is ignored in a remote built with `experiments.hostProvidesAllShared`: ' +
          'the host loads its exposes directly, before the import map of the remote could be added.'
      );
      return { build: { chunkImportMap: false } };
    },
    configResolved(config) {
      // `auto` is a valid manifest value: the host infers it from the manifest URL.
      publicPath = options.publicPath ?? config.base;
      root = config.root;
      cssCodeSplit = config.build.cssCodeSplit;
    },
    buildStart() {
      unsharedSubpaths.clear();
    },
    resolveId: {
      cache: true,
      handler(id, importer) {
        if (importer && !isExternal(id) && sharedKeyOwning(id, sharedKeys)) {
          unsharedSubpaths.set(id, importer);
          markNotCacheable(this);
        }
        return null;
      },
    },
    buildEnd() {
      for (const [id, importer] of unsharedSubpaths) {
        this.warn(
          `"${id}" (imported by ${importer}) is a subpath of a shared package but is not ` +
            'shared itself, so a private copy is bundled into this remote. Add it to `shared`.'
        );
      }
    },
    // Post: Vite moves the CSS of CSS-only chunks to their importers in its own generateBundle.
    generateBundle: {
      order: 'post',
      handler(_outputOptions, bundle) {
        const { name } = options;
        const exposes: HostProvidesAllSharedManifest['exposes'] = [];
        for (const key of Object.keys(options.exposes)) {
          const entryName = exposeEntryName(key);
          const chunk = Object.values(bundle).find(
            (item) => item.type === 'chunk' && item.isEntry && item.name === entryName
          );
          if (chunk?.type !== 'chunk') continue;
          let css: string[] = [];
          if (options.exposes[key].cssInjection !== 'manual') {
            // Without code splitting, Vite links its single stylesheet to no chunk.
            css = cssCodeSplit
              ? [...new Set(collectChunkCss(bundle, chunk.fileName))]
              : [...collectCssAssets(bundle)];
          }
          if (css.length) {
            // At the end, so that the source map stays valid. Rolldown already added its comment.
            chunk.code = chunk.code.replace(
              /(\n\/\/# sourceMappingURL=.*\s*)?$/,
              (comment) => cssLinksCode(chunk.fileName, css) + comment
            );
          }
          exposes.push({
            id: `${name}:${entryName}`,
            name: entryName,
            path: key,
            assets: {
              js: { sync: [chunk.fileName], async: [] },
              css: { sync: css, async: [] },
            },
          });
        }
        const manifest = {
          id: name,
          name,
          metaData: {
            name,
            type: 'app',
            buildInfo: { buildVersion: getBuildVersion(root), buildName: name },
            globalName: name,
            pluginVersion: packageJson.version,
            publicPath,
            types: resolveTypesMeta(options.dts),
          },
          shared: [],
          remotes: [],
          exposes,
        } satisfies HostProvidesAllSharedManifest;
        this.emitFile({
          type: 'asset',
          fileName:
            (typeof options.manifest === 'object' && options.manifest.fileName) ||
            'mf-manifest.json',
          source: `${JSON.stringify(manifest, null, 2)}\n`,
        });
      },
    },
  };
}
