import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { build, createServer, version as viteVersion, type Plugin, type ViteDevServer } from 'vite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { federation } from '../src';
import { getPackageDetectionCwd } from '../src/utils/packageUtils';
import { getBuildOutput } from './helpers/build';
import { bundledDev, createFederationTest, createViteConfig } from './helpers/federation';

const viteMajor = Number.parseInt(viteVersion, 10);

const configured = (name: string, entry = `http://127.0.0.1:9/${name}/remoteEntry.js`) => ({
  [name]: { name, type: 'module', entry },
});
const VALUE = { 'value.js': 'export const value = "local";\n' };
const EXPOSE = { './value': './value.js' };

/** Collects every server that starts from a config, also after restarts. */
function trackServers() {
  const servers: ViteDevServer[] = [];
  const plugin: Plugin = {
    name: 'track-servers',
    configureServer(server) {
      servers.push(server);
    },
  };
  return { servers, plugin };
}

const isClosed = ({ watcher }: ViteDevServer) => (watcher as unknown as { closed: boolean }).closed;

function collectWarnings() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  return () =>
    warn.mock.calls
      .map((args) => args.join(' '))
      .filter((text) => /local remote|localRemotes/i.test(text));
}

// Vite's bundled dev does not support local remotes. The plugin warns and ignores them.
describe.skipIf(bundledDev)(`experiments.localRemotes (Vite ${viteVersion})`, () => {
  it('closes the servers of local remotes with the host and when the host restarts', async () => {
    const { devApp, localRemote } = await createFederationTest();
    const { servers, plugin } = trackServers();
    // Vite 5 can keep writing the runtime pre-bundle after these servers close.
    plugin.config = {
      order: 'post',
      handler(config) {
        config.optimizeDeps = { noDiscovery: true };
      },
    };
    for (const name of ['catalog', 'cart']) {
      await localRemote({
        files: VALUE,
        viteConfig: { plugins: [plugin] },
        federation: { name, exposes: EXPOSE },
      });
    }
    const { origin, server } = await devApp({
      federation: {
        name: 'host',
        remotes: { ...configured('catalog'), ...configured('cart') },
        experiments: { localRemotes: { catalog: '../catalog', cart: '../cart' } },
      },
    });
    // Not the entry: Vite 5-7 hang when they restart while they optimize the dependencies of one.
    const getStatus = async (alias: string, file = 'value.js') =>
      (await fetch(`${server.resolvedUrls!.local[0]}__mf_remote__/${alias}/${file}`)).status;

    expect(origin).toBe(new URL(server.resolvedUrls!.local[0]).origin);
    expect(await Promise.all([getStatus('catalog'), getStatus('cart')])).toEqual([200, 200]);
    expect(await getStatus('catalog', 'missing')).toBe(404);
    expect(servers.map(isClosed)).toEqual([false, false]);

    await server.restart();
    expect(servers.map(isClosed)).toEqual([true, true, false, false]);
    expect(await Promise.all([getStatus('catalog'), getStatus('cart')])).toEqual([200, 200]);

    await server.close();
    expect(servers.map(isClosed)).toEqual([true, true, true, true]);
  }, 60_000);

  it('serves the entry under the same URL when a local remote restarts', async () => {
    const { devApp, localRemote } = await createFederationTest();
    const createCatalog = (filename: string, plugins: Plugin[] = []) =>
      localRemote({
        files: VALUE,
        // Vite 5-7 hang when they restart before they optimized the dependencies they discovered.
        viteConfig: { plugins, optimizeDeps: { noDiscovery: true } },
        federation: { name: 'catalog', exposes: EXPOSE, filename },
      });
    await createCatalog('first.js');
    const { origin } = await devApp({
      federation: {
        name: 'host',
        remotes: configured('catalog'),
        experiments: { localRemotes: { catalog: '../catalog' } },
      },
    });
    const getStatus = async (file: string) =>
      (await fetch(`${origin}/__mf_remote__/catalog/${file}`)).status;

    expect(await getStatus('remoteEntry.js')).toBe(200);
    expect(await getStatus('first.js')).toBe(200);

    // Vite restarts the remote because this writes its vite.config.js.
    await createCatalog('second.js');
    await expect.poll(() => getStatus('second.js'), { timeout: 15_000 }).toBe(200);
    expect(await getStatus('remoteEntry.js')).toBe(200);
    expect(await getStatus('first.js')).toBe(404);

    // Vite keeps the running server when a restart fails.
    const configResolved = vi.fn(() => {
      throw new Error('broken plugin');
    });
    await createCatalog('third.js', [{ name: 'broken', configResolved }]);
    await vi.waitFor(() => expect(configResolved).toHaveBeenCalled(), 15_000);
    expect(await getStatus('remoteEntry.js')).toBe(200);
  }, 60_000);

  it('runs local remotes in the HTTP server of a host in middleware mode', async () => {
    const { localRemote } = await createFederationTest();
    const { root } = await localRemote({
      files: VALUE,
      federation: { name: 'catalog', exposes: EXPOSE },
    });
    const httpServer = createHttpServer();
    const host = await createServer({
      ...createViteConfig({
        root: path.dirname(root),
        federation: {
          name: 'host',
          remotes: configured('catalog'),
          experiments: { localRemotes: { catalog: 'catalog' } },
        },
      }),
      configFile: false,
      server: { middlewareMode: { server: httpServer }, hmr: { server: httpServer } },
    });
    onTestFinished(async () => {
      await host.close();
      httpServer.close();
    });
    httpServer.on('request', host.middlewares).listen(0, '127.0.0.1');
    await once(httpServer, 'listening');

    const { port } = httpServer.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/__mf_remote__/catalog/value.js`);
    expect(await response.text()).toContain('"local"');
  }, 60_000);

  it('leaves HMR off for a local remote that turns it off', async () => {
    const { devApp, localRemote } = await createFederationTest();
    const { servers, plugin } = trackServers();
    await localRemote({
      files: VALUE,
      viteConfig: { plugins: [plugin], server: { hmr: false } },
      federation: { name: 'catalog', exposes: EXPOSE },
    });
    const { server } = await devApp({
      federation: {
        name: 'host',
        remotes: configured('catalog'),
        experiments: { localRemotes: { catalog: '../catalog' } },
      },
    });
    expect(servers.map(({ config }) => config.server.hmr)).toEqual([false]);
    expect(server.config.server.hmr).not.toBe(false);
    // Otherwise Vite opens a port for the socket. Before Vite 8.1, `ws` has no `server`.
    const [{ ws }] = servers.map(({ config }) => config.server);
    if (viteMajor >= 8) expect(ws && ws.server === server.httpServer).toBe(true);
    else expect(ws).toBe(false);
  }, 60_000);

  it('serves a local remote that turns on experimental.bundledDev', async () => {
    const { devApp, localRemote } = await createFederationTest();
    await localRemote({
      files: VALUE,
      // Vite 5-7 hang when they close before they optimized the dependencies they discovered.
      viteConfig: { experimental: { bundledDev: true }, optimizeDeps: { noDiscovery: true } },
      federation: { name: 'catalog', exposes: EXPOSE },
    });
    const { origin } = await devApp({
      federation: {
        name: 'host',
        remotes: configured('catalog'),
        experiments: { localRemotes: { catalog: '../catalog' } },
      },
    });

    const response = await fetch(`${origin}/__mf_remote__/catalog/remoteEntry.js`);
    expect(response.status).toBe(200);
  }, 60_000);

  it('answers with the error of a file that Vite cannot transform', async () => {
    const { devApp, localRemote } = await createFederationTest();
    await localRemote({
      files: { ...VALUE, 'broken.ts': 'const a: = 1;\n' },
      federation: { name: 'catalog', exposes: EXPOSE },
    });
    const { origin } = await devApp({
      federation: {
        name: 'host',
        remotes: configured('catalog'),
        experiments: { localRemotes: { catalog: '../catalog' } },
      },
    });
    const response = await fetch(`${origin}/__mf_remote__/catalog/broken.ts`);
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('broken.ts');
  }, 60_000);

  it('scans the dependencies of every app from its own directory', async () => {
    const { devApp, localRemote } = await createFederationTest();
    const scans = new Map<string, string>();
    // One instance for all configs, like a plugin from a module that a monorepo shares.
    const plugin: Plugin = {
      name: 'track-scans',
      enforce: 'pre',
      resolveId(id, importer, options) {
        if (id !== './scanned.js' || !Reflect.get(options, 'scan')) return;
        scans.set(path.basename(path.dirname(importer!)), path.basename(getPackageDetectionCwd()));
      },
    };
    const files = {
      'index.html': '<script type="module" src="/value.js"></script>\n',
      'value.js': `import './scanned.js';\n`,
      'scanned.js': '',
    };
    const viteConfig = { plugins: [plugin] };
    for (const name of ['catalog', 'cart']) {
      await localRemote({ files, viteConfig, federation: { name, exposes: EXPOSE } });
    }
    await devApp({
      files,
      viteConfig,
      federation: {
        name: 'host',
        remotes: { ...configured('catalog'), ...configured('cart') },
        experiments: { localRemotes: { catalog: '../catalog', cart: '../cart' } },
      },
    });
    await vi.waitFor(() => expect(scans.size).toBe(3), 15_000);
    for (const [directory, scannedFrom] of scans) expect(scannedFrom).toBe(directory);
  }, 60_000);

  it('explains why a local remote does not start and closes the others', async () => {
    const { devApp, localRemote } = await createFederationTest();
    const { servers, plugin } = trackServers();
    await localRemote({
      files: VALUE,
      // The missing sibling closes this server immediately. Finish pre-bundling during startup.
      viteConfig: { plugins: [plugin], optimizeDeps: { noDiscovery: true } },
      federation: { name: 'catalog', exposes: EXPOSE },
    });
    await localRemote({ federation: { name: 'empty' } });
    await localRemote({
      files: VALUE,
      viteConfig: { plugins: [federation({ name: 'shop', exposes: EXPOSE, dts: false })] },
      federation: { name: 'admin', exposes: EXPOSE },
    });
    const broken = await localRemote({ federation: { name: 'broken' } });
    await broken.writeFiles({ 'vite.config.js': 'throw new Error("broken config");\n' });
    const noConfig = await localRemote({ federation: { name: 'bare' } });
    await noConfig.writeFiles({ 'nested/package.json': '{}' });

    const start = (localRemotes: Record<string, string>) =>
      devApp({
        federation: {
          name: 'host',
          remotes: Object.assign({}, ...Object.keys(localRemotes).map((name) => configured(name))),
          experiments: { localRemotes },
        },
      });

    await expect(start({ catalog: '../catalog', cart: '../missing' })).rejects.toThrow(
      /Local remote "cart" \(.*missing\) failed to start: the directory does not exist\. Paths are relative to the Vite root/
    );
    expect(servers.map(isClosed)).toEqual([true]);
    await expect(start({ bare: '../bare/nested' })).rejects.toThrow('has no vite.config file');
    await expect(start({ broken: '../broken' })).rejects.toThrow(
      /Local remote "broken" .* failed to start: broken config/
    );
    await expect(start({ empty: '../empty' })).rejects.toThrow(
      'no federation() plugin with `exposes`'
    );
    await expect(start({ several: '../admin' })).rejects.toThrow(
      'none has the name of the remote, "several": admin, shop.'
    );
    await expect(
      devApp({
        federation: {
          name: 'host',
          remotes: configured('catalog'),
          experiments: { localRemotes: { catalogue: '../catalog' } },
        },
      })
    ).rejects.toThrow('not in remotes: catalogue. Configured remotes: catalog.');
  }, 60_000);

  it('keeps the configured entries where local remotes cannot run', async () => {
    const { devApp, localRemote } = await createFederationTest();
    const { servers, plugin } = trackServers();
    const warnings = collectWarnings();
    const { root } = await localRemote({
      files: VALUE,
      viteConfig: { plugins: [plugin] },
      federation: { name: 'catalog', exposes: EXPOSE },
    });
    const federation = {
      name: 'host',
      remotes: configured('catalog'),
      experiments: { localRemotes: { catalog: root } },
    };

    const middlewareServer = await createServer({
      ...createViteConfig({ root: path.dirname(root), federation }),
      server: { middlewareMode: true, hmr: false, ws: false },
    } as Parameters<typeof createServer>[0]);
    await middlewareServer.close();
    expect(warnings()).toEqual([expect.stringContaining('middleware mode')]);

    if (viteMajor >= 8) {
      await devApp({ federation, viteConfig: { experimental: { bundledDev: true } } });
      expect(warnings()).toEqual([
        expect.stringContaining('middleware mode'),
        expect.stringContaining('experimental.bundledDev is not supported'),
      ]);
    }
    expect(servers).toEqual([]);
  }, 60_000);

  // The plugin supports SSR in dev from Vite 8.
  it.runIf(viteMajor >= 8)(
    'loads the configured entry on the server',
    async () => {
      const { devApp, localRemote } = await createFederationTest();
      const warnings = collectWarnings();
      const { root } = await localRemote({
        files: VALUE,
        federation: { name: 'catalog', exposes: EXPOSE },
      });
      const host = await devApp({
        files: { 'entry.js': `export const load = () => import('catalog/value');\n` },
        federation: {
          name: 'host',
          remotes: { catalog: { ...configured('catalog').catalog, type: 'var' } },
          experiments: { localRemotes: { catalog: root } },
        },
      });

      const { load } = await host.server.ssrLoadModule('/entry.js');
      await expect(load()).rejects.toThrow();
      const { __FEDERATION__ } = globalThis as unknown as {
        __FEDERATION__: {
          __INSTANCES__: {
            options: { name: string; remotes: { entry: string; type: string }[] };
          }[];
        };
      };
      const instance = __FEDERATION__.__INSTANCES__.find(({ options }) =>
        options.name.includes('host')
      );
      expect(instance?.options.remotes).toMatchObject([
        { entry: 'http://127.0.0.1:9/catalog/remoteEntry.js', type: 'var' },
      ]);
      expect(warnings()).toEqual([
        expect.stringContaining(
          'SSR loads "catalog" from http://127.0.0.1:9/catalog/remoteEntry.js'
        ),
      ]);
    },
    60_000
  );

  it('does not change the build', async () => {
    const { localRemote } = await createFederationTest();
    const { root } = await localRemote({
      files: { 'main.js': `import('catalog/value').then(console.log);\n` },
      federation: { name: 'host' },
    });
    const buildHost = async (localRemotes?: Record<string, string>) => {
      const config = createViteConfig({
        root,
        federation: {
          name: 'host',
          remotes: configured('catalog'),
          dev: { remoteHmr: true },
          ...(localRemotes ? { experiments: { localRemotes } } : {}),
        },
        viteConfig: { build: { write: false } },
      });
      const { output } = getBuildOutput(await build({ ...config, configFile: false }));
      // Each instance in this process gets a number, which also changes the hashes of the files.
      const normalize = (text: string) =>
        text.replace(/__mf_owner__\d__/g, '').replace(/-[\w-]{8}\.js/g, '.js');
      return output.map((file) => ({
        file: normalize(file.fileName),
        source: normalize(file.type === 'chunk' ? file.code : String(file.source)),
      }));
    };

    expect(await buildHost({ catalog: './does-not-exist' })).toEqual(await buildHost());
  }, 60_000);
});
