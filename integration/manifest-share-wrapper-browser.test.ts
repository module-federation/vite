import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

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

async function load(sharedPackages: string[]) {
  const { app, open } = await createFederationTest();
  const remote = await app({
    fixture: 'chained-shares-remote',
    federation: {
      name: 'chainedRemote',
      manifest: true,
      exposes: { './Module': './exposed-module.js' },
      shared: { alpha: {}, beta: {}, gamma: {} },
    },
  });
  const host = await app({
    files: { 'main.js': hostScript(`${remote.origin}/mf-manifest.json`, sharedPackages) },
    federation: { name: 'manifestHost' },
  });

  const requested = new Map<string, number>();
  const { page, waitFor } = await open(host, async (page) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: ROUND_TRIP_MS,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    page.on('request', (request) => requested.set(path.basename(request.url()), Date.now()));
  });
  await waitFor(() => '__result' in window);
  const result = await page.evaluate(() => (window as any).__result);

  const files = remote.output.map(({ fileName }) => path.basename(fileName));
  return {
    requested,
    result,
    exposeFile: files.find((file) => file.startsWith('exposed-module'))!,
    wrapperFiles: files.filter((file) => file.includes('__loadShare__')),
    providerFiles: files.filter((file) => file.includes('__prebuild__')),
  };
}

describe('share wrappers of an expose loaded through a manifest', () => {
  it('requests the wrappers together with the expose', async () => {
    const { requested, result, exposeFile, wrapperFiles } = await load(['alpha', 'beta', 'gamma']);

    expect(wrapperFiles.length).toBeGreaterThan(0);

    const wrappers = wrapperFiles.filter((file) => requested.has(file));
    expect(wrappers.length).toBeGreaterThan(0);

    for (const file of wrappers) {
      expect(requested.get(file)! - requested.get(exposeFile)!).toBeLessThan(ROUND_TRIP_MS);
    }

    expect(result).toBe('host-gamma');
  }, 60_000);

  it('does not download a provider the host supplies', async () => {
    const { requested, providerFiles } = await load(['alpha', 'beta', 'gamma']);

    expect(providerFiles).toHaveLength(3);
    expect(providerFiles.filter((file) => requested.has(file))).toEqual([]);
  }, 60_000);

  it('falls back to the local providers when the host supplies none', async () => {
    const { requested, result, providerFiles } = await load([]);

    expect(providerFiles.filter((file) => requested.has(file))).toEqual(providerFiles);
    expect(result).toBe('alpha beta gamma');
  }, 60_000);
});
