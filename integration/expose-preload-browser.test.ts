import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildFixtureTo,
  createBrowser,
  serveDirectory,
  type StaticServer,
} from './helpers/browser';
import { FIXTURES } from './helpers/build';

const ROUND_TRIP_MS = 200;

const exposedModule = (file: string) => path.resolve(FIXTURES, 'chained-expose-remote', file);

describe('static imports of an exposed module', () => {
  let workspace: string;
  let remote: StaticServer;
  let host: StaticServer;
  let browser: Awaited<ReturnType<typeof createBrowser>>;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mf-expose-preload-'));
    const remoteDir = path.join(workspace, 'remote');
    const hostDir = path.join(workspace, 'host');

    await buildFixtureTo('chained-expose-remote', remoteDir, {
      name: 'chainedExposeRemote',
      filename: 'remoteEntry.js',
      exposes: {
        './First': exposedModule('first.js'),
        './Second': exposedModule('second.js'),
        './Third': exposedModule('third.js'),
      },
      dts: false,
    });

    remote = await serveDirectory(remoteDir);

    await mkdir(hostDir);
    await writeFile(
      path.join(hostDir, 'index.html'),
      `<!doctype html>
<script type="module">
  const container = await import('${remote.origin}/remoteEntry.js');
  await container.init({});
  const factory = await container.get('./First');
  window.__result = factory().value;
</script>`
    );

    host = await serveDirectory(hostDir);

    browser = await createBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await host?.close();
    await remote?.close();
    await rm(workspace, { recursive: true, force: true });
  }, 60_000);

  it('are requested together with it, once, and without the chunks of other exposes', async () => {
    const tab = await browser.newPage();

    const cdp = await tab.context().newCDPSession(tab);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: ROUND_TRIP_MS,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });

    const requests: { name: string; start: number }[] = [];
    tab.on('request', (request) => {
      const name = /\/(first|second|third|middle|deep)[^/]*\.js$/.exec(request.url())?.[1];

      if (name) requests.push({ name, start: Date.now() });
    });

    await tab.goto(`${host.origin}/index.html`);
    await tab.waitForFunction(() => '__result' in window, null, { timeout: 15_000 });

    expect(await tab.evaluate(() => (window as any).__result)).toBe('first middle deep');
    expect(requests.map(({ name }) => name).sort()).toEqual(['deep', 'first', 'middle']);

    const starts = requests.map(({ start }) => start);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(ROUND_TRIP_MS);
  }, 30_000);
});

describe('CSS shared by several exposed modules', () => {
  it('is loaded without requesting a script the build removed', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'mf-expose-preload-css-'));
    const outDir = path.join(workspace, 'dist');
    let server: StaticServer | undefined;
    let browser: Awaited<ReturnType<typeof createBrowser>> | undefined;

    try {
      await buildFixtureTo('shared-css-remote', outDir, {
        name: 'sharedCssRemote',
        filename: 'remoteEntry.js',
        exposes: { './A': './a.js', './B': './b.js' },
        dts: false,
      });

      await writeFile(
        path.join(outDir, 'host.html'),
        `<!doctype html>
<script type="module">
  const container = await import('./remoteEntry.js');
  await container.init({});
  const factory = await container.get('./A');
  window.__result = factory().default;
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

      expect(await page.evaluate(() => (window as any).__result)).toBe('A');
      expect(missing).toEqual([]);
    } finally {
      await browser?.close();
      await server?.close();
      await rm(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('a share the host provides to an exposed module', () => {
  it('is used without requesting the local fallback', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'mf-expose-preload-share-'));
    const outDir = path.join(workspace, 'dist');
    let server: StaticServer | undefined;
    let browser: Awaited<ReturnType<typeof createBrowser>> | undefined;

    try {
      await buildFixtureTo('host-provided-share-remote', outDir, {
        name: 'hostProvidedShareRemote',
        filename: 'remoteEntry.js',
        hostInitInjectLocation: 'entry',
        shareStrategy: 'loaded-first',
        exposes: { './Widget': './widget.js' },
        remotes: {
          other: { name: 'other', entry: 'http://localhost:1/remoteEntry.js', type: 'module' },
        },
        shared: { 'ui-kit': { singleton: true } },
        dts: false,
      });

      await writeFile(
        path.join(outDir, 'host.html'),
        `<!doctype html>
<script type="module">
  const uiKit = { provider: 'host' };
  const container = await import('./remoteEntry.js');
  await container.init({
    'ui-kit': {
      '1.0.0': {
        version: '1.0.0',
        from: 'host',
        scope: ['default'],
        useIn: [],
        deps: [],
        loaded: true,
        strategy: 'loaded-first',
        shareConfig: { singleton: true, requiredVersion: '^1.0.0' },
        lib: () => uiKit,
        get: async () => () => uiKit,
      },
    },
  });
  const factory = await container.get('./Widget');
  window.__result = factory().render();
</script>`
      );

      server = await serveDirectory(outDir);
      browser = await createBrowser();
      const page = await browser.newPage();

      const fallbackRequests: string[] = [];
      page.on('request', (request) => {
        if (request.url().includes('__prebuild__')) fallbackRequests.push(request.url());
      });

      await page.goto(`${server.origin}/host.html`);
      await page.waitForFunction(() => '__result' in window, null, { timeout: 15_000 });
      await page.waitForLoadState('networkidle');

      expect(await page.evaluate(() => (window as any).__result)).toBe('host');
      expect(fallbackRequests).toEqual([]);
    } finally {
      await browser?.close();
      await server?.close();
      await rm(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
