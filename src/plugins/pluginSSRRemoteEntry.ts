import * as fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as path from 'node:path';
import { version as viteVersion } from 'vite';
import type { EnvironmentOptions, Plugin, ResolvedConfig } from 'vite';
import {
  isRemoteContainer,
  hasRemotes,
  NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { resolveExposeImport } from '../utils/buildPaths';
import { getIsRolldown, isNuxtProjectRoot } from '../utils/packageUtils';
import { getReactIslandExposes } from '../utils/reactIsland';
import {
  getBasePath,
  isNuxtClientBase,
  stripQueryAndHash,
  stripViteFsPrefix,
  toRelativeImport,
  VITE_FS_PREFIX,
} from '../utils/pathNormalization';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { createModuleFederationError, mfWarn } from '../utils/logger';
import { getPluginEnvironmentName, isDedicatedSsrEnvironment } from '../utils/remoteConsumerTarget';
import { decodeViteId } from '../utils/VirtualModule';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import { getHostAutoInitPath } from '../virtualModules/virtualRemoteEntry';
import { generateExposesSSR, getVirtualExposesSSRId } from '../virtualModules/virtualExposesSSR';
import {
  generateRemoteEntrySSR,
  getRemoteEntrySSRId,
  getSsrExposesFileName,
  getSsrHostInitId,
  getSsrRemoteEntryFileName,
} from '../virtualModules/virtualRemoteEntrySSR';

// `rolldownOptions` is Vite 8's name for `rollupOptions`; both may be present.
type BuildInputOptions = NonNullable<EnvironmentOptions['build']> & {
  rolldownOptions?: { input?: unknown };
  rollupOptions?: { input?: unknown };
};

const MAX_RUNNER_BODY_BYTES = 1024 * 1024;
const MAX_RUNNER_START_OFFSET = 1024 * 1024;
const ALLOWED_RUNNER_INVOKE_NAMES = new Set(['fetchModule', 'getBuiltins']);

type RunnerInvokePayload = {
  type: 'custom';
  event: 'vite:invoke';
  data: { name: 'fetchModule' | 'getBuiltins'; data: unknown[] };
};

type RunnerValidationConfig = {
  root: string;
  server?: {
    fs?: {
      allow?: string[];
    };
  };
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSafeRunnerFetchModuleOptions(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const allowedKeys = new Set(['cached', 'startOffset', 'inlineSourceMap']);
  for (const [key, option] of Object.entries(value)) {
    if (!allowedKeys.has(key)) return false;
    if (key === 'startOffset') {
      if (
        typeof option !== 'number' ||
        !Number.isSafeInteger(option) ||
        option < 0 ||
        option > MAX_RUNNER_START_OFFSET
      ) {
        return false;
      }
    } else if (typeof option !== 'boolean') {
      return false;
    }
  }
  return true;
}

function decodeRunnerFilePath(filePath: string): string | undefined {
  try {
    return decodeURIComponent(filePath);
  } catch {
    return undefined;
  }
}

function hasRelativeTraversal(id: string): boolean {
  return id.split(/[\\/]+/).includes('..');
}

function getRealPathIfExists(filePath: string): string | undefined {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return undefined;
  }
}

function isCanonicalPathWithinDirectory(filePath: string, directory: string): boolean {
  const realFilePath = getRealPathIfExists(filePath) ?? path.resolve(filePath);
  const realDirectory = getRealPathIfExists(directory) ?? path.resolve(directory);
  const relative = path.relative(realDirectory, realFilePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function getRunnerAllowedDirectories(config: RunnerValidationConfig): string[] {
  return [config.root, ...(config.server?.fs?.allow ?? [])].map((directory) =>
    path.resolve(directory)
  );
}

function isPathWithinAllowedDirectories(filePath: string, allowedDirectories: string[]): boolean {
  return allowedDirectories.some((directory) =>
    isCanonicalPathWithinDirectory(filePath, directory)
  );
}

function isSafeRunnerFetchModuleId(id: unknown, config: RunnerValidationConfig): boolean {
  if (typeof id !== 'string' || !id) return false;

  const rawDecoded = decodeViteId(id);
  const decoded = rawDecoded.replace(/^\0+/, '');
  if (!decoded || decoded.startsWith('virtual:')) return !!decoded;
  if (decoded.startsWith('file://')) {
    try {
      const filePath = decodeURIComponent(new URL(decoded).pathname);
      return (
        path.isAbsolute(filePath) &&
        isPathWithinAllowedDirectories(filePath, getRunnerAllowedDirectories(config))
      );
    } catch {
      return false;
    }
  }
  if (/^(?:https?|data|blob|javascript):/i.test(decoded) || decoded.startsWith('//')) return false;

  const rawCleanId = stripQueryAndHash(decoded);
  const cleanId = decodeRunnerFilePath(rawCleanId);
  if (!cleanId || hasRelativeTraversal(cleanId)) return false;

  const allowedDirectories = getRunnerAllowedDirectories(config);
  if (cleanId.startsWith(VITE_FS_PREFIX)) {
    const fsPath = stripViteFsPrefix(cleanId);
    return path.isAbsolute(fsPath) && isPathWithinAllowedDirectories(fsPath, allowedDirectories);
  }
  if (path.isAbsolute(cleanId)) {
    if (isPathWithinAllowedDirectories(cleanId, allowedDirectories)) return true;
    return !fs.existsSync(cleanId);
  }
  return true;
}

function isRunnerInvokePayload(
  payload: unknown,
  config: RunnerValidationConfig
): payload is RunnerInvokePayload {
  if (!payload || typeof payload !== 'object') return false;
  if (
    (payload as { type?: unknown }).type !== 'custom' ||
    (payload as { event?: unknown }).event !== 'vite:invoke'
  ) {
    return false;
  }
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return false;
  const name = (data as { name?: unknown }).name;
  const args = (data as { data?: unknown }).data;
  if (typeof name !== 'string' || !ALLOWED_RUNNER_INVOKE_NAMES.has(name) || !Array.isArray(args)) {
    return false;
  }
  if (name === 'getBuiltins') return args.length === 0;
  if (args.length < 1 || args.length > 3) return false;
  const [id, importer, opts] = args;
  return (
    isSafeRunnerFetchModuleId(id, config) &&
    (importer === undefined || importer === null || isSafeRunnerFetchModuleId(importer, config)) &&
    (opts === undefined || isSafeRunnerFetchModuleOptions(opts))
  );
}

function readBoundedRunnerBody(
  req: IncomingMessage,
  res: ServerResponse
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;

    const fail = (statusCode: number, message: string) => {
      if (done) return;
      done = true;
      res.statusCode = statusCode;
      res.end(message);
      resolve(undefined);
    };

    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_RUNNER_BODY_BYTES) return fail(413, 'Payload too large');
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', () => fail(400, 'Bad request'));
  });
}

/**
 * Emits a Node-compatible SSR remote entry alongside the browser entry.
 *
 * Format strategy:
 *  - Emit a dedicated ESM SSR entry alongside the browser entry.
 *  - Keep the SSR entry out of the browser remote graph for Rollup builds by
 *    emitting it as a generated asset.
 *
 * In both cases shared packages (react, react-dom, etc.) are marked as external
 * so Node resolves them through its own module cache, guaranteeing the singleton
 * is shared with react-dom/server.
 */
export function pluginSSRRemoteEntry(options: NormalizedModuleFederationOptions): Plugin[] {
  const remoteEntrySSRId = getRemoteEntrySSRId(options);
  const ssrHostInitId = getSsrHostInitId(options);
  let hostInitChunkRef: string | undefined;
  const virtualExposesSSRId = getVirtualExposesSSRId(options);
  let cachedSsrRemoteEntrySource: string | undefined;
  const ssrOutputFilename = getSsrRemoteEntryFileName(options);
  const ssrExposesFileName = getSsrExposesFileName(options.filename);
  let ssrOutputFiles = new Set<string>();
  let ssrOutputDir = '';
  let clientOutputDir = '';
  // `ssrEnvironment` moves the published SSR entry graph out of the app's
  // `ssr` environment into one that only builds that graph, so frameworks can
  // compile it as public code (e.g. server functions as RPC callers).
  const dedicatedEnvironment = isRemoteContainer(options) ? options.ssrEnvironment : undefined;
  const ssrEnvironmentName = dedicatedEnvironment ?? 'ssr';

  // MF internal packages must be external for the SSR entry (Node resolves
  // them via its module cache) but must NOT be global externals — they need
  // to be bundled inline in the browser remote entry to avoid bare-specifier
  // errors (browsers cannot resolve "@module-federation/runtime" etc.).
  const mfRuntimePackages = [
    '@module-federation/runtime',
    '@module-federation/runtime-core',
    '@module-federation/sdk',
  ];
  const ssrOnlyExternals = [...mfRuntimePackages, ...(options.ssrExternals ?? [])];
  const ssrOnlyExternalPattern = new RegExp(
    `^(${ssrOnlyExternals.map((e) => e.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|')})(\\/.*)?$`
  );
  // Vite's `noExternal` (ssr or environments.ssr.resolve) opts an MF runtime
  // package back into the SSR bundle, so hosts without Node access to these
  // packages (e.g. the SDK's reference loader) can consume a self-contained
  // SSR entry. Explicit `ssrExternals` always stay external.
  let noExternal: string | RegExp | (string | RegExp)[] | true | undefined;
  const isNoExternal = (id: string) => {
    const pkg = ssrOnlyExternalPattern.exec(id)?.[1] ?? id;
    if (!noExternal || !mfRuntimePackages.includes(pkg)) return false;
    if (noExternal === true) return true;
    return (Array.isArray(noExternal) ? noExternal : [noExternal]).some((rule) =>
      typeof rule === 'string' ? rule === pkg : rule.test(pkg)
    );
  };

  // Tracks every module ID that belongs to the SSR entry's module graph.
  // Populated in resolveId as we walk the graph so transitive deps are covered.
  const ssrModuleIds = new Set<string>([remoteEntrySSRId, virtualExposesSSRId]);

  // Maps resolved absolute paths → the bare package name they came from.
  // Vite's internal alias plugin rewrites bare MF specifiers to abs paths
  // before any user plugin's resolveId fires — so we intercept by abs path
  // and re-externalise using the original bare package name (so Node can
  // resolve it from its own module cache at runtime).
  const resolvedAbsToPackage = new Map<string, string>();
  let isServe = false;
  let viteConfig: ResolvedConfig | undefined;
  let isNuxtProject = false;
  let reactIslandExposes: ReadonlySet<string> = new Set();
  let ssrEnvironmentOptions: EnvironmentOptions | undefined;
  let hasDedicatedOutDir = false;
  let hasDedicatedInput = false;
  let clientOutDir: string | undefined;
  let warnedNoBuilder = false;
  let projectRoot = process.cwd();

  const isSsrRemoteEntryBuild = (environment?: { name?: string; config?: ResolvedConfig }) => {
    const environmentName = environment?.name;
    // Never fall back to the legacy `build.ssr` build: it is the app's private server bundle.
    if (dedicatedEnvironment) return environmentName === dedicatedEnvironment;
    const hasSsrEnvironment = Boolean(viteConfig?.environments?.ssr);
    const isLegacySsrBuild = Boolean(environment?.config?.build?.ssr ?? viteConfig?.build?.ssr);

    return (
      isRemoteContainer(options) &&
      !(
        (hasSsrEnvironment && environmentName !== 'ssr') ||
        (!hasSsrEnvironment && !isLegacySsrBuild)
      )
    );
  };

  // The shared plugin instance may serve multiple build environments and Rollup
  // outputs. Reuse the stable base source across those outputs; Nuxt-specific
  // rewrites are intentionally applied to a local copy in generateBundle.
  const getSsrRemoteEntrySource = () => {
    if (cachedSsrRemoteEntrySource === undefined) {
      cachedSsrRemoteEntrySource = generateRemoteEntrySSR(options);
    }
    return cachedSsrRemoteEntrySource;
  };

  const findNuxtExposesChunk = (
    bundle: Record<string, { type: string; fileName: string; code?: string }>
  ) => {
    const exposeKeys = Object.keys(options.exposes);
    if (exposeKeys.length === 0) return;

    return Object.values(bundle).find((file) => {
      if (
        file.type !== 'chunk' ||
        !file.fileName.startsWith('_nuxt/') ||
        !file.fileName.endsWith('.js')
      ) {
        return false;
      }
      const code = file.code || '';
      return exposeKeys.every((key) => code.includes(JSON.stringify(key)));
    })?.fileName;
  };

  // Nuxt bundles the exposes into its own server chunk and serves the SSR entry
  // under its client base.
  const isNuxtLike = () => isNuxtProject || isNuxtClientBase(getBasePath(viteConfig?.base));

  const findEmittedExposesChunk = (
    bundle: Record<string, { type: string; fileName: string; facadeModuleId?: string | null }>
  ) =>
    Object.values(bundle).find(
      (file) => file.type === 'chunk' && file.facadeModuleId === virtualExposesSSRId
    )?.fileName;

  return [
    {
      name: 'mf:ssr-remote-entry:pre',
      enforce: 'pre',
      // Intentionally no `apply: 'build'` — resolveId/load must also run in
      // serve so Vite's dev server can respond to virtual SSR module requests
      // from ssrEntryLoader.
      applyToEnvironment(environment) {
        return isServe || isSsrRemoteEntryBuild(environment);
      },

      configResolved(config) {
        isServe = config.command === 'serve';
        noExternal =
          config.environments?.[ssrEnvironmentName]?.resolve?.noExternal ??
          (config.ssr as { noExternal?: typeof noExternal } | undefined)?.noExternal;
        // Build a map of alias target abs-path → bare package name for each
        // SSR-only external. This lets resolveId intercept the post-alias path.
        for (const pkg of ssrOnlyExternals) {
          if (isNoExternal(pkg)) continue;
          const aliasEntry = (
            config.resolve?.alias as { find: unknown; replacement: string }[] | undefined
          )?.find((a) => a.find === pkg || (a.find instanceof RegExp && a.find.test(pkg)));
          if (aliasEntry?.replacement) {
            resolvedAbsToPackage.set(aliasEntry.replacement, pkg);
          }
        }
      },

      resolveId(id, importer) {
        // Register virtual SSR module IDs so they resolve to themselves.
        if (id === remoteEntrySSRId || id.startsWith(remoteEntrySSRId)) return id;
        if (id === virtualExposesSSRId || id.startsWith(virtualExposesSSRId)) return id;
        if (importer === virtualExposesSSRId && id.startsWith('.')) {
          return this.resolve(resolveExposeImport(id, viteConfig?.root), undefined, {
            skipSelf: true,
          });
        }
        // Not shared during build, so this is the instance that builds the current environment.
        if (id === ssrHostInitId) {
          return this.resolve(getHostAutoInitPath(options), importer, { skipSelf: true });
        }

        if (!importer || !ssrModuleIds.has(importer)) return;

        // Bare specifier match — fires when the alias hasn't run yet
        // (e.g. for runtime-core, sdk which aren't aliased by Vite internals).
        if (ssrOnlyExternalPattern.test(id) && !isNoExternal(id)) {
          return { id, external: true };
        }

        // Abs-path match — fires when Vite's alias already resolved a bare
        // specifier (e.g. @module-federation/runtime → /abs/.../dist/index.js).
        // Re-externalise using the original package name so Node can resolve it.
        const pkg = resolvedAbsToPackage.get(id);
        if (pkg) {
          return { id: pkg, external: true };
        }

        // Track other SSR imports so their transitive deps are also scoped.
        // Skip bare specifiers — they're either SSR externals (handled above)
        // or shared packages that should not be followed into the SSR graph.
        if (id.startsWith('.') || id.startsWith('/') || id.startsWith('file:')) {
          return this.resolve(id, importer, { skipSelf: true }).then((resolved) => {
            if (resolved) ssrModuleIds.add(resolved.id);
            return resolved;
          });
        }
      },
    },
    {
      name: 'mf:ssr-remote-entry',
      // The post-build publisher consumes the SSR environment's generated
      // bundle graph, so Vite 8 must use this same plugin instance for every
      // build environment and the top-level buildApp hook.
      sharedDuringBuild: true,
      // No `apply: 'build'` — resolveId/load must run in serve too.
      // buildStart and generateBundle are guarded internally.

      config(config, { command }) {
        if (!dedicatedEnvironment || command !== 'build') return;
        // Return defaults instead of mutating: Vite resolves the config again
        // for each environment, and user and framework settings must win.
        projectRoot = path.resolve(config.root ?? process.cwd());
        const userEnvironment = config.environments?.[dedicatedEnvironment];
        const build = userEnvironment?.build as BuildInputOptions | undefined;
        hasDedicatedOutDir = build?.outDir !== undefined;
        hasDedicatedInput =
          build?.rollupOptions?.input !== undefined || build?.rolldownOptions?.input !== undefined;
        return {
          environments: {
            [dedicatedEnvironment]: {
              ...(userEnvironment?.consumer ? {} : { consumer: 'server' as const }),
              // Turns an inherited string `input` (often `index.html`, which a
              // server build rejects) into an array; `options` then drops it.
              ...(hasDedicatedInput ? {} : { build: { rollupOptions: { input: [] } } }),
            },
          },
        };
      },

      configEnvironment(name, environment) {
        if (!dedicatedEnvironment) return;
        if (name === 'client') {
          clientOutDir = environment.build?.outDir;
          return;
        }
        if (name === 'ssr') {
          ssrEnvironmentOptions = environment;
          return;
        }
        if (name !== dedicatedEnvironment) return;
        const overrides: EnvironmentOptions = {};
        // Every environment inherits the top-level `build.outDir`, usually the
        // client output, which this build would empty. Default to a sibling of
        // the app's server output (`dist/server` → `dist/<name>`), or a
        // subdirectory when the app writes everything to one directory.
        if (!hasDedicatedOutDir) {
          const ssrOutDir =
            ssrEnvironmentOptions?.build?.outDir ?? environment.build?.outDir ?? 'dist';
          const parent = path.dirname(ssrOutDir);
          const directory = path.resolve(projectRoot, parent) === projectRoot ? ssrOutDir : parent;
          // e.g. `ssrEnvironment: 'server'` next to `dist/server`: never reuse,
          // and so empty, an output the app writes.
          const appOutDirs = [ssrOutDir, clientOutDir ?? 'dist'].map((dir) =>
            path.resolve(projectRoot, dir)
          );
          let outDir = path.join(directory, dedicatedEnvironment);
          if (appOutDirs.includes(path.resolve(projectRoot, outDir))) {
            outDir = path.join(directory, `mf-${dedicatedEnvironment}`);
          }
          overrides.build = { outDir };
        }
        // Resolve the published graph like the app's server bundle, which the
        // remote's SSR consumers already rely on (externals, conditions).
        const ssrResolve = ssrEnvironmentOptions?.resolve;
        if (ssrResolve) {
          const resolve = environment.resolve ?? {};
          overrides.resolve = {
            ...(resolve.conditions ? {} : { conditions: ssrResolve.conditions }),
            ...(resolve.externalConditions
              ? {}
              : { externalConditions: ssrResolve.externalConditions }),
            ...(resolve.external ? {} : { external: ssrResolve.external }),
            ...(resolve.noExternal ? {} : { noExternal: ssrResolve.noExternal }),
          };
        }
        return overrides;
      },

      options(inputOptions) {
        // Top-level `build` inputs reach every environment, merged into ours.
        // The SSR remote entry, emitted in buildStart, is this build's only entry.
        if (hasDedicatedInput || !isDedicatedSsrEnvironment(this, options)) return;
        return { ...inputOptions, input: [] };
      },

      configResolved(config) {
        viteConfig = config;
        isNuxtProject = isNuxtProjectRoot(config.root);
        reactIslandExposes = getReactIslandExposes(options, config.root);
        // Plugin `buildApp` hooks, which build this environment, exist since Vite 7.
        if (dedicatedEnvironment && config.command === 'build') {
          if (parseInt(viteVersion, 10) < 7) {
            throw createModuleFederationError(
              `ssrEnvironment "${dedicatedEnvironment}" needs Vite 7 or later.`
            );
          }
          if (!config.environments?.[dedicatedEnvironment]) {
            throw createModuleFederationError(
              `ssrEnvironment "${dedicatedEnvironment}" was not created as a Vite environment.`
            );
          }
        }
        // Without the app builder only `client` (or `ssr` with --ssr) is built.
        if (
          dedicatedEnvironment &&
          config.command === 'build' &&
          !config.builder &&
          !warnedNoBuilder
        ) {
          warnedNoBuilder = true;
          mfWarn(
            `ssrEnvironment "${dedicatedEnvironment}" is only built by Vite's app builder ` +
              `(\`builder\` config or \`vite build --app\`); this build emits no SSR remote entry.`
          );
        }
      },

      buildApp: {
        // After the configured `builder.buildApp` (e.g. a framework's), so the
        // published SSR entry is built once the app's own environments exist.
        order: 'post',
        async handler(builder) {
          const environment = dedicatedEnvironment && builder.environments[dedicatedEnvironment];
          if (!environment || environment.isBuilt) return;
          const environments = Object.values(builder.environments);
          // Vite builds every environment only when no buildApp hook built one.
          // Building ours would skip that default, so build the others first.
          if (environments.every((env) => !env.isBuilt)) {
            for (const env of environments) {
              if (env !== environment) await builder.build(env);
            }
          }
          await builder.build(environment);
        },
      },

      configureServer(server) {
        const base = '/__mf_ssr__';
        const basePath = getBasePath(viteConfig?.base);
        const ssrEntryFileName = getSsrRemoteEntryFileName(options);

        if (isNuxtLike()) {
          server.middlewares.use((req, _res, next) => {
            if (req.url?.replace(/\?.*/, '') === `${basePath}/${ssrEntryFileName}`) {
              req.url = `${basePath}/__mf_ssr__/${ssrEntryFileName}`;
            }
            next();
          });
        }

        // Vite 8+ fetchModule proxy — allows ssrEntryLoader to create a
        // ModuleRunner on the remote host that fetches module source via HTTP
        // instead of through Vite's internal channels (which aren't available
        // across process boundaries). Each remote's Vite dev server exposes
        // this endpoint so the host's ssrEntryLoader can import remote modules
        // as fully-transformed, Node-compatible ESM at runtime.
        //
        // Only wired up when Vite exposes `fetchModule` (Vite 8+). Older
        // Vite versions fall back to the build-mode SSR entry path.
        // `fetchModule` lives on `DevEnvironment`, not on `ViteDevServer` directly.
        // Check via `environments.client` — present on Vite 8+.
        type EnvWithRunnerInvoke = {
          fetchModule?: unknown;
          hot?: {
            handleInvoke?: (
              payload: unknown
            ) => Promise<{ result: unknown } | { error: { message: string } }>;
          };
        };
        const ssrEnv = (
          server.environments as Record<string, EnvWithRunnerInvoke | undefined> | undefined
        )?.ssr;
        const clientEnv = (
          server.environments as Record<string, EnvWithRunnerInvoke | undefined> | undefined
        )?.client;
        const runnerEnv =
          typeof ssrEnv?.hot?.handleInvoke === 'function'
            ? ssrEnv
            : typeof clientEnv?.hot?.handleInvoke === 'function'
              ? clientEnv
              : undefined;
        if (typeof (ssrEnv?.fetchModule ?? clientEnv?.fetchModule) === 'function' && runnerEnv) {
          const runnerBase = '/__mf_runner__';
          server.middlewares.use(runnerBase, async (req, res) => {
            if (req.method !== 'POST') {
              res.statusCode = 405;
              res.end('Method not allowed');
              return;
            }
            try {
              const rawBody = await readBoundedRunnerBody(req, res);
              if (!rawBody) return;

              let body: unknown;
              try {
                body = JSON.parse(rawBody.toString('utf8')) as unknown;
              } catch {
                res.statusCode = 400;
                res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
                return;
              }
              if (!isRunnerInvokePayload(body, server.config as RunnerValidationConfig)) {
                res.statusCode = 400;
                res.end(JSON.stringify({ error: { message: 'Invalid runner invoke' } }));
                return;
              }

              let result = await runnerEnv.hot!.handleInvoke!(body);
              if ('error' in result && body.data.name === 'fetchModule') {
                const id = body.data.data[0];
                const bareId = typeof id === 'string' ? decodeViteId(id).replace(/^\0/, '') : '';
                const isBarePackageSpecifier =
                  bareId &&
                  !bareId.startsWith('.') &&
                  !bareId.startsWith('/') &&
                  !bareId.startsWith('file:') &&
                  !/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(bareId);

                if (isBarePackageSpecifier) {
                  try {
                    const { createRequire } = await import('module');
                    const path = await import('path');
                    const { pathToFileURL } = await import('url');
                    const req = createRequire(
                      pathToFileURL(
                        path.join((server.config as { root: string }).root, 'package.json')
                      )
                    );
                    const resolved = req.resolve(bareId);
                    result = {
                      result: { externalize: pathToFileURL(resolved).href, type: 'module' },
                    };
                  } catch {
                    // Keep Vite's original invoke error.
                  }
                }
              }
              // Mark shared packages so the host can swap in its own copy.
              const fetchedId = body.data.name === 'fetchModule' ? body.data.data[0] : undefined;
              const shared =
                typeof fetchedId === 'string' &&
                !!findSharedKey(decodeViteId(fetchedId).replace(/^\0+/, ''), options.shared);
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(shared ? { ...result, shared } : result));
            } catch (e) {
              res.setHeader('Content-Type', 'application/json');
              res.end(
                JSON.stringify({ error: { message: String(e instanceof Error ? e.message : e) } })
              );
            }
          });
        }

        // Serve the SSR remote entry at a predictable URL.
        const ssrPath = `${base}/${ssrEntryFileName}`;
        server.middlewares.use(ssrPath, (_req, res) => {
          const exposesUrl = `${base}/${ssrExposesFileName}`;
          const code = getSsrRemoteEntrySource().replace(
            JSON.stringify(virtualExposesSSRId),
            JSON.stringify(exposesUrl)
          );
          res.setHeader('Content-Type', 'application/javascript');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end(code);
        });

        const exposesPath = `${base}/${ssrExposesFileName}`;
        server.middlewares.use(exposesPath, (_req, res) => {
          res.setHeader('Content-Type', 'application/javascript');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end(generateExposesSSR(options, reactIslandExposes));
        });
      },

      resolveId(id) {
        // Register virtual SSR module IDs so they resolve to themselves.
        if (id === remoteEntrySSRId || id.startsWith(remoteEntrySSRId)) return id;
        if (id === virtualExposesSSRId || id.startsWith(virtualExposesSSRId)) return id;

        // Vite 8+ dev path: allow server.fetchModule() to resolve the
        // /__mf_ssr__/*.ssr.js URL as the virtual SSR entry. ModuleRunner
        // imports this path and Vite resolves it here so load() can serve it.
        const ssrDevPath = `/__mf_ssr__/${getSsrRemoteEntryFileName(options)}`;
        if (id === ssrDevPath) return remoteEntrySSRId;
        const exposesDevPath = `/__mf_ssr__/${ssrExposesFileName}`;
        if (id === exposesDevPath) return virtualExposesSSRId;
      },

      load: {
        filter: { id: FEDERATION_ID_RE },
        handler(id) {
          if (id === remoteEntrySSRId || id.startsWith(remoteEntrySSRId)) {
            return getSsrRemoteEntrySource();
          }
          if (id === virtualExposesSSRId || id.startsWith(virtualExposesSSRId)) {
            return generateExposesSSR(options, reactIslandExposes);
          }
        },
      },

      buildStart() {
        // Only emit the SSR entry chunk during vite build — not vite serve.
        if (isServe) return;
        // `this.meta` is available in Rollup/Rolldown hooks — use it to detect
        // whether we're running under Rolldown (Vite 8+) so we can choose the
        // right output format and file extension.
        const isRolldown = getIsRolldown(this);
        const environment = (
          this as {
            environment?: { name?: string; config?: ResolvedConfig };
          }
        ).environment;

        // Environment API (client + ssr): emit only in the ssr environment so exposes
        // are bundled with the Node SSR graph (nested loadRemote stays on the server).
        // Emit only for an SSR environment or legacy `vite build --ssr`.
        if (!isSsrRemoteEntryBuild(environment)) return;

        // Rollup emits the SSR container as an asset. Its host bootstrap must
        // have a stable exported facade that this asset can import as well.
        if (!isRolldown && !dedicatedEnvironment && hasRemotes(options)) {
          hostInitChunkRef = this.emitFile({
            type: 'chunk',
            id: ssrHostInitId,
            name: 'hostInit',
            preserveSignature: 'strict',
          });
        }

        if (isRolldown || dedicatedEnvironment) {
          // Vite 8+ (Rolldown): emit as a proper chunk. Rolldown handles multiple
          // entry chunks without code-splitting side effects on the browser entry.
          // A dedicated `ssrEnvironment` build has no other entry, so Rollup can too.
          this.emitFile({
            type: 'chunk',
            id: remoteEntrySSRId,
            name: 'ssrRemoteEntry',
            fileName: ssrOutputFilename,
            preserveSignature: 'strict',
          });
        } else if (isRemoteContainer(options) && !isNuxtLike()) {
          // Rollup emits the SSR entry as an asset (see generateBundle), so its
          // `import("virtual:mf-exposes-ssr:…")` must point at a real chunk. Nuxt
          // bundles the exposes into its own server chunk; other SSR frameworks
          // (TanStack Start, plain `vite build --ssr`) need it emitted here.
          this.emitFile({
            type: 'chunk',
            id: virtualExposesSSRId,
            name: 'ssrExposes',
            preserveSignature: 'strict',
          });
        }
      },

      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const isRolldown = getIsRolldown(this);
          const environment = (
            this as {
              environment?: { name?: string; config?: ResolvedConfig };
            }
          ).environment;
          const exposesChunk = findNuxtExposesChunk(bundle) ?? findEmittedExposesChunk(bundle);
          if (!isRolldown && !dedicatedEnvironment && isSsrRemoteEntryBuild(environment)) {
            let source = getSsrRemoteEntrySource();
            if (hasRemotes(options) && hostInitChunkRef) {
              source = source.replace(
                JSON.stringify(ssrHostInitId),
                JSON.stringify(
                  toRelativeImport(ssrOutputFilename, this.getFileName(hostInitChunkRef))
                )
              );
            }
            if (exposesChunk) {
              // The entry may sit below the output root (`filename` or
              // `ssrFilename` with a directory), so import relative to it.
              source = source.replace(
                /import\("virtual:mf-exposes-ssr:[^"]+"\)/g,
                `import("${toRelativeImport(ssrOutputFilename, exposesChunk)}")`
              );
            }
            // Vite removes SSR assets when `ssrEmitAssets` is false. Emit after its
            // cleanup hook so this required entry survives without enabling all assets.
            this.emitFile({
              type: 'asset',
              fileName: ssrOutputFilename,
              source,
            });
          }

          if (environment?.name === ssrEnvironmentName) {
            ssrOutputFiles = collectEntryOutputFiles(bundle, ssrOutputFilename);
          }
        },
      },

      writeBundle(outputOptions) {
        const environmentName = getPluginEnvironmentName(this);
        if (environmentName === ssrEnvironmentName && outputOptions.dir) {
          ssrOutputDir = outputOptions.dir;
        } else if (environmentName === 'client' && outputOptions.dir) {
          clientOutputDir = outputOptions.dir;
        }
        publishSsrOutputFiles(
          ssrOutputDir,
          clientOutputDir || viteConfig?.environments?.client?.build?.outDir
        );
      },
    },
  ];

  function publishSsrOutputFiles(ssrOutDir?: string, clientOutDir?: string) {
    if (ssrOutputFiles.size === 0 || !ssrOutDir || !clientOutDir) return;

    const root = viteConfig?.root ?? process.cwd();
    const ssrDir = path.resolve(root, ssrOutDir);
    const clientDir = path.resolve(root, clientOutDir);
    if (ssrDir === clientDir || !fs.existsSync(ssrDir)) return;
    fs.mkdirSync(clientDir, { recursive: true });

    // This runs for each environment build, including framework-managed
    // builds that do not invoke Vite's buildApp orchestration. Publish only
    // the SSR entry's reachable output graph; existing client files win.
    for (const fileName of ssrOutputFiles) {
      const source = path.resolve(ssrDir, fileName);
      const destination = path.resolve(clientDir, fileName);
      if (
        !isResolvedPathWithinDirectory(source, ssrDir) ||
        !isResolvedPathWithinDirectory(destination, clientDir)
      ) {
        continue;
      }
      if (!fs.existsSync(source) || fs.existsSync(destination)) continue;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(source, destination);
    }
  }
}

type OutputFile = {
  type: 'asset' | 'chunk';
  fileName: string;
  code?: string;
  source?: string | Uint8Array;
  imports?: string[];
  dynamicImports?: string[];
  implicitlyLoadedBefore?: string[];
  referencedFiles?: string[];
};

const RELATIVE_IMPORT_RE =
  /(?:\bfrom|\bimport\s*(?:\(\s*)?|\bexport\s*\*\s*from)\s*["'`](\.\.?\/[^"'`]+)["'`]/g;

function collectEntryOutputFiles(
  bundle: Record<string, OutputFile>,
  entryFileName: string
): Set<string> {
  const files = new Set<string>();
  const visit = (fileName: string) => {
    if (files.has(fileName)) return;
    const file = bundle[fileName];
    if (!file) return;
    files.add(fileName);

    const dependencies = new Set([
      ...(file.imports || []),
      ...(file.dynamicImports || []),
      ...(file.implicitlyLoadedBefore || []),
      ...(file.referencedFiles || []),
    ]);
    const source =
      typeof file.code === 'string'
        ? file.code
        : typeof file.source === 'string'
          ? file.source
          : '';
    if (source) {
      const directory = path.posix.dirname(fileName);
      for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
        dependencies.add(path.posix.normalize(path.posix.join(directory, match[1])));
      }
    }

    for (const dependency of dependencies) {
      visit(dependency);
    }
  };
  visit(entryFileName);
  return files;
}

function isResolvedPathWithinDirectory(filePath: string, directory: string): boolean {
  const relative = path.relative(directory, filePath);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..';
}
