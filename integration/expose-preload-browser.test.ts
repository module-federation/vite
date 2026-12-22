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
