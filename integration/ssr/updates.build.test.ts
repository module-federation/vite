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
