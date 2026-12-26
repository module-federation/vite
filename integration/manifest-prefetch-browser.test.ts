import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildFixtureTo, createBrowser, serveDirectory } from './helpers/browser';

it('requests a manifest and its remote entry once, before host init', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'mf-manifest-prefetch-'));
  const [remoteDir, hostDir] = ['remote', 'host'].map((name) => path.join(workspace, name));
  const servers: Array<Awaited<ReturnType<typeof serveDirectory>>> = [];
  const browser = await createBrowser();
  try {
    await buildFixtureTo('basic-remote', remoteDir, {
      name: 'remote1',
      filename: 'remoteEntry.js',
      exposes: { './Module': './exposed-module.js' },
      manifest: true,
      dts: false,
    });
    const remote = await serveDirectory(remoteDir);
    servers.push(remote);
    const entry = `${remote.origin}/mf-manifest.json`;
    await buildFixtureTo('loaded-first-retry-host', hostDir, {
      name: 'host',
      remotes: { remote1: { name: 'remote1', type: 'module', entry } },
      dts: false,
    });
    const host = await serveDirectory(hostDir);
    servers.push(host);

    const page = await browser.newPage();
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    const remoteEntry = page.waitForRequest(`${remote.origin}/remoteEntry.js`, { timeout: 10_000 });
    // Host init cannot run until the remote entry has been requested.
    await page.route(/hostInit/, async (route) => {
      await remoteEntry;
      await route.continue();
    });
    await page.goto(host.origin, { waitUntil: 'commit' });
    await remoteEntry;
    await page.waitForFunction(() => 'loadRemote' in window);
    expect(await page.evaluate(async () => (await (window as any).loadRemote()).REMOTE_NAME)).toBe(
      'remoteApp'
    );
    expect(requests.filter((url) => url === entry)).toHaveLength(1);
    expect(requests.filter((url) => url.endsWith('/remoteEntry.js'))).toHaveLength(1);
  } finally {
    await browser.close();
    await Promise.all(servers.map((server) => server.close()));
    await rm(workspace, { recursive: true, force: true });
  }
}, 60_000);
