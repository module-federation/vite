import { expect } from 'vitest';
import { test } from '../helpers/ssr';

// The options that let a running server notice a new version: of a deployed remote, and in dev.
const updates = { ssrEntryLoader: { maxAgeMs: 0 }, dev: { remoteHmr: true } };

test('renders an update of a remote without a restart of the host', async ({ ssrApp }) => {
  const catalog = await ssrApp({
    files: {
      'price.js': `export const price = '10 EUR';`,
      'product.js': `import { price } from './price.js'; export const product = 'Lamp, ' + price;`,
    },
    federation: {
      name: 'catalog',
      manifest: true,
      exposes: { './product': './product.js' },
      ...updates,
    },
  });

  const shop = await ssrApp({
    files: {
      'entry-server.js': `
        import { loadRemote } from '@module-federation/runtime';

        let renders = 0;

        export const render = async () =>
          (await loadRemote('catalog/product')).product + ', render ' + ++renders;`,
    },
    federation: { name: 'shop', ...updates },
    remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' } },
  });

  expect(await shop.render()).toBe('Lamp, 10 EUR, render 1');

  await catalog.update({ 'price.js': `export const price = '12 EUR';` });
  await expect.poll(() => shop.render()).toMatch('Lamp, 12 EUR');
});
