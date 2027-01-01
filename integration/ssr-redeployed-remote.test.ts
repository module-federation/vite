import { cp } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { revalidate } from '../src/utils/ssrEntryLoader';
import { bundledDev, createFederationTest } from './helpers/federation';

// Bundled dev does not run the SSR build that this test needs.
it.skipIf(bundledDev).each([
  ['maxAgeMs elapsed', { maxAgeMs: 0 }, () => {}],
  ['revalidate() with its name', {}, () => revalidate('catalog')],
  ['revalidate() with its manifest', {}, (origin) => revalidate(`${origin}/mf-manifest.json`)],
  ['revalidate() with its SSR entry', {}, (origin) => revalidate(`${origin}/remoteEntry.ssr.js`)],
  ['revalidate() for all remotes', {}, () => revalidate()],
] satisfies [string, object, (origin: string) => void][])(
  'renders a redeployed remote in production without a restart of the server after %s',
  async (trigger, ssrEntryLoader, refresh) => {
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
      federation: { name: `shop after ${trigger}`, ssrEntryLoader },
      remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' } },
      ssr: 'entry-server.js',
    });
    const { render } = await import(pathToFileURL(path.join(shop.outDir, 'entry-server.js')).href);
    expect(await render()).toBe('Lamp');

    const newCatalog = await buildCatalog('Chair');
    await cp(newCatalog.outDir, catalog.outDir, { recursive: true });
    refresh(catalog.origin);

    expect(await render()).toBe('Chair');
  },
  60_000
);
