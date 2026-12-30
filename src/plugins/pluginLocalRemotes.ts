/**
 * `experiments.localRemotes`: runs their dev servers inside the host's, under its origin.
 */
import { existsSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import * as path from 'node:path';
import { createServer, version as viteVersion, type Plugin, type ResolvedConfig } from 'vite';
import { resolveHashPlaceholderFileName } from '../utils/buildPaths';
import {
  bindContainerScope,
  runInContainerScope,
  type ContainerScope,
} from '../utils/containerScope';
import { onServerClose, watchFileEvents } from '../utils/devServerHost';
import { resolveLocalRemoteStack } from '../utils/localRemoteStack';
import { LOCAL_REMOTE_PATH } from '../utils/localRemoteUrl';
import { createModuleFederationError, mfWarn } from '../utils/logger';
import {
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
  type NormalizedRemote,
} from '../utils/normalizeModuleFederationOptions';
import { getInstalledPackageJson } from '../utils/packageUtils';
import { stripQueryAndHash } from '../utils/pathNormalization';
import { isServerContext } from '../utils/remoteConsumerTarget';
import { toSafeJsLiteral } from '../utils/serializeRuntimeOptions';
import type { DevServer, VitePlugin } from '../utils/viteTypes';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import { shouldIgnoreFile, usesFullReload } from './pluginDevRemoteHmr';

const CONFIG_FILES = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'].map((ext) => `vite.config.${ext}`);
const CHILD_PLUGIN_NAME = 'module-federation-local-remote';
/** What the host requests, whatever `filename` the remote has. */
const ENTRY_FILE = 'remoteEntry.js';

const [viteMajor, viteMinor] = viteVersion.split('.').map(Number);

interface LocalRemote {
  alias: string;
  directory: string;
  base: string;
  /** Has no origin: the port is only known once the host listens. */
  entry: string;
  /** The remote as configured in the host, for the server graph. */
  configured: NormalizedRemote;
  scope: ContainerScope;
  server?: DevServer;
}

function getRemoteContainers(plugins: readonly Plugin[]): NormalizedModuleFederationOptions[] {
  return plugins.flatMap((plugin) => {
    const { name, _options } = plugin as Plugin & { _options?: NormalizedModuleFederationOptions };
    return name === 'module-federation-vite' && _options && isRemoteContainer(_options)
      ? _options
      : [];
  });
}

function getRemoteContainer(
  { configFile, plugins }: Pick<ResolvedConfig, 'configFile' | 'plugins'>,
  { configured }: LocalRemote
): NormalizedModuleFederationOptions {
  const containers = getRemoteContainers(plugins);
  const container =
    containers.length === 1
      ? containers[0]
      : containers.find(({ name }) => name === configured.name);
  if (container) return container;
  throw new Error(
    containers.length
      ? `${configFile} has several federation() plugins with \`exposes\`, and none has the name ` +
          `of the remote, "${configured.name}": ${containers.map(({ name }) => name).join(', ')}.`
      : `${configFile} has no federation() plugin with \`exposes\`, or it uses ` +
          '`experiments.hostProvidesAllShared`, which local remotes do not support.'
  );
}

/** The options of a setting that can also be a boolean. */
function toObject<T>(value: T): Partial<Extract<T, object>> {
  return typeof value === 'object' && value !== null ? (value as Extract<T, object>) : {};
}

/**
 * The bundler that scans the dependencies can call these hooks outside of the async context that
 * started the scan: esbuild in Vite 5-7, and Rolldown in Vite 8 on Node 24.
 */
function bindResolveIdHooks(plugins: readonly Plugin[]) {
  plugins.forEach((plugin, index) => {
    const { resolveId } = plugin;
    if (!resolveId) return;
    // Leaves the plugin itself alone, because several configs can share one instance.
    (plugins as Plugin[])[index] = Object.assign(Object.create(plugin), {
      resolveId:
        typeof resolveId === 'function'
          ? bindContainerScope(resolveId)
          : { ...resolveId, handler: bindContainerScope(resolveId.handler) },
    });
  });
}

function getParentHttpServer({ httpServer, config }: DevServer) {
  const { middlewareMode } = config.server;
  return httpServer ?? (typeof middlewareMode === 'object' ? middlewareMode.server : undefined);
}

function toLocalRemote(remote: NormalizedRemote, { entry }: LocalRemote): NormalizedRemote {
  return { ...remote, type: 'module', entry, isLocal: true };
}

/** The part of a generated remote registration that differs for a local remote. */
const getRegistrationCode = (entryCode: string, type: string) =>
  `"entry":${entryCode},"type":${JSON.stringify(type)}`;

/** Completes the registrations of local remotes, which are generated without knowing the graph. */
function createRegistrationTransform(
  getRemotes: () => readonly LocalRemote[],
  getClientImport = () => ''
) {
  const warnedSsrRemotes = new Set<string>();

  return {
    // After the hooks that generate the code of the federation modules.
    order: 'post',
    filter: { id: FEDERATION_ID_RE },
    handler(code, _id, transformOptions) {
      const isServer = isServerContext(this, transformOptions?.ssr === true);
      let result = code;
      for (const { alias, entry, configured } of getRemotes()) {
        const local = toSafeJsLiteral(entry);
        const registration = isServer
          ? getRegistrationCode(toSafeJsLiteral(configured.entry), configured.type)
          : // The page can belong to another server, which loads this container as a remote.
            getRegistrationCode(`new URL(${local}, import.meta.url).href`, 'module');
        const replaced = result.replaceAll(
          getRegistrationCode(local, 'module'),
          () => registration
        );
        if (replaced === result) continue;
        result = replaced;
        if (!isServer || warnedSsrRemotes.has(alias)) continue;
        warnedSsrRemotes.add(alias);
        mfWarn(
          `experiments.localRemotes only applies to the browser: SSR loads "${alias}" from ${configured.entry}.`
        );
      }
      if (result === code) return;
      return isServer ? result : getClientImport() + result;
    },
  } satisfies VitePlugin['transform'];
}

/** Adapts the user's config of a local remote to run inside the host server. */
function createChildPlugins(
  remote: LocalRemote,
  siblings: readonly LocalRemote[],
  host: DevServer,
  hostOptions: NormalizedModuleFederationOptions
): VitePlugin[] {
  const { alias, directory, base } = remote;

  return [
    {
      name: CHILD_PLUGIN_NAME,
      enforce: 'pre',
      config: {
        order: 'pre',
        handler(config) {
          // As if Vite was started in the remote's directory.
          config.root = path.resolve(directory, config.root ?? '.');
          if (config.experimental?.bundledDev) {
            mfWarn(`Local remote "${alias}" runs without experimental.bundledDev.`);
            config.experimental = { ...config.experimental, bundledDev: false };
          }
        },
      },
      configResolved: {
        order: 'pre',
        handler(config) {
          getRemoteContainer(config, remote);
          // Projects without their own package.json would share one directory.
          Object.assign(config, {
            cacheDir: path.posix.join(config.cacheDir, LOCAL_REMOTE_PATH, alias),
          });

          for (const options of getRemoteContainers(config.plugins)) {
            if (options.dev !== false) {
              const { remoteHmr } = toObject(hostOptions.dev);
              options.dev = { remoteHmr, ...toObject(options.dev) };
            }
            // A local remote is local for every container on the page.
            for (const [key, nested] of Object.entries(options.remotes)) {
              const sibling = siblings.find(({ configured }) => configured.name === nested.name);
              if (sibling) options.remotes[key] = toLocalRemote(nested, sibling);
            }
          }

          bindResolveIdHooks(config.plugins);
        },
      },
      transform: createRegistrationTransform(() => siblings),
    },
    {
      name: `${CHILD_PLUGIN_NAME}-server`,
      enforce: 'post',
      config: {
        order: 'post',
        handler(config) {
          const { config: hostConfig } = host;
          const { hmr, ...server } = config.server ?? {};
          const {
            port,
            protocol,
            host: hostname,
            clientPort,
          } = {
            ...toObject(hostConfig.server.hmr),
            ...toObject(hostConfig.server.ws),
          };
          const socket = {
            server: getParentHttpServer(host)!,
            // How the browser reaches the host's socket, unless that has its own port.
            ...(port ? {} : { protocol, host: hostname, clientPort }),
          };
          const isHmrOff = hmr === false || hostConfig.server.hmr === false;
          // Vite 5-8.0 compatibility: Vite 8.1 moved the socket options from `hmr` to `ws`. Without
          // `hmr`, older versions open a port of their own unless `ws` is off.
          const hasWsOptions = viteMajor > 8 || (viteMajor === 8 && viteMinor >= 1);
          const { overlay, timeout } = toObject(hmr);
          config.base = base;
          // Replaces what a remote needs only when it listens on its own port.
          config.server = {
            ...server,
            middlewareMode: { server: socket.server },
            host: hostConfig.server.host,
            port: hostConfig.server.port,
            https: hostConfig.server.https,
            cors: hostConfig.server.cors,
            allowedHosts: hostConfig.server.allowedHosts,
            origin: hostConfig.server.origin,
            proxy: undefined,
            // Every server's client would forward all messages of the page. The host's is enough.
            forwardConsole: false,
            hmr: isHmrOff ? false : { overlay, timeout, ...socket },
            ws: isHmrOff ? hasWsOptions && socket : undefined,
          };
        },
      },
      configureServer(server) {
        // Vite calls this for every restart, from a file watcher that keeps no async context.
        const { restart } = server;
        server.restart = (forceOptimize) =>
          runInContainerScope(remote.scope, () => restart(forceOptimize));

        const container = getRemoteContainer(server.config, remote);
        if (
          usesFullReload(hostOptions, host.config.plugins) &&
          usesFullReload(container, server.config.plugins)
        ) {
          watchFileEvents(server.watcher, (file) => {
            if (!shouldIgnoreFile(file, container)) host.ws.send({ type: 'full-reload' });
          });
        }

        return () => {
          // In middleware mode, Vite's own handler only logs the error.
          server.middlewares.use(
            (
              error: Error,
              _req: IncomingMessage,
              res: ServerResponse,
              next: (e: Error) => void
            ) => {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'text/plain; charset=utf-8');
              res.end(error.message);
              next(error);
            }
          );
        };
      },
    },
  ];
}

async function startLocalRemote(
  remote: LocalRemote,
  siblings: readonly LocalRemote[],
  host: DevServer,
  hostOptions: NormalizedModuleFederationOptions
): Promise<void> {
  const { alias, directory, base } = remote;
  if (!existsSync(directory)) {
    throw new Error(
      `the directory does not exist. Paths are relative to the Vite root, ${host.config.root}.`
    );
  }
  const configFile = CONFIG_FILES.map((file) => path.join(directory, file)).find(existsSync);
  if (!configFile) throw new Error('the directory has no vite.config file.');

  const installedVite = getInstalledPackageJson('vite', { cwd: directory })?.packageJson.version;
  if (typeof installedVite === 'string' && parseInt(installedVite, 10) !== viteMajor) {
    mfWarn(
      `Local remote "${alias}" installs Vite ${installedVite}, but runs with the host's Vite ${viteVersion}.`
    );
  }

  const { mode, logLevel, inlineConfig } = host.config;
  remote.server = await createServer({
    configFile,
    configLoader: inlineConfig.configLoader,
    forceOptimizeDeps: inlineConfig.forceOptimizeDeps,
    mode,
    logLevel,
    base,
    appType: 'custom',
    clearScreen: false,
    plugins: createChildPlugins(remote, siblings, host, hostOptions) as Plugin[],
  });
}

export default function pluginLocalRemotes(
  options: NormalizedModuleFederationOptions,
  localRemotes: Record<string, string> = {}
): VitePlugin[] {
  const aliases = Object.keys(localRemotes);
  if (!aliases.length) return [];

  const configuredRemotes = { ...options.remotes };
  let remotes: LocalRemote[] = [];
  let clientImport = '';

  return [
    {
      name: 'module-federation-local-remotes',
      apply: 'serve',
      enforce: 'pre',
      configResolved: (config) => bindResolveIdHooks(config.plugins),
      configureServer: {
        // Before the middlewares of this container, which match URLs of any base.
        order: 'pre',
        async handler(host) {
          const { config } = host;
          if (config.plugins.some(({ name }) => name === CHILD_PLUGIN_NAME)) {
            const ignored = aliases.filter((alias) => !options.remotes[alias]?.isLocal);
            if (ignored.length) {
              mfWarn(
                `"${options.name}" runs as a local remote, so its own experiments.localRemotes are ignored. ` +
                  `Add these to the host to run them locally: ${ignored.join(', ')}.`
              );
            }
            return;
          }

          const unknown = aliases.filter((alias) => !configuredRemotes[alias]);
          if (unknown.length) {
            throw createModuleFederationError(
              `experiments.localRemotes has names that are not in remotes: ${unknown.join(', ')}. ` +
                `Configured remotes: ${Object.keys(configuredRemotes).join(', ') || 'none'}.`
            );
          }

          const unsupported = config.experimental?.bundledDev
            ? 'experimental.bundledDev is not supported'
            : getParentHttpServer(host)
              ? undefined
              : 'the host runs in middleware mode without `server.middlewareMode.server`';
          if (unsupported) {
            mfWarn(
              `Ignoring experiments.localRemotes: ${unsupported}. The configured entries are used.`
            );
            return;
          }

          const current = aliases
            // `shop/cart` before `shop`, whose base is a prefix of it.
            .sort((a, b) => b.length - a.length)
            .map((alias): LocalRemote => {
              const base = `${config.base}${LOCAL_REMOTE_PATH}/${encodeURI(alias)}/`;
              const directory = path.resolve(config.root, localRemotes[alias]);
              return {
                alias,
                directory,
                scope: { packageDetectionCwd: directory },
                base,
                entry: base + ENTRY_FILE,
                configured: configuredRemotes[alias],
              };
            });
          remotes = current;
          for (const remote of current) {
            options.remotes[remote.alias] = toLocalRemote(remote.configured, remote);
          }

          const closeRemotes = () => Promise.all(current.map(({ server }) => server?.close()));
          onServerClose(host, closeRemotes);

          const results = await Promise.allSettled(
            current.map((remote) =>
              runInContainerScope(remote.scope, () =>
                startLocalRemote(remote, current, host, options)
              )
            )
          );
          const errors = current.flatMap(({ alias, directory }, index) => {
            const result = results[index];
            return result.status === 'rejected'
              ? `Local remote "${alias}" (${directory}) failed to start: ${result.reason.message}`
              : [];
          });
          if (errors.length) {
            await closeRemotes();
            throw createModuleFederationError(errors.join('\n'));
          }

          // Vite 5-7 compatibility: there is no `forwardConsole`.
          if (config.server.forwardConsole?.enabled) {
            // A page of another server does not load the host's client by itself.
            clientImport = `import ${JSON.stringify(`${config.base}@vite/client`)};`;
            const otherServers = Object.values(options.remotes).flatMap(({ entry, isLocal }) =>
              !isLocal && URL.canParse(entry) ? new URL('.', entry).href : []
            );
            // Runs before Vite's own listener, which only knows the source maps of the host. The event
            // is internal to Vite: if it changes, errors are still printed, but with unresolved paths.
            // Vite prints code frames only for modules of the host, so an error in a remote gets the
            // one of the host module that called it.
            host.environments?.client.hot.on('vite:forward-console', ({ type, data }) => {
              if (type === 'log' || typeof data.stack !== 'string') return;
              const served = current.map(({ base, server }) => ({
                base,
                moduleGraph: server!.environments!.client.moduleGraph,
              }));
              data.stack = resolveLocalRemoteStack(data.stack, served, otherServers);
            });
          }

          host.middlewares.use((req, res, next) => {
            const remote = current.find(({ base }) => req.url?.startsWith(base));
            if (!remote) return next();
            const file = req.url!.slice(remote.base.length);
            if (stripQueryAndHash(file) === ENTRY_FILE) {
              // From the running server: its config, and so the name, can change on a restart.
              const { filename } = getRemoteContainer(remote.server!.config, remote);
              req.url =
                remote.base +
                resolveHashPlaceholderFileName(filename) +
                file.slice(ENTRY_FILE.length);
            }
            runInContainerScope(remote.scope, () =>
              remote.server!.middlewares(req, res, () => notFound(res))
            );
          });
        },
      },
      transform: createRegistrationTransform(
        () => remotes,
        () => clientImport
      ),
    },
  ];
}

/** Without this the host answers with its own index.html. */
function notFound(res: ServerResponse) {
  if (res.writableEnded) return;
  res.statusCode = 404;
  res.end();
}
