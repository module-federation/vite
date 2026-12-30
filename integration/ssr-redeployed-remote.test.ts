import { cp } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it('renders a redeployed remote in production without a restart of the server', async () => {
  const { app } = await createFederationTest();
  const buildCatalog = (product: string) =>
    app({
      files: {
        'main.js': '',
        'product.js': `export const product = '${product}';`,
        'entry-server.js': `export { product } from './product.js';`,
      },
      federation: { name: 'catalog', manifest: true, exposes: { './product': './product.js' } },
      ssr: 'entry-server.js',
    });
  const catalog = await buildCatalog('Lamp');
  const shop = await app({
    files: {
      'main.js': '',
      'entry-server.js': `
        import { loadRemote } from '@module-federation/runtime';
        export const render = async () => (await loadRemote('catalog/product')).product;`,
    },
    federation: { name: 'shop', ssrEntryLoader: { maxAgeMs: 0 } },
    remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' } },
    ssr: 'entry-server.js',
  });
  const { render } = await import(pathToFileURL(path.join(shop.outDir, 'entry-server.js')).href);
  expect(await render()).toBe('Lamp');

  const newCatalog = await buildCatalog('Chair');
  await cp(newCatalog.outDir, catalog.outDir, { recursive: true });

  expect(await render()).toBe('Chair');
}, 60_000);
