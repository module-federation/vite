/**
 * Supports the environments that Vite bundles in dev: the client with `experimental.bundledDev`, a
 * server with `isBundled`.
 *
 * - `module-federation-bundled-dev` bundles the whole client up front, instead of compiling modules
 *   when they are first requested.
 * - `module-federation-bundled-dev-server-shares` lets Node load the shares of a server, as in
 *   builds.
 * - `module-federation-bundled-dev-remote` serves the files of a remote that a host requests, always
 *   from the latest bundle, and keeps the dev runtimes of host and remotes apart.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { createFilter } from 'vite';
import { resolveHashPlaceholderFileName } from '../utils/buildPaths';
import { sha256 } from '../utils/hash';
import { createModuleFederationError, mfWarn } from '../utils/logger';
import {
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { getPackageName, getPackageNameFromNodeModulePath } from '../utils/packageUtils';
import { isDevFileRequest, stripQueryAndHash } from '../utils/pathNormalization';
import type { DevServer, VitePlugin } from '../utils/viteTypes';
import { bundledDevOnly } from '../virtualModules/targetEnvironment';
import {
  getCachedLoadSharePkg,
  getCachedPreBuildPkg,
} from '../virtualModules/virtualShared_preBuild';
import { HTML_PREAMBLE_SCRIPTS_CHUNK } from './pluginFederationChunks';
import { getManifestFileNames } from './pluginMFManifest';

export const BUNDLED_DEV_CLIENT = 'bundledDevClient.mjs';
const ROLLDOWN_RUNTIME_GLOBAL = '__rolldown_runtime__';

interface BundledDev {
  lastBuildError: Error | null;
  waitForInitialBuildFinish(): Promise<void>;
  prepareOutputForPageLoad(): Promise<unknown>;
}

export function getBundledDev(
  server: Pick<DevServer, 'environments'>,
  environment = 'client'
): BundledDev {
  const { bundledDev } = server.environments![environment] as unknown as { bundledDev: BundledDev };
  return bundledDev;
}

/**
 * Rolldown's dev runtime lives on `globalThis.__rolldown_runtime__`, and its
 * module registry is keyed by cwd-relative ids (`src/App.jsx`). A bundledDev
 * remote loaded into a bundledDev host would share the host's runtime, so the
 * remote's modules, hot contexts and HMR factories would collide with the
 * host's. Give each remote its own same-length global (sourcemaps stay valid)
 * in every chunk and HMR patch it serves.
 */
function renameBundledDevRuntime(
  req: { url?: string },
  res: { end: (...args: any[]) => unknown },
  remoteName: string
) {
  if (!req.url || !/\.m?js$/.test(stripQueryAndHash(req.url))) return;
  const hash = sha256(remoteName);
  const runtimeGlobal = `__mf_rt_${hash.slice(0, ROLLDOWN_RUNTIME_GLOBAL.length - 10)}__`;
  const end = res.end;
  res.end = function (this: unknown, chunk?: unknown, ...args: unknown[]) {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) {
      const code = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (code.includes(ROLLDOWN_RUNTIME_GLOBAL)) {
        chunk = code.replace(/\b__rolldown_runtime__\b/g, runtimeGlobal);
      }
    }
    return end.call(this, chunk, ...args);
  };
}

async function getFreshOutput(server: DevServer) {
  const bundledDev = getBundledDev(server);
  await bundledDev.waitForInitialBuildFinish();
  await bundledDev.prepareOutputForPageLoad();
  return bundledDev;
}

function warnAboutUnsupportedOptions(
  { shared }: NormalizedModuleFederationOptions,
  chunkImportMap: unknown
) {
  if (chunkImportMap) {
    mfWarn('`build.chunkImportMap` has no effect in `experimental.bundledDev`, only in builds.');
  }
  const treeShaken = Object.keys(shared).filter((key) => shared[key].shareConfig.treeShaking);
  if (treeShaken.length) {
    mfWarn(
      '`treeShaking` has no effect in `experimental.bundledDev`, only in builds. ' +
        `These shares are served with all their exports: ${treeShaken.join(', ')}.`
    );
  }
}

const pluginClient = (options: NormalizedModuleFederationOptions): VitePlugin => ({
  name: 'module-federation-bundled-dev',
  ...bundledDevOnly,
  // Under `experimental.bundledDev` the host bootstrap reaches the app entry
  // through a dynamic import, so Rolldown lazy-compiles it. Lazy compilation
  // registers every module as a synchronous factory, which turns any
  // top-level await in the entry graph into a SyntaxError (#1386). Bundle the
  // dev graph eagerly instead, as pure Vite does for the entry.
  configEnvironment(name, config) {
    if (name !== 'client') return;
    warnAboutUnsupportedOptions(options, config.build?.chunkImportMap);

    const rolldownOptions = ((config.build ??= {}).rolldownOptions ??= {});
    const devMode = ((rolldownOptions.experimental ??= {}).devMode ??= {});
    if (typeof devMode === 'object') devMode.lazy ??= false;
  },
  generateBundle: {
    // After the entry script was replaced by the bootstrap.
    order: 'post',
    handler(_outputOptions, bundle) {
      const { base, root } = this.environment!.config;
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.name.startsWith(HTML_PREAMBLE_SCRIPTS_CHUNK)) continue;
        const page = bundle[path.posix.relative(root, stripQueryAndHash(chunk.moduleIds[0]))];
        if (page?.type !== 'asset') continue;
        // The bootstrap loads shares and remotes, such as react-dom, before the entry with these
        // scripts. Fast Refresh only works when its preamble runs first.
        const client = `<script type="module" src="${base}${BUNDLED_DEV_CLIENT}"></script>`;
        page.source = page.source
          .toString()
          .replace(
            client,
            `$&\n<script type="module" crossorigin src="${base}${chunk.fileName}"></script>`
          );
      }
    },
  },
});

const pluginServerShares: VitePlugin = {
  name: 'module-federation-bundled-dev-server-shares',
  enforce: 'pre',
  apply: 'serve',
  applyToEnvironment: ({ config }) => config.isBundled && config.consumer === 'server',
  async resolveId(source, importer, options) {
    const share = importer && (getCachedPreBuildPkg(importer) ?? getCachedLoadSharePkg(importer));
    if (!share || !this.environment) return;

    const { noExternal } = this.environment.config.resolve;
    const pkg = getPackageName(share);
    if (noExternal === true || !createFilter(undefined, noExternal, { resolve: false })(pkg))
      return;

    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
    // Vite bundles packages into a server in dev, but remotes get the copy that Node loads.
    if (resolved && getPackageNameFromNodeModulePath(resolved.id) === pkg) {
      return { id: share, external: true };
    }
  },
};

function pluginRemote(options: NormalizedModuleFederationOptions): VitePlugin {
  const remoteEntryFile = resolveHashPlaceholderFileName(options.filename);
  const publicFiles = [...getManifestFileNames(options.manifest), options.varFilename].filter(
    (file): file is string => !!file
  );
  let base = '/';
  let root: string;

  return {
    name: 'module-federation-bundled-dev-remote',
    ...bundledDevOnly,
    configResolved(config) {
      base = config.base;
      root = config.root;
    },
    options(inputOptions) {
      const { input } = inputOptions;
      if (typeof input !== 'string' || existsSync(path.resolve(root, input))) return;
      return { ...inputOptions, input: [] };
    },
    configureServer(server) {
      // Vite only watches the root itself where it does not bundle. `dev.remoteHmr`, type
      // generation and the modules of an SSR environment depend on that watcher.
      server.watcher.add(root);
      server.middlewares.use((req, res, next) => {
        renameBundledDevRuntime(req, res, options.name);

        const isRequested = (file: string) => isDevFileRequest(req.url, base, file);
        const isPublicFile = publicFiles.some(isRequested);
        if (!isPublicFile && !isRequested(remoteEntryFile)) return next();

        if (isPublicFile) res.setHeader('Access-Control-Allow-Origin', '*');
        // Vite bug workaround: bundled dev only refreshes stale output for HTML requests, and
        // answers a request for a missing file with the HTML fallback and status 200. A host
        // requests these files directly, so it would keep old code or parse HTML as JavaScript.
        getFreshOutput(server).then(({ lastBuildError }) => {
          if (!lastBuildError) return next();
          res.statusCode = 500;
          res.end(
            createModuleFederationError(
              `Bundling "${options.name}" failed: ${lastBuildError.message}`
            ).message
          );
        }, next);
      });
    },
    generateBundle(_outputOptions, bundle) {
      // Vite defines the dev runtime in its HTML-injected client instead of a
      // chunk; a host page never loads the remote's HTML.
      const importRuntime = `import ${JSON.stringify(base + BUNDLED_DEV_CLIENT)};`;
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk' && output.code.includes(ROLLDOWN_RUNTIME_GLOBAL))
          output.code = importRuntime + output.code;
      }
    },
  };
}

export default function pluginBundledDev(options: NormalizedModuleFederationOptions): VitePlugin[] {
  return [
    pluginClient(options),
    pluginServerShares,
    ...(isRemoteContainer(options) ? [pluginRemote(options)] : []),
  ];
}
