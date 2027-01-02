import { expect } from 'vitest';
import { test } from '../helpers/ssr';

const it = test.extend('catalog', { scope: 'file' }, ({ sharedSsrApp }) =>
  sharedSsrApp({
    files: { 'product.js': `export const product = 'Lamp'; export default 'Lamp';` },
    federation: { name: 'catalog', exposes: { './product': './product.js' } },
  })
);

const staticImports = {
  'reexports.js': `
    export { product as reexported, default as reexportedDefault } from 'catalog/product';
    export * as reexportedNamespace from 'catalog/product';`,
  'entry-server.js': `
    import 'catalog/product';
    import onlyDefault from 'catalog/product';
    import withNamed, { product as named, default as defaultAsNamed } from 'catalog/product';
    import * as namespace from 'catalog/product';
    import { reexported, reexportedDefault, reexportedNamespace } from './reexports.js';

    export const render = () => [
      onlyDefault, withNamed, named, defaultAsNamed, namespace?.product,
      reexported, reexportedDefault, reexportedNamespace?.product,
    ];`,
};

it.for(['version-first', 'loaded-first'] as const)(
  'reads the values of every kind of static import (%s)',
  async (shareStrategy, { ssrApp, catalog }) => {
    const shop = await ssrApp({
      files: staticImports,
      federation: { name: 'shop', shareStrategy },
      remotes: { catalog },
    });

    await expect.poll(() => shop.render()).toEqual(Array(8).fill('Lamp'));
  }
);

it('keeps running while a static import is offline', async ({ ssrApp }) => {
  const shop = await ssrApp({
    files: staticImports,
    federation: { name: 'shop' },
    remotes: { catalog: { origin: 'http://127.0.0.1:9' } },
  });

  expect(await shop.render()).toEqual(Array(8).fill(undefined));
  await expect.poll(() => shop.logs.join()).toContain('catalog');
});

it('renders a remote after an update of the host', async ({ ssrApp, catalog }) => {
  const shop = await ssrApp({
    files: {
      'title.js': `export const title = 'Sale';`,
      'entry-server.js': `
        import { title } from './title.js';

        export const render = async () =>
          title + ': ' + (await import('catalog/product')).product;`,
    },
    federation: { name: 'shop' },
    remotes: { catalog },
  });

  expect(await shop.render()).toBe('Sale: Lamp');

  await shop.update({ 'title.js': `export const title = 'New';` });

  await expect.poll(() => shop.render()).toBe('New: Lamp');
});
