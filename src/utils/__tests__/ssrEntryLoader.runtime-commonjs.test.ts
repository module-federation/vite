import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleFederationRuntimePlugin } from '@module-federation/runtime';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import ssrEntryLoaderPlugin from '../ssrEntryLoader';

let createInstance: typeof import('@module-federation/runtime').createInstance;
const instances: ReturnType<typeof createInstance>[] = [];

beforeAll(async () => {
  // Match the default server build. The runtime reads this define at import time.
  vi.stubGlobal('FEDERATION_OPTIMIZE_NO_SNAPSHOT_PLUGIN', true);
  ({ createInstance } = await import('@module-federation/runtime'));
});

afterAll(() => {
  const federation = (
    globalThis as typeof globalThis & {
      __FEDERATION__?: { __INSTANCES__: typeof instances };
    }
  ).__FEDERATION__;
  if (federation) {
    federation.__INSTANCES__ = federation.__INSTANCES__.filter(
      (instance) => !instances.includes(instance)
    );
  }
  vi.unstubAllGlobals();
});

const manifestPath = '/static/mf-manifest.json';
const serverEntryPath = '/bundles/static/remoteEntry.js';
const producerName = 'server_container';
const container = "{ init() {}, get: async () => () => ({ default: 'server-widget' }) }";
const containerWithLazyGet = `{
  initialized: false,
  init() { this.initialized = true; },
  get get() {
    if (!this.initialized) throw new Error('get accessed before init');
    return async () => () => ({ default: 'server-widget' });
  }
}`;
const manifestRelativeEntry = () => ({
  ssrPublicPath: undefined,
  name: 'remoteEntry.js',
  path: '',
});

it.each([
  {
    label: 'an absolute SSR public path',
    entryPath: serverEntryPath,
    getSsrEntry: (origin: string) => ({
      ssrPublicPath: `${origin}/bundles/`,
      name: 'static/remoteEntry.js',
      path: '',
    }),
    source: `module.exports.${producerName} = ${container};`,
  },
  {
    label: 'an origin-relative SSR public path and an entry path',
    entryPath: serverEntryPath,
    getSsrEntry: () => ({ ssrPublicPath: '/bundles', name: 'remoteEntry.js', path: 'static' }),
    source: `module.exports.${producerName} = ${container};`,
  },
  {
    label: 'an absolute SSR entry URL',
    entryPath: serverEntryPath,
    getSsrEntry: (origin: string) => ({
      ssrPublicPath: '/unused/',
      name: `${origin}${serverEntryPath}`,
      path: '',
    }),
    source: `module.exports.${producerName} = ${container};`,
  },
  {
    label: 'a manifest-relative SSR entry with direct exports',
    entryPath: '/static/remoteEntry.js',
    getSsrEntry: manifestRelativeEntry,
    source: `module.exports = ${container};`,
  },
  {
    label: 'a direct export whose get accessor requires initialization',
    entryPath: '/static/remoteEntry.js',
    getSsrEntry: manifestRelativeEntry,
    source: `module.exports = ${containerWithLazyGet};
      module.exports.${producerName} = {
        init() {},
        get: async () => () => ({ default: 'named-widget' })
      };`,
  },
  {
    label: 'a named export whose get accessor requires initialization',
    entryPath: '/static/remoteEntry.js',
    getSsrEntry: manifestRelativeEntry,
    source: `module.exports.${producerName} = ${containerWithLazyGet};`,
  },
])('loads CommonJS through a manifest with $label', async ({ entryPath, getSsrEntry, source }) => {
  const requests: string[] = [];
  let origin: string;
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url === manifestPath) {
      const { ssrPublicPath, ...ssrRemoteEntry } = getSsrEntry(origin);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          id: producerName,
          name: producerName,
          metaData: {
            globalName: producerName,
            publicPath: `${origin}/static/`,
            ssrPublicPath,
            remoteEntry: { name: 'browser.js', path: '', type: 'global' },
            ssrRemoteEntry: { ...ssrRemoteEntry, type: 'commonjs-module' },
          },
        })
      );
    } else if (request.url === entryPath) {
      response.setHeader('content-type', 'application/javascript');
      response.end(source);
    } else {
      response.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    origin = `http://127.0.0.1:${address.port}`;
    const entry = `${origin}${manifestPath}`;
    const loader = ssrEntryLoaderPlugin();
    const loadEntry = vi.spyOn(loader, 'loadEntry');
    const host = createInstance({
      name: `cjs-host-${address.port}`,
      remotes: [{ name: 'remote', alias: 'widget', entry, entryGlobalName: 'host_key' }],
      plugins: [loader as unknown as ModuleFederationRuntimePlugin],
    });
    instances.push(host);

    await expect(host.loadRemote('widget/Widget')).resolves.toEqual({ default: 'server-widget' });
    expect(loadEntry).toHaveBeenCalledWith(
      expect.objectContaining({ remoteInfo: expect.objectContaining({ entry }) })
    );
    expect(requests).toEqual([`GET ${manifestPath}`, `GET ${entryPath}`]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('uses the configured global name for a direct local CommonJS entry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mf-vite-cjs-'));
  try {
    const entry = join(directory, 'remoteEntry.ssr.js');
    await writeFile(entry, `module.exports.${producerName} = ${container};`);
    const result = await ssrEntryLoaderPlugin().loadEntry({
      remoteInfo: { name: 'remote', entry, entryGlobalName: producerName, type: 'commonjs-module' },
    });
    expect(result).toEqual({ init: expect.any(Function), get: expect.any(Function) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
