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
  ['consumer', 'provider'],
  ['provider', 'consumer'],
] as const)(
  'finds an import: false share whose provider registers after the consumer (remotes: %s, %s)',
  async (...order) => {
    const { app, open } = await createFederationTest();
    const apps = {
      consumer: await app({
        files: {
          ...kit('1.0.0'),
          'index.html': '<!doctype html>',
          'used-version.js': `import { version } from 'kit'; export const used = 'kit ' + version;`,
        },
        federation: {
          name: 'consumer',
          exposes: { './used-version': './used-version.js' },
          shared: { kit: { import: false, requiredVersion: '^1.0.0' } },
        },
      }),
      provider: await app({
        files: {
          ...kit('1.1.0'),
          'index.html': '<!doctype html>',
          'kit.js': `export * from 'kit';`,
        },
        federation: { name: 'provider', exposes: { './kit': './kit.js' }, shared: { kit: {} } },
      }),
    };
    const host = await app({
      files: {
        'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
        'main.js': `import('consumer/used-version').then((consumer) => {
          document.querySelector('#result').textContent = consumer.used;
        });`,
      },
      remotes: Object.fromEntries(order.map((name) => [name, apps[name]])),
      federation: { name: 'host', shareStrategy: 'version-first' },
    });

    const { page, waitFor } = await open(host, (page) =>
      page.route(`${apps.provider.origin}/remoteEntry.js`, async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await route.continue();
      })
    );
    await waitFor(() => document.querySelector('#result')?.textContent);

    expect(await page.locator('#result').textContent()).toBe('kit 1.1.0');
  },
  45_000
);
