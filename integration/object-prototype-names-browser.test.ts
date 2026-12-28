import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const names = Object.getOwnPropertyNames(Object.prototype).filter((name) => name !== '__proto__');

it('shares packages that are named like members of Object.prototype', async () => {
  const { app, open } = await createFederationTest();
  const files = (version: string) => ({
    ...Object.assign(
      {},
      ...names.map((name) =>
        pkg(
          name,
          { version, type: 'module', exports: './index.js' },
          { 'index.js': `export const version = '${version}';` }
        )
      )
    ),
    'versions.js': `${names.map((name, i) => `import { version as v${i} } from '${name}';`).join('\n')}
      export default [${names.map((_, i) => `v${i}`)}];`,
  });
  const federation = {
    manifest: true,
    shared: Object.fromEntries(names.map((name) => [name, { singleton: true }])),
  };

  const remote = await app({
    files: { ...files('1.0.0'), 'index.html': '<!doctype html>' },
    federation: { name: 'remote', exposes: { './versions': './versions.js' }, ...federation },
  });
  const host = await app({
    files: {
      ...files('1.1.0'),
      'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
      'main.js': `import host from './versions.js';
        import('remote/versions').then(({ default: remote }) => {
          document.querySelector('#result').textContent = JSON.stringify([...host, ...remote]);
        });`,
    },
    remotes: { remote },
    federation: { name: 'host', ...federation },
  });

  const { page, waitFor } = await open(host);
  await waitFor(() => document.querySelector('#result')?.textContent);

  expect(await page.locator('#result').textContent()).toBe(
    JSON.stringify([...names, ...names].map(() => '1.1.0'))
  );
}, 45_000);

it('loads remotes that are named like members of Object.prototype', async () => {
  const { app, open } = await createFederationTest();
  const remote = await app({
    files: { 'index.html': '<!doctype html>', 'value.js': `export const value = 'loaded';` },
    federation: { name: 'remote', exposes: { './value': './value.js' } },
  });
  const host = await app({
    files: {
      'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
      'main.js': `Promise.all([${names.map((name) => `import('${name}/value')`)}]).then((remotes) => {
        document.querySelector('#result').textContent = remotes.map(({ value }) => value).join();
      });`,
    },
    remotes: Object.fromEntries(names.map((name) => [name, remote])),
    federation: { name: 'host' },
  });

  const { page, waitFor } = await open(host);
  await waitFor(() => document.querySelector('#result')?.textContent);

  expect(await page.locator('#result').textContent()).toBe(names.map(() => 'loaded').join());
}, 45_000);
