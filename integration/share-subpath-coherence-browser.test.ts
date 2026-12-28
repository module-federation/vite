import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const OLD = '1.0.0';
const NEW = '1.1.0';

function lib(version: string) {
  return pkg(
    'lib',
    { version, type: 'module', exports: { '.': './index.js', './web': './web.js' } },
    {
      'index.js': `export const getVersion = () => '${version}';`,
      'web.js': `import { getVersion } from 'lib'; export const boundTo = getVersion();`,
    }
  );
}

function share(names: string[]) {
  return Object.fromEntries(
    names.map((name) => [name, { singleton: true, requiredVersion: '^1.0.0' }])
  );
}

describe.each(['version-first', 'loaded-first'] as const)('%s', (shareStrategy) => {
  it.each([
    { newer: 'remote', provides: ['lib'] },
    { newer: 'remote', provides: ['lib', 'lib/web'] },
    { newer: 'host', provides: ['lib'] },
    { newer: 'host', provides: ['lib', 'lib/web'] },
  ])(
    'binds a shared subpath to the selected root when the $newer is newer and the remote provides $provides',
    async ({ newer, provides }) => {
      const { app, open } = await createFederationTest();

      const remote = await app({
        files: {
          ...lib(newer === 'remote' ? NEW : OLD),
          'main.js': `export { getVersion } from 'lib'; ${
            provides.includes('lib/web') ? `export { boundTo } from 'lib/web';` : ''
          }`,
        },
        federation: {
          name: 'remote',
          exposes: { './value': './main.js' },
          shared: share(provides),
          shareStrategy,
        },
      });
      const host = await app({
        files: {
          ...lib(newer === 'host' ? NEW : OLD),
          'main.js': `
            import { getVersion } from 'lib';
            import { boundTo } from 'lib/web';

            const remote = await import('remote/value');
            window.versions = [getVersion(), boundTo, remote.getVersion(), remote.boundTo ?? boundTo];
          `,
        },
        federation: { name: 'host', shared: share(['lib', 'lib/web']), shareStrategy },
        remotes: { remote },
        viteConfig: { build: { target: 'esnext' } },
      });

      const { page, pageErrors, waitFor } = await open(host);
      await waitFor(() => 'versions' in window);

      const selected = shareStrategy === 'loaded-first' && newer === 'remote' ? OLD : NEW;
      expect(await page.evaluate('versions')).toEqual(Array(4).fill(selected));
      expect(pageErrors).toEqual([]);
    },
    30_000
  );
});

it('shares preact/hooks when only preact is shared', async () => {
  const { app, open } = await createFederationTest();
  const preact = pkg(
    'preact',
    { version: '10.0.0', type: 'module', exports: { '.': './index.js', './hooks': './hooks.js' } },
    {
      'index.js': `export const options = { hooks: 0 };`,
      'hooks.js': `import { options } from 'preact'; export const installed = () => options.hooks; options.hooks++;`,
    }
  );
  const shared = { preact: { singleton: true } };

  const remote = await app({
    files: { ...preact, 'main.js': `export { installed } from 'preact/hooks';` },
    federation: { name: 'remote', exposes: { './hooks': './main.js' }, shared },
  });
  const host = await app({
    files: {
      ...preact,
      'main.js': `
        import { installed } from 'preact/hooks';

        const remote = await import('remote/hooks');
        window.installed = [installed(), remote.installed()];
      `,
    },
    federation: { name: 'host', shared },
    remotes: { remote },
    viteConfig: { build: { target: 'esnext' } },
  });

  const { page, waitFor } = await open(host);
  await waitFor(() => 'installed' in window);

  expect(await page.evaluate('installed')).toEqual([1, 1]);
}, 30_000);

it.each(['app', 'devApp'] as const)(
  'binds a subpath of a workspace package to the shared root (%s)',
  async (serve) => {
    const test = await createFederationTest();
    // Linked from node_modules, as package managers do for workspace packages.
    const linkedLib = (id: string) => ({
      files: {
        'packages/lib/package.json': JSON.stringify({
          name: 'lib',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.js', './web': './web.js' },
        }),
        'packages/lib/index.js': `export const id = '${id}';`,
        'packages/lib/web.js': `import { id } from 'lib'; export const boundTo = id;`,
      },
      links: { lib: 'packages/lib' },
    });

    const remoteLib = linkedLib('remote');
    const remote = await test[serve]({
      ...remoteLib,
      files: {
        ...remoteLib.files,
        'main.js': `export { id } from 'lib'; export { boundTo } from 'lib/web';`,
      },
      federation: {
        name: 'remote',
        exposes: { './value': './main.js' },
        shared: share(['lib', 'lib/web']),
      },
    });
    const hostLib = linkedLib('host');
    const host = await test[serve]({
      ...hostLib,
      files: {
        ...hostLib.files,
        'main.js': `
          import { id } from 'lib';
          import('remote/value').then((remote) => { window.ids = [id, remote.id, remote.boundTo]; });
        `,
      },
      // Only the remote provides the subpath.
      federation: { name: 'host', shared: share(['lib']) },
      remotes: { remote },
    });

    const { page, waitFor } = await test.open(host);
    await waitFor(() => 'ids' in window);

    const [id, ...remoteIds] = (await page.evaluate('ids')) as string[];
    expect(remoteIds).toEqual([id, id]);
  },
  30_000
);
