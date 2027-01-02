import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { version } from 'vite';
import { describe, expect, onTestFinished } from 'vitest';
import { getOrigin } from '../helpers/browser';
import { test as base, type SsrAppOptions } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

const shopFiles = {
  'entry-server.js': `
    import { loadRemote } from '@module-federation/runtime';
    export const render = async () => (await loadRemote('catalog/product')).product;`,
};

const test = base.extend('catalog', { scope: 'file' }, ({ sharedSsrApp }) =>
  sharedSsrApp({
    files: { 'product.js': `export const product = 'Lamp';` },
    federation: { name: 'catalog', manifest: true, exposes: { './product': './product.js' } },
  })
);

/** Serves a remote that can stop answering. */
async function startProxy(target: string) {
  const state = { isHanging: false };

  const server = createServer(async (request, response) => {
    if (state.isHanging) return;
    const { ok, headers, body } = await fetch(target + request.url, { method: request.method });
    response.writeHead(ok ? 200 : 404, { 'content-type': headers.get('content-type') ?? '' });
    for await (const chunk of body ?? []) response.write(chunk);
    response.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });

  return Object.assign(state, { origin: getOrigin(server) });
}

describe.for(['temp-file', 'vm'] as const)('the "%s" strategy', (strategy) => {
  test('renders while a remote does not answer', async ({ ssrApp, catalog }) => {
    const proxy = await startProxy(catalog.origin);

    const shop = await ssrApp({
      files: shopFiles,
      federation: { name: 'shop', ssrEntryLoader: { strategy, maxAgeMs: 0, fetchTimeoutMs: 1000 } },
      remotes: { catalog: { ...proxy, entry: 'mf-manifest.json' } },
    });

    expect(await shop.render()).toBe('Lamp');

    proxy.isHanging = true;

    expect(await shop.render()).toBe('Lamp');
  });

  test.fails('stops waiting for a remote that never answered', async ({ ssrApp, catalog }) => {
    const proxy = await startProxy(catalog.origin);
    proxy.isHanging = true;

    const shop = await ssrApp({
      files: shopFiles,
      federation: { name: 'shop', ssrEntryLoader: { strategy, fetchTimeoutMs: 100 } },
      remotes: { catalog: proxy },
    });

    const render = shop.render().catch(() => 'stopped');

    expect(await Promise.race([render, setTimeout(3000, 'waiting')])).toBe('stopped');
  });

  test('does not load a remote that is too large', async ({ ssrApp, catalog }) => {
    const shop = await ssrApp({
      files: shopFiles,
      federation: { name: 'shop', ssrEntryLoader: { strategy, fetchMaxBytes: 1000 } },
      remotes: { catalog },
    });

    await expect(shop.render()).rejects.toThrow('1000-byte limit');
  });
});

test.fails('does not run code from an insecure address', async ({ ssrApp, catalog }) => {
  // Reaches this machine like 127.0.0.1, but is not a loopback address.
  const origin = catalog.origin.replace('127.0.0.1', '0.0.0.0');

  const shop = await ssrApp({
    files: shopFiles,
    federation: { name: 'shop' },
    remotes: { catalog: { ...catalog, origin } },
  });

  catalog.requests.length = 0;

  await shop.render().catch(() => {});

  expect(catalog.requests).toEqual([]);
});

describe('a remote that bundles its dependencies', () => {
  const native = (owner: string, directory?: string) =>
    pkg(
      'native',
      { version: '1.0.0', type: 'module', exports: './index.js' },
      { 'index.js': `export const owner = '${owner}';` },
      directory
    );

  const remote: SsrAppOptions = {
    files: {
      ...native('catalog'),
      'product.js': `export { owner as product } from 'native';`,
    },
    federation: { name: 'catalog', exposes: { './product': './product.js' } },
    viteConfig: { ssr: { noExternal: true } },
  };

  test('needs no packages on the server', async ({ ssrApp }) => {
    const catalog = await ssrApp(remote);

    const shop = await ssrApp({
      files: shopFiles,
      federation: { name: 'shop' },
      remotes: { catalog },
    });

    expect(await shop.render()).toBe('catalog');
  });

  const runtimeTest = Number.parseInt(version) < 8 ? test.fails : test;

  runtimeTest('has the runtime in its entry', async ({ ssrApp }) => {
    const { outDir } = await ssrApp(remote);

    const entry = await readFile(path.join(outDir, 'remoteEntry.ssr.js'), 'utf8');
    expect(entry).not.toMatch(/from\s*["']@module-federation\//);
  });

  test.fails('uses its ssrExternals from the server', async ({ ssrApp }) => {
    const federation = { ...remote.federation, ssrExternals: ['native'] };
    const catalog = await ssrApp({ ...remote, federation });

    const shop = await ssrApp({
      files: { ...shopFiles, ...native('server', '../node_modules') },
      federation: { name: 'shop' },
      remotes: { catalog },
    });

    expect(await shop.render()).toBe('server');
  });
});
