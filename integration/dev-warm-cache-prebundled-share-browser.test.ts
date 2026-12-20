import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer as createViteServer, version as viteVersion } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { federation } from '../src';
import { createBrowser } from './helpers/browser';

// React 18 resolves from this example. Its react-dom/client reads react-dom
// while createRoot runs, like the setup in #1384.
const FIXTURE_PARENT = path.resolve(import.meta.dirname, '../examples/vite-webpack-rspack/remote');

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  const cleanups = cleanupTasks.splice(0).reverse();
  for (const cleanup of cleanups) await cleanup();
});

async function getClosedPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Port probe did not bind');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function createFixture(): Promise<string> {
  const root = await mkdtemp(path.join(FIXTURE_PARENT, '.warm-cache-prebundled-'));
  cleanupTasks.push(() => rm(root, { recursive: true, force: true }));
  const mountPackage = path.join(root, 'node_modules/mf-warm-mount');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(mountPackage, { recursive: true });
  await Promise.all([
    writeFile(
      path.join(root, 'index.html'),
      '<div id="root"></div>\n<script type="module" src="/src/main.js"></script>\n'
    ),
    // react-dom/client is imported only inside the pre-bundled package, so the
    // entry crawl never sees it and only the optimizer reports the share.
    writeFile(
      path.join(root, 'src/main.js'),
      `import React from 'react';
import { mount } from 'mf-warm-mount';
import { Widget } from './Widget.js';
mount(document.getElementById('root'), React.createElement(Widget));
`
    ),
    writeFile(
      path.join(root, 'src/Widget.js'),
      `import React from 'react';
export function Widget() {
  return React.createElement('span', { id: 'widget' }, 'mounted ' + React.version);
}
`
    ),
    writeFile(
      path.join(mountPackage, 'package.json'),
      JSON.stringify({
        name: 'mf-warm-mount',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        peerDependencies: { react: '*', 'react-dom': '*' },
      })
    ),
    writeFile(
      path.join(mountPackage, 'index.js'),
      `import { createRoot } from 'react-dom/client';
export function mount(element, node) {
  createRoot(element).render(node);
}
`
    ),
  ]);
  return root;
}

async function startDevServer(
  root: string,
  cacheDir: string,
  options: Parameters<typeof federation>[0]
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = await createViteServer({
    root,
    cacheDir,
    configFile: false,
    logLevel: 'silent',
    plugins: [federation(options)],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') {
    await server.close();
    throw new Error('Vite HTTP server did not bind');
  }
  return { origin: `http://127.0.0.1:${address.port}`, close: () => server.close() };
}

async function waitForCommittedDep(cacheDir: string, dep: string): Promise<void> {
  const metadataPath = path.join(cacheDir, 'deps/_metadata.json');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(metadataPath) && (await readFile(metadataPath, 'utf8')).includes(`"${dep}"`)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The optimizer did not commit ${dep} to ${metadataPath}`);
}

async function loadWidget(origin: string): Promise<{ text: string | null; errors: string[] }> {
  const browser = await createBrowser();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    try {
      await page.waitForSelector('#widget', { timeout: 15_000 });
    } catch {
      return { text: null, errors };
    }
    return { text: await page.textContent('#widget'), errors };
  } finally {
    await browser.close();
  }
}

describe(`pre-bundled shared imports on a warm optimizer cache (Vite ${viteVersion})`, () => {
  for (const variant of [
    { name: 'exposes and remotes', federationName: 'warmCacheApp', hasRemotes: true },
    // Long enough that the virtual ids hash the owner key down.
    {
      name: 'exposes only, long name',
      federationName: 'warm-cache-checkout-micro-frontend',
      hasRemotes: false,
    },
  ]) {
    it(`mounts through react-dom/client after a restart (${variant.name})`, async () => {
      const root = await createFixture();
      const cacheDir = await mkdtemp(path.join(tmpdir(), 'mf-vite-warm-cache-'));
      cleanupTasks.push(() => rm(cacheDir, { recursive: true, force: true }));
      // Nothing listens on the remote; having `remotes` configured is enough.
      const remotePort = await getClosedPort();
      const createOptions = (): Parameters<typeof federation>[0] => ({
        name: variant.federationName,
        filename: 'remoteEntry.js',
        exposes: { './Widget': './src/Widget.js' },
        ...(variant.hasRemotes
          ? {
              remotes: {
                unusedRemote: {
                  type: 'module',
                  name: 'unusedRemote',
                  entry: `http://127.0.0.1:${remotePort}/remoteEntry.js`,
                },
              },
            }
          : {}),
        dts: false,
        shared: {
          react: { singleton: true },
          'react-dom': { singleton: true },
        },
      });

      const cold = await startDevServer(root, cacheDir, createOptions());
      try {
        const result = await loadWidget(cold.origin);
        expect(result).toEqual({ text: 'mounted 18.3.1', errors: [] });
        await waitForCommittedDep(cacheDir, 'mf-warm-mount');
      } finally {
        await cold.close();
      }

      // Same cache: Vite skips the dependency scan, so the optimizer's resolver
      // never runs and does not report react-dom/client.
      const warm = await startDevServer(root, cacheDir, createOptions());
      cleanupTasks.push(() => warm.close());
      expect(await loadWidget(warm.origin)).toEqual({ text: 'mounted 18.3.1', errors: [] });
    }, 90_000);
  }
});
