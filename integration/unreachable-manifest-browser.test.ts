import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const kit = (version: string) =>
  pkg(
    'kit',
    { version, type: 'module', exports: './index.js' },
    { 'index.js': `export const version = '${version}';` }
  );

it.each([
  ['build', 'app', 'before'],
  ['build', 'app', 'after'],
  ['serve', 'devApp', 'before'],
  ['serve', 'devApp', 'after'],
] as const)(
  'renders the host and negotiates shares when a manifest is unreachable (%s, %s: fails %s the other remote loads)',
  async (_command, start, failure) => {
    const { open, [start]: startApp } = await createFederationTest();
    const provider = await startApp({
      files: {
        ...kit('1.1.0'),
        'index.html': '<!doctype html>',
        'used-version.js': `import { version } from 'kit'; export const used = version;`,
      },
      federation: {
        name: 'provider',
        exposes: { './used-version': './used-version.js' },
        shared: { kit: { singleton: true } },
      },
    });
    const host = await startApp({
      files: {
        ...kit('1.0.0'),
        'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
        'main.js': `
          import { version } from 'kit';
          const offline = import('offline/widget').then(() => 'loaded', () => 'rejected');
          Promise.all([import('provider/used-version'), offline]).then(([{ used }, state]) => {
            document.querySelector('#result').textContent =
              'host ' + version + ', remote ' + used + ', offline ' + state;
          });`,
      },
      remotes: { provider },
      federation: {
        name: 'host',
        shareStrategy: 'version-first',
        shared: { kit: { singleton: true, requiredVersion: '^1.0.0' } },
        remotes: {
          offline: {
            name: 'offline',
            type: 'module',
            entry: 'http://offline.test/mf-manifest.json',
          },
        },
      },
    });

    const delay = () => new Promise((resolve) => setTimeout(resolve, 500));
    const { page, pageErrors, waitFor } = await open(host, async (page) => {
      await page.route('http://offline.test/**', async (route) => {
        if (failure === 'after') await delay();
        await route.abort();
      });
      await page.route(`${provider.origin}/remoteEntry.js`, async (route) => {
        if (failure === 'before') await delay();
        await route.continue();
      });
    });
    await waitFor(() => document.querySelector('#result')?.textContent);

    expect(await page.locator('#result').textContent()).toBe(
      'host 1.1.0, remote 1.1.0, offline rejected'
    );
    expect(pageErrors).toEqual([]);
  },
  45_000
);
