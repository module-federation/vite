import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildFixtureTo,
  createBrowser,
  serveDirectory,
  type StaticServer,
} from './helpers/browser';
import { FIXTURES } from './helpers/build';

const ROUND_TRIP_MS = 200;

function hostScript(manifest: string, sharedPackages: string[]) {
  return `
    import { createInstance } from '@module-federation/runtime';

    const shared = Object.fromEntries(
      ${JSON.stringify(sharedPackages)}.map((name) => [
        name,
        { version: '1.0.0', lib: () => ({ describe: () => 'host-' + name }) },
      ])
    );

    const host = createInstance({
      name: 'manifestHost',
      remotes: [{ name: 'chainedRemote', type: 'module', entry: ${JSON.stringify(manifest)} }],
      shared,
    });

    host.loadRemote('chainedRemote/Module').then(({ value }) => {
      window.__result = value;
    });
  `;
}

describe('share wrappers of an expose loaded through a manifest', () => {
  let workspace: string;
  let remote: StaticServer;
  let host: StaticServer;
  let exposeFile: string;
  let wrapperFiles: string[];
  let providerFiles: string[];
  let browser: Awaited<ReturnType<typeof createBrowser>>;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(import.meta.dirname, '.manifest-share-wrapper-'));
    const remoteDir = path.join(workspace, 'remote');
    const hostRoot = path.join(workspace, 'host');

    await buildFixtureTo('chained-shares-remote', remoteDir, {
      name: 'chainedRemote',
      filename: 'remoteEntry.js',
      manifest: true,
      exposes: {
        './Module': path.resolve(FIXTURES, 'chained-shares-remote', 'exposed-module.js'),
      },
      shared: { alpha: {}, beta: {}, gamma: {} },
      dts: false,
    });

    const files = await readdir(path.join(remoteDir, 'assets'));
    exposeFile = files.find((file) => file.startsWith('exposed-module'))!;
    wrapperFiles = files.filter((file) => file.includes('__loadShare__'));
    providerFiles = files.filter((file) => file.includes('__prebuild__'));

    remote = await serveDirectory(remoteDir);

    await mkdir(hostRoot);
    const pages = { 'provides-all': ['alpha', 'beta', 'gamma'], 'provides-none': [] };
    for (const [page, sharedPackages] of Object.entries(pages)) {
      const script = hostScript(`${remote.origin}/mf-manifest.json`, sharedPackages);
      await writeFile(path.join(hostRoot, `${page}.js`), script);
      await writeFile(
        path.join(hostRoot, `${page}.html`),
        `<!doctype html><script type="module" src="/${page}.js"></script>`
      );
    }

    await build({
      root: hostRoot,
      logLevel: 'silent',
      build: {
        rollupOptions: {
          input: Object.keys(pages).map((page) => path.join(hostRoot, `${page}.html`)),
        },
      },
    });
    host = await serveDirectory(path.join(hostRoot, 'dist'));

    browser = await createBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await host?.close();
    await remote?.close();
    await rm(workspace, { recursive: true, force: true });
  }, 60_000);

  async function load(page: string) {
    const tab = await browser.newPage();

    const cdp = await tab.context().newCDPSession(tab);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: ROUND_TRIP_MS,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });

    const requested = new Map<string, number>();
    tab.on('request', (request) => requested.set(path.basename(request.url()), Date.now()));

    await tab.goto(`${host.origin}/${page}.html`);
    await tab.waitForFunction(() => '__result' in window, null, { timeout: 15_000 });
    const result = await tab.evaluate(() => (window as any).__result);
    await tab.close();

    return { requested, result };
  }

  it('requests the wrappers together with the expose', async () => {
    const { requested, result } = await load('provides-all');

    expect(wrapperFiles.length).toBeGreaterThan(0);

    const wrappers = wrapperFiles.filter((file) => requested.has(file));
    expect(wrappers.length).toBeGreaterThan(0);

    for (const file of wrappers) {
      expect(requested.get(file)! - requested.get(exposeFile)!).toBeLessThan(ROUND_TRIP_MS);
    }

    expect(result).toBe('host-gamma');
  }, 30_000);

  it('does not download a provider the host supplies', async () => {
    const { requested } = await load('provides-all');

    expect(providerFiles).toHaveLength(3);
    expect(providerFiles.filter((file) => requested.has(file))).toEqual([]);
  }, 30_000);

  it('falls back to the local providers when the host supplies none', async () => {
    const { requested, result } = await load('provides-none');

    expect(providerFiles.filter((file) => requested.has(file))).toEqual(providerFiles);
    expect(result).toBe('alpha beta gamma');
  }, 30_000);
});
