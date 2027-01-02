import type { UserConfig } from 'vite';
import { expect } from 'vitest';
import { ssrMode, test, type SsrApp, type SsrAppOptions } from '../helpers/ssr';

type Federation = Partial<SsrAppOptions['federation']>;

const customNames = {
  filename: 'static/catalog.js',
  ssrFilename: 'server/catalog.js',
  varFilename: 'static/catalog-script.js',
  manifest: { fileName: 'catalog.json' },
};

// What a host can have as the `entry` of a remote.
const entries: Record<string, [entry: string, federation: Federation, viteConfig?: UserConfig]> = {
  script: ['remoteEntry.js', {}],
  query: ['remoteEntry.js?next=/release/1.2', {}],
  manifest: ['mf-manifest.json?v=1', { manifest: true }],
  directory: ['static/catalog.js', { filename: 'static/catalog.js' }],
  names: ['catalog.json', customNames],
  base: ['shop/mf-manifest.json', { manifest: true, publicPath: 'auto' }, { base: '/shop/' }],
};

const isDev = ssrMode.startsWith('dev');
// Known bugs of the dev server, which are fixed once their `test.fails` below fails.
const brokenInDev = ['directory', 'names', 'base'];

const getCatalog = (
  name: string,
  federation: Federation,
  viteConfig?: UserConfig
): SsrAppOptions => ({
  files: {
    'product.js': `
      import { format } from './format.js';
      export const getProduct = async () => format((await import('./details.js')).details);`,
    'format.js': `export const format = (text) => text.toUpperCase();`,
    'details.js': `export const details = import.meta.env.SSR ? 'server' : 'browser';`,
  },
  federation: { ...federation, name, exposes: { './product': './product.js' } },
  viteConfig,
});

const getShop = (remotes: SsrAppOptions['remotes']): SsrAppOptions => ({
  files: {
    'render.js': `
      const remotes = {
        ${Object.keys(remotes!).map((name) => `${name}: () => import('${name}/product')`)}
      };

      export async function render() {
        const products = {};

        for (const [name, load] of Object.entries(remotes))
          products[name] = await (await load()).getProduct();

        return JSON.stringify(products);
      }`,
    'entry-server.js': `export { render } from './render.js';`,
    'main.js': `
      import { render } from './render.js';
      document.body.dataset.products = await render();`,
  },
  federation: { name: 'shop' },
  remotes,
});

async function startShop(ssrApp: (options: SsrAppOptions) => Promise<SsrApp>, names: string[]) {
  const remotes = await Promise.all(
    names.map(async (name) => {
      const [entry, federation, viteConfig] = entries[name];
      return [name, { ...(await ssrApp(getCatalog(name, federation, viteConfig))), entry }];
    })
  );

  return ssrApp(getShop(Object.fromEntries(remotes)));
}

test('a page uses remotes with every kind of entry', async ({ ssrApp, open }) => {
  const names = Object.keys(entries).filter((name) => !isDev || !brokenInDev.includes(name));
  const shop = await startShop(ssrApp, names);
  const getProducts = (product: string) => Object.fromEntries(names.map((name) => [name, product]));

  const { page, pageErrors, waitFor } = await open(shop);
  await waitFor('document.body.dataset.products');

  expect(JSON.parse((await page.textContent('#app'))!)).toEqual(getProducts('SERVER'));

  expect(await page.evaluate('JSON.parse(document.body.dataset.products)')).toEqual(
    getProducts('BROWSER')
  );

  expect(pageErrors).toEqual([]);
});

test.runIf(isDev).fails.for(brokenInDev)(
  'a dev server uses the "%s" remote',
  async (name, { ssrApp }) => {
    const shop = await startShop(ssrApp, [name]);

    expect(JSON.parse(await shop.render())).toEqual({ [name]: 'SERVER' });
  }
);

test.fails('a remote can have its manifest in a directory', async ({ ssrApp }) => {
  const catalog = await ssrApp(getCatalog('catalog', { manifest: { filePath: 'static' } }));
  const shop = await ssrApp(getShop({ catalog: { ...catalog, entry: 'static/mf-manifest.json' } }));

  expect(JSON.parse(await shop.render())).toEqual({ catalog: 'SERVER' });
});
