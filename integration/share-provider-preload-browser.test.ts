import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { federation } from '../src';
import {
  buildFixtureTo,
  createBrowser,
  serveDirectory,
  type StaticServer,
} from './helpers/browser';
import { FIXTURES } from './helpers/build';

const ROUND_TRIP_MS = 200;

const remoteOptions = {
  name: 'chainedRemote',
  filename: 'remoteEntry.js',
  exposes: {
    './Module': path.resolve(FIXTURES, 'chained-shares-remote', 'exposed-module.js'),
  },
  shared: { alpha: {}, beta: {}, gamma: {} },
  dts: false,
} satisfies Parameters<typeof federation>[0];

const hostAlpha = `{
  alpha: {
    '1.0.1': {
      from: 'host',
      loaded: true,
      lib: () => ({ describe: () => 'host-alpha' }),
      get: async () => () => ({ describe: () => 'host-alpha' }),
      shareConfig: { singleton: false, requiredVersion: '^1.0.0' },
    },
  },
}`;

function hostPage(remoteEntry: string, scope: string) {
  return `<!doctype html>
<script type="module">
  const container = await import(${JSON.stringify(remoteEntry)});
  await container.init(${scope});
  const factory = await container.get('./Module');
  window.__result = { value: factory().value, evaluated: globalThis.__evaluated.sort() };
</script>`;
}

describe('local share providers of a remote', () => {
  let workspace: string;
  let remote: StaticServer;
  let host: StaticServer;
  let providerFiles: string[];
  let browser: Awaited<ReturnType<typeof createBrowser>>;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mf-share-preload-'));
    const remoteDir = path.join(workspace, 'remote');
    const hostDir = path.join(workspace, 'host');

    await buildFixtureTo('chained-shares-remote', remoteDir, remoteOptions);

    providerFiles = (await readdir(path.join(remoteDir, 'assets'))).filter((file) =>
      /__prebuild__(alpha|beta|gamma)__/.test(file)
    );

    remote = await serveDirectory(remoteDir);

    await mkdir(hostDir);
    const remoteEntry = `${remote.origin}/remoteEntry.js`;
    await writeFile(path.join(hostDir, 'empty.html'), hostPage(remoteEntry, '{}'));
    await writeFile(path.join(hostDir, 'alpha.html'), hostPage(remoteEntry, hostAlpha));
    host = await serveDirectory(hostDir);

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

    await tab.goto(`${host.origin}/${page}`);
    await tab.waitForFunction(() => '__result' in window, null, { timeout: 15_000 });
    const result = await tab.evaluate(() => (window as any).__result);
    await tab.close();

    return { requested, result };
  }

  it('requests every provider in one round trip and evaluates each once', async () => {
    const { requested, result } = await load('empty.html');

    expect(providerFiles).toHaveLength(3);

    const starts = providerFiles.map((file) => requested.get(file)!);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(ROUND_TRIP_MS);

    expect(result).toEqual({ value: 'alpha beta gamma', evaluated: ['alpha', 'beta', 'gamma'] });
  }, 30_000);

  it('does not download a provider the host supplies', async () => {
    const { requested, result } = await load('alpha.html');

    const alpha = providerFiles.find((file) => file.includes('__prebuild__alpha__'))!;
    expect(requested.has(alpha)).toBe(false);
    expect(result).toEqual({ value: 'host-alpha beta gamma', evaluated: ['beta', 'gamma'] });
  }, 30_000);
});

describe('CSS shared by several local share providers', () => {
  it('is loaded without requesting a script the build removed', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'mf-share-preload-css-'));
    let server: StaticServer | undefined;
    let browser: Awaited<ReturnType<typeof createBrowser>> | undefined;

    try {
      await buildFixtureTo('styled-shares-remote', outDir, {
        name: 'styledRemote',
        filename: 'remoteEntry.js',
        exposes: { './Module': './exposed-module.js' },
        shared: { base: {}, card: {}, dialog: {} },
        dts: false,
      });

      await writeFile(
        path.join(outDir, 'host.html'),
        `<!doctype html>
<script type="module">
  const container = await import('./remoteEntry.js');
  await container.init({});
  const factory = await container.get('./Module');
  window.__result = factory().value;
</script>`
      );

      server = await serveDirectory(outDir);
      browser = await createBrowser();
      const page = await browser.newPage();

      const missing: string[] = [];
      page.on('response', (response) => {
        if (response.status() === 404) missing.push(response.url());
      });

      await page.goto(`${server.origin}/host.html`);
      await page.waitForFunction(() => '__result' in window, null, { timeout: 15_000 });
      await page.waitForLoadState('networkidle');

      expect(await page.evaluate(() => (window as any).__result)).toBe('base card base dialog');
      expect(missing).toEqual([]);
    } finally {
      await browser?.close();
      await server?.close();
      await rm(outDir, { recursive: true, force: true });
    }
  }, 60_000);
});
