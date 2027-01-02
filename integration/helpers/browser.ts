import { createServer, type RequestListener, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { build } from 'vite';
import { federation } from '../../src';
import { FIXTURES, type FederationOptions } from './build';

export type StaticServer = {
  origin: string;
  close: () => Promise<void>;
};

export function getOrigin(server: Pick<Server, 'address'> | null) {
  const address = server?.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind');
  return `http://127.0.0.1:${address.port}`;
}

const PORTS_PER_WORKER = 500;
const firstPort = 20_000 + (Number(process.env.VITEST_POOL_ID) % 24) * PORTS_PER_WORKER;
let nextPort = Math.floor(Math.random() * PORTS_PER_WORKER);

/**
 * For servers that need to know their port before they listen. Each worker has its own ports, below
 * the ones that the system assigns, so that no other test can take a port in the meantime.
 *
 * Does not listen on the port itself: a process that another worker starts at the same time would
 * inherit the socket, and the port would still be in use after the socket closed.
 */
export async function getFreePort(): Promise<number> {
  const port = firstPort + (nextPort++ % PORTS_PER_WORKER);
  const socket = connect(port, '127.0.0.1');
  const isFree = await new Promise<boolean>((resolve) => {
    socket.once('error', () => resolve(true));
    socket.once('connect', () => resolve(false));
  });
  socket.destroy();
  return isFree ? port : getFreePort();
}

/** `onRequest` can end the response to answer a request itself. */
export async function serveDirectory(
  root: string,
  {
    corsCss = true,
    onRequest,
    port = 0,
  }: { corsCss?: boolean; onRequest?: RequestListener; port?: number } = {}
): Promise<StaticServer> {
  const server = createServer(async (request, response) => {
    await onRequest?.(request, response);
    if (response.writableEnded) return;
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    // Chrome asks for this on every navigation; a 404 would show up as a console error.
    if (pathname === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }

    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
    const filePath = path.resolve(root, relativePath);

    if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
      response.writeHead(403).end();
      return;
    }

    try {
      const content = await readFile(filePath);
      const contentType = filePath.endsWith('.html')
        ? 'text/html'
        : filePath.endsWith('.js')
          ? 'application/javascript'
          : filePath.endsWith('.css')
            ? 'text/css'
            : 'application/octet-stream';
      response.writeHead(200, {
        ...(corsCss || !filePath.endsWith('.css') ? { 'access-control-allow-origin': '*' } : {}),
        'content-type': contentType,
      });
      response.end(content);
    } catch {
      response.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  return {
    origin: getOrigin(server),
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((error) => (error ? reject(error) : resolve()));
        // An open page can hold a spare connection, which close() would wait for.
        server.closeAllConnections();
      }),
  };
}

/** `fixture` is a name under integration/fixtures, or an absolute root. */
export async function buildFixtureTo(
  fixture: string,
  outDir: string,
  mfOptions: FederationOptions | FederationOptions[]
): Promise<void> {
  const result = await build({
    root: path.resolve(FIXTURES, fixture),
    logLevel: 'silent',
    build: {
      outDir,
      emptyOutDir: true,
      target: 'chrome91',
    },
    plugins: (Array.isArray(mfOptions) ? mfOptions : [mfOptions]).map((options) =>
      federation(options)
    ),
  });

  if (Array.isArray(result)) throw new Error('Expected a single Rollup output');
}

export async function createBrowser() {
  // Slow to import, and most tests need no browser.
  const { chromium } = await import('@playwright/test');
  return chromium.launch({ channel: 'chrome', headless: true });
}
