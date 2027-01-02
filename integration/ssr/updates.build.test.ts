import { expect } from 'vitest';
import { test } from '../helpers/ssr';

test.for([
  ['its name', () => 'catalog'],
  ['its manifest', (origin) => `${origin}/mf-manifest.json`],
  ['its SSR entry', (origin) => `${origin}/remoteEntry.ssr.js`],
  ['nothing, for all remotes', () => undefined],
] satisfies [string, (origin: string) => string | undefined][])(
  'renders a redeployed remote after revalidate() with %s',
  async ([, getRemote], { ssrApp }) => {
    const catalog = await ssrApp({
      files: { 'product.js': `export const product = 'Lamp';` },
      federation: { name: 'catalog', manifest: true, exposes: { './product': './product.js' } },
    });

    const shop = await ssrApp({
      files: {
        'entry-server.js': `
          import { loadRemote } from '@module-federation/runtime';
          import { revalidate } from '@module-federation/vite/ssrEntryLoader';

          export const render = async ({ refresh, remote }) => {
            if (refresh) revalidate(remote);
            return (await loadRemote('catalog/product')).product;
          };`,
      },
      federation: { name: 'shop' },
      remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' } },
    });

    expect(await shop.render({})).toBe('Lamp');

    await catalog.update({ 'product.js': `export const product = 'Chair';` });

    expect(await shop.render({})).toBe('Lamp');
    expect(await shop.render({ refresh: true, remote: getRemote(catalog.origin) })).toBe('Chair');
  }
);

// A host can use a deployment under several names, for example in different routes.
test('remotes with the same entry share a check for a new version', async ({ ssrApp }) => {
  const catalog = await ssrApp({
    files: { 'product.js': `export const product = 'Lamp';` },
    federation: { name: 'catalog', manifest: true, exposes: { './product': './product.js' } },
  });

  const shop = await ssrApp({
    files: {
      'entry-server.js': `
        import { loadRemote } from '@module-federation/runtime';

        const load = async (name) => (await loadRemote(name + '/product')).product;
        export const render = (...names) => Promise.all(names.map(load));`,
    },
    federation: { name: 'shop', ssrEntryLoader: { maxAgeMs: 0 } },
    remotes: { catalog, sale: catalog, archive: catalog },
  });

  const getChecks = () => catalog.requests.filter((url) => url === '/mf-manifest.json').length;
  expect(await shop.render('catalog', 'sale')).toEqual(['Lamp', 'Lamp']);
  expect(getChecks()).toBe(1);

  await catalog.update({ 'product.js': `export const product = 'Chair';` });

  expect(await shop.render('archive')).toEqual(['Chair']);
  expect(getChecks()).toBe(2);
});
