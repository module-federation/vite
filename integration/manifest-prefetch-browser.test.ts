import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it('requests a manifest and its remote entry once, before host init', async () => {
  const { app, open } = await createFederationTest();
  const remote = await app({
    fixture: 'basic-remote',
    federation: {
      name: 'remote1',
      exposes: { './Module': './exposed-module.js' },
      manifest: true,
    },
  });
  const entry = `${remote.origin}/mf-manifest.json`;
  const remoteEntry = `${remote.origin}/remoteEntry.js`;
  const host = await app({
    fixture: 'loaded-first-retry-host',
    federation: {
      name: 'host',
      remotes: { remote1: { name: 'remote1', type: 'module', entry } },
    },
  });

  const requests: string[] = [];
  const { page, waitFor } = await open(host, async (page) => {
    page.on('request', (request) => requests.push(request.url()));
    const entryRequested = page.waitForRequest(remoteEntry, { timeout: 10_000 });
    // Host init cannot run until the remote entry has been requested.
    await page.route(/hostInit/, async (route) => {
      await entryRequested;
      await route.continue();
    });
  });
  await waitFor(() => 'loadRemote' in window);
  expect(await page.evaluate(async () => (await (window as any).loadRemote()).REMOTE_NAME)).toBe(
    'remoteApp'
  );
  expect(requests.filter((url) => url === entry)).toHaveLength(1);
  expect(requests.filter((url) => url === remoteEntry)).toHaveLength(1);
}, 60_000);
