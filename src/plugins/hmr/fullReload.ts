import {
  formatDevServerHostForOrigin,
  onServerClose,
  watchFileEvents,
} from '../../utils/devServerHost';
import { mfWarn } from '../../utils/logger';
import type {
  NormalizedModuleFederationOptions,
  NormalizedRemote,
} from '../../utils/normalizeModuleFederationOptions';
import { getBasePathname } from '../../utils/pathNormalization';
import { shouldIgnoreFile } from '../pluginDevRemoteHmr';
import type { DevServer } from '../../utils/viteTypes';
import { invalidateServerRemote } from '../../virtualModules/virtualRemotes';

const REMOTE_HMR_ENDPOINT = '__mf_hmr';
const REMOTE_HMR_EVENT = 'mf:remote-update';
const REMOTE_NATIVE_HMR_EVENT = 'mf:remote-native-update';
const REMOTE_HMR_CONNECT_RETRY_DELAY_MS = 1000;
const REMOTE_HMR_CONNECT_MAX_RETRIES = 10;

function getRemoteHmrPath(base: string) {
  const normalizedBase = getBasePathname(base).replace(/\/?$/, '/');
  return `${normalizedBase}${REMOTE_HMR_ENDPOINT}`.replace(/\/{2,}/g, '/');
}

function getHmrWsPath(base: string, hmrPath?: string) {
  const normalizedBase = getBasePathname(base);
  const normalizedPath = getBasePathname(hmrPath);

  if (!normalizedPath || normalizedPath === '/') return normalizedBase;

  const trimmedBase = normalizedBase.endsWith('/') ? normalizedBase.slice(0, -1) : normalizedBase;
  const trimmedPath = normalizedPath.startsWith('/') ? normalizedPath.slice(1) : normalizedPath;

  return `${trimmedBase}/${trimmedPath}`;
}

function getRemoteHmrWsUrl(server: DevServer) {
  const hmr = server.config.server.hmr;
  const protocol =
    hmr && typeof hmr === 'object' && hmr.protocol
      ? hmr.protocol
      : server.config.server.https
        ? 'wss'
        : 'ws';
  const hostname = formatDevServerHostForOrigin(
    hmr && typeof hmr === 'object' && hmr.host ? hmr.host : server.config.server.host
  );
  const port =
    hmr && typeof hmr === 'object' && (hmr.clientPort || hmr.port)
      ? hmr.clientPort || hmr.port
      : server.config.server.port;
  const path = getHmrWsPath(server.config.base, hmr && typeof hmr === 'object' ? hmr.path : '');
  return `${protocol}://${hostname}:${port}${path}?token=${server.config.webSocketToken}`;
}

function getLocalFallbackOrigin(server: DevServer) {
  const protocol = server.config.server.https ? 'https' : 'http';
  const host = formatDevServerHostForOrigin(server.config.server.host);
  const port = server.config.server.port || 5173;
  return `${protocol}://${host}:${port}`;
}

function getRemoteHmrEndpoint(remoteEntry: string, server: DevServer) {
  try {
    const remoteManifestUrl = new URL(remoteEntry, getLocalFallbackOrigin(server));
    const parts = remoteManifestUrl.pathname.split('/').filter(Boolean);
    remoteManifestUrl.pathname = `/${parts.slice(0, -1).join('/')}`;
    if (!remoteManifestUrl.pathname.endsWith('/')) {
      remoteManifestUrl.pathname += '/';
    }
    remoteManifestUrl.search = '';
    remoteManifestUrl.hash = '';
    return new URL(REMOTE_HMR_ENDPOINT, remoteManifestUrl).toString();
  } catch {
    return null;
  }
}

function parseRemoteHmrMessage(rawData: unknown) {
  if (typeof rawData !== 'string') return null;
  try {
    const parsed = JSON.parse(rawData);
    if (parsed?.type !== 'custom' || typeof parsed?.event !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function getStringPreview(value: unknown, max = 180) {
  let rawValue = '';
  if (typeof value === 'string') rawValue = value;
  else if (value instanceof Error) rawValue = `${value.name}: ${value.message}`;
  else if (typeof value === 'object' && value !== null) {
    try {
      rawValue = JSON.stringify(value);
    } catch {}
  }
  return rawValue.slice(0, max);
}

/**
 * Installs the `/__mf_hmr` metadata endpoint on a remote dev server. The host
 * fetches this to discover the remote's HMR WebSocket URL before opening a
 * Node-to-Node relay socket. Always installed on remotes when `remoteHmr` is
 * enabled, as the discovery hop for the host relay.
 */
export function setupRemoteMetadataEndpoint(
  server: DevServer,
  options: NormalizedModuleFederationOptions
) {
  const endpointPath = getRemoteHmrPath(server.config.base);

  server.middlewares.use((req, res, next) => {
    if (req.url?.replace(/\?.*/, '') !== endpointPath) {
      next();
      return;
    }

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(
      JSON.stringify({
        remote: options.name,
        event: REMOTE_HMR_EVENT,
        // Vite only knows the port after the server has started.
        wsUrl: getRemoteHmrWsUrl(server),
      })
    );
  });
}

/**
 * Installs file-watcher broadcasts on a remote dev server. Every non-ignored
 * change/add/unlink emits a custom event on the remote's own WS channel. The
 * host relay (see `setupHostRelay`) listens for these events.
 *
 * Under the `'native'` strategy, the event has another name, so that it never
 * reloads the page.
 */
export function setupRemoteBroadcast(
  server: DevServer,
  options: NormalizedModuleFederationOptions,
  fullReload: boolean
) {
  const event = fullReload ? REMOTE_HMR_EVENT : REMOTE_NATIVE_HMR_EVENT;
  const broadcast = (file: string) => {
    if (shouldIgnoreFile(file, options)) return;
    server.ws.send({
      type: 'custom',
      event,
      data: {
        remote: options.name,
        file,
        ts: Date.now(),
      },
    });
  };

  onServerClose(server, watchFileEvents(server.watcher, broadcast));
}

/**
 * Installs the host-side relay. For each configured remote:
 *   1. Fetches the remote's `/__mf_hmr` metadata to get its WS URL.
 *   2. Opens a Node-to-Node WebSocket to that URL.
 *   3. On any update, and after a reconnect, makes the server load the remote
 *      again for the next page.
 *   4. On any `mf:remote-update` message, broadcasts `{ type: 'full-reload' }`
 *      to the host's own browser-facing WS.
 *
 * Also reloads on local host file changes. Retries failed connections up to
 * `REMOTE_HMR_CONNECT_MAX_RETRIES` times with a fixed delay.
 *
 * Pages are only reloaded under the `'full-reload'` strategy.
 */
export function setupHostRelay(
  server: DevServer,
  options: NormalizedModuleFederationOptions,
  fullReload: boolean
) {
  const connections: WebSocket[] = [];
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let isTearingDown = false;

  const clearReconnectTimer = (remoteName: string) => {
    const timer = reconnectTimers.get(remoteName);
    if (!timer) return;
    clearTimeout(timer);
    reconnectTimers.delete(remoteName);
  };

  const scheduleReconnect = (
    remoteName: string,
    remote: Pick<NormalizedRemote, 'entry'>,
    attempt: number,
    reason: string
  ) => {
    if (isTearingDown) return;
    if (attempt >= REMOTE_HMR_CONNECT_MAX_RETRIES) {
      mfWarn(
        `Remote "${remoteName}" full HMR reconnect skipped after ${REMOTE_HMR_CONNECT_MAX_RETRIES} attempts: ${reason}`
      );
      return;
    }
    clearReconnectTimer(remoteName);
    const timer = setTimeout(() => {
      reconnectTimers.delete(remoteName);
      void connectRemote(remoteName, remote, attempt + 1);
    }, REMOTE_HMR_CONNECT_RETRY_DELAY_MS);
    reconnectTimers.set(remoteName, timer);
  };

  const connectRemote = async (
    remoteName: string,
    remote: Pick<NormalizedRemote, 'entry'>,
    attempt = 0
  ) => {
    if (isTearingDown) return;
    const endpoint = getRemoteHmrEndpoint(remote.entry, server);
    if (!endpoint) {
      mfWarn(`Failed to build HMR endpoint URL for remote "${remoteName}"`);
      return;
    }

    try {
      const metadataResponse = await fetch(endpoint);
      if (metadataResponse.status >= 500) {
        mfWarn(
          `Failed to fetch remote HMR metadata from "${remoteName}": ${metadataResponse.status}`
        );
        scheduleReconnect(remoteName, remote, attempt, `HTTP ${metadataResponse.status}`);
        return;
      }

      const metadata = (await metadataResponse.json().catch(() => ({}))) as {
        remote?: string;
        event?: string;
        wsUrl?: string;
      };
      if (metadata.event !== REMOTE_HMR_EVENT || !metadata.wsUrl) {
        mfWarn(
          `Remote "${remoteName}" does not announce its edits. Enable \`dev.remoteHmr\` in the remote if it runs in dev.`
        );
        return;
      }

      const ws = new WebSocket(metadata.wsUrl, 'vite-hmr');
      ws.onmessage = (rawEvent: { data: unknown }) => {
        const message = parseRemoteHmrMessage(rawEvent.data);
        const isReloadEvent = message?.event === REMOTE_HMR_EVENT;
        if (!isReloadEvent && message?.event !== REMOTE_NATIVE_HMR_EVENT) return;
        invalidateServerRemote(server, remoteName, options);
        if (isReloadEvent && fullReload) server.ws.send({ type: 'full-reload' });
      };
      let opened = false;
      ws.onopen = () => {
        opened = true;
        clearReconnectTimer(remoteName);
        invalidateServerRemote(server, remoteName, options);
      };
      ws.onerror = (error) => mfWarn(`Remote HMR socket error for "${remoteName}":`, error);
      // A socket that opened was a successful attempt, so its drop starts a fresh retry budget.
      ws.onclose = () =>
        scheduleReconnect(remoteName, remote, opened ? 0 : attempt, 'socket closed');

      connections.push(ws);
    } catch (error) {
      mfWarn(
        `Failed to connect remote HMR for "${remoteName}" on attempt ${attempt + 1}: ${getStringPreview(error)}`
      );
      scheduleReconnect(remoteName, remote, attempt, getStringPreview(error));
    }
  };

  const teardown = () => {
    isTearingDown = true;
    reconnectTimers.forEach((timer) => clearTimeout(timer));
    reconnectTimers.clear();
    connections.forEach((connection) => {
      if (
        connection.readyState !== connection.CLOSING &&
        connection.readyState !== connection.CLOSED
      )
        connection.close();
    });
    connections.length = 0;
  };

  for (const [remoteName, remote] of Object.entries(options.remotes)) {
    // pluginLocalRemotes reloads the page for these, without a socket.
    if (!remote.isLocal) void connectRemote(remoteName, remote);
  }

  onServerClose(server, teardown);
  if (!fullReload) return;

  watchFileEvents(server.watcher, (file) => {
    if (shouldIgnoreFile(file, options)) return;
    server.ws.send({ type: 'full-reload' });
  });
}
