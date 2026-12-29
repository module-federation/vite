import { isIPv6 } from 'node:net';
import type { DevServer } from './viteTypes';

// `''` is what Node's `listen` treats as "all interfaces" too.
const UNSPECIFIED_HOSTS = new Set(['0.0.0.0', '::', '']);

/**
 * Hostname for client-facing HTTP/WS origins built from Vite `server.host`.
 *
 * Unspecified bind addresses (`0.0.0.0`, `::`) map to `localhost`, matching
 * Vite's own printed local URL. IPv6 addresses are wrapped in brackets so
 * `http://[::1]:5173` / `ws://[::1]:5173` parse as valid URLs.
 */
export function formatDevServerHostForOrigin(host: unknown): string {
  if (typeof host !== 'string' || UNSPECIFIED_HOSTS.has(host)) {
    return 'localhost';
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    return host;
  }
  return isIPv6(host) ? `[${host}]` : host;
}

const FILE_EVENTS = ['change', 'add', 'unlink'] as const;

/** Runs `listener` on every file change, add, or unlink; returns a function that unsubscribes it. */
export function watchFileEvents(
  watcher: DevServer['watcher'],
  listener: (file: string) => void
): () => void {
  for (const event of FILE_EVENTS) watcher.on(event, listener);
  return () => {
    for (const event of FILE_EVENTS) watcher.off(event, listener);
  };
}

/**
 * Runs `listener` when `server` closes, which waits for it. Every server closes its watcher, while
 * the HTTP server is missing in middleware mode and emits no `close` event if it never listened.
 */
export function onServerClose(
  { watcher }: Pick<DevServer, 'watcher'>,
  listener: () => unknown
): void {
  const close = watcher.close.bind(watcher);
  watcher.close = async () => {
    watcher.close = close;
    await Promise.all([listener(), close()]);
  };
}
