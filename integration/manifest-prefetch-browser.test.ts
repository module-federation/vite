import { version } from 'vite';
import { expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';

// Vite adds all CSS with JavaScript in bundled dev.
const cssFiles = bundledDev ? 0 : 1;

it('requests a manifest, its remote entry and a static expose once, before host init', async () => {
  const { app, open } = await createFederationTest();
  const remote = await app({
    fixture: 'basic-remote',
    files: {
      'exposed-module.js': "import './shared.js'; export const REMOTE_NAME = 'remoteApp';",
      'other.js': "import './shared.js'; export default 'other';",
      'shared.js': "import './style.css'; console.log('shared')",
      'style.css': 'body { color: red }',
    },
    federation: {
      name: 'remote1',
      exposes: { './Module': './exposed-module.js', './Other': './other.js' },
      manifest: true,
    },
  });
  const entry = `${remote.origin}/mf-manifest.json`;
  const remoteEntry = `${remote.origin}/remoteEntry.js`;
  const host = await app({
    fixture: 'loaded-first-static-host',
    files: {
      'entry.js': `import { REMOTE_NAME } from 'remote1/Module';
        import other from 'remote1/Other';
        document.querySelector('#app').textContent = REMOTE_NAME + other;`,
    },
    federation: {
      name: 'host',
      remotes: { remote1: { name: 'remote1', type: 'module', entry } },
    },
  });

  const requests: string[] = [];
  const { page, waitFor } = await open(host, async (page) => {
    page.on('request', (request) => requests.push(request.url()));
    const entryRequested = page.waitForRequest(remoteEntry, { timeout: 10_000 });
    const exposeRequested = page.waitForRequest(/exposed-module/, { timeout: 10_000 });
    const cssRequested = cssFiles && page.waitForRequest(/\.css$/, { timeout: 10_000 });
    // Only Rolldown builds have a runtime chunk. It is requested before the entry has arrived.
    const runtimeRequested =
      Number.parseInt(version) >= 8 &&
      page.waitForRequest(new RegExp(`${remote.origin}/.*mf-runtime`), { timeout: 10_000 });
    await page.route(remoteEntry, async (route) => {
      await runtimeRequested;
      await route.continue();
    });
    // Host init cannot run until all of them have been requested.
    await page.route(/hostInit/, async (route) => {
      await Promise.all([entryRequested, exposeRequested, cssRequested]);
      await route.continue();
    });
  });
  await waitFor(() => document.body.textContent?.includes('remoteAppother'));
  expect(await page.locator('link[rel="preload"][as="style"]').count()).toBe(cssFiles);
  expect(requests.filter((url) => url === entry)).toHaveLength(1);
  expect(requests.filter((url) => url === remoteEntry)).toHaveLength(1);
  expect(requests.filter((url) => url.includes('exposed-module'))).toHaveLength(1);
  expect(requests.filter((url) => url.endsWith('.css'))).toHaveLength(cssFiles);
}, 60_000);
