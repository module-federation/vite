import { expect } from 'vitest';
import { ssrMode, test } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

const shared = {
  store: { singleton: true, strictVersion: true, requiredVersion: '^1.0.0' },
  router: { singleton: true, eager: true },
  i18n: { singleton: true },
  ui: { singleton: true, treeShaking: { mode: 'runtime-infer' as const } },
  theme: { singleton: true, shareScope: 'design' },
  'icons/': { singleton: true },
};

const shareScope = ['default', 'design'];

/** All shared packages. They export the app that they are installed in. */
const packages = (app: string) =>
  Object.assign(
    {},
    ...['store', 'router', 'i18n', 'ui', 'theme', 'icons'].map((name) =>
      pkg(
        name,
        { version: '1.0.0', type: 'module', exports: { '.': './index.js', './*': './*.js' } },
        {
          'index.js': `export const app = '${app}';`,
          'cart.js': `export const app = '${app}';`,
        }
      )
    )
  );

const readPackages = `
  import { app as store } from 'store';
  import { app as router } from 'router';
  import { app as i18n } from 'i18n';
  import { app as ui } from 'ui';
  import { app as theme } from 'theme';
  import { app as icons } from 'icons/cart';

  export const getPackages = () => ({ store, router, i18n, ui, theme, icons });`;

const ofShop = {
  store: 'shop',
  router: 'shop',
  i18n: 'shop',
  ui: 'shop',
  theme: 'shop',
  icons: 'shop',
};

test.for([
  ['temp-file', 'version-first'],
  ['temp-file', 'loaded-first'],
  // The strategy of the loader only has an effect on builds.
  ...(ssrMode.startsWith('dev')
    ? []
    : ([
        ['vm', 'version-first'],
        ['vm', 'loaded-first'],
      ] as const)),
] as const)(
  'a remote uses every kind of share of its host (%s, %s)',
  async ([strategy, shareStrategy], { ssrApp, open }) => {
    const catalog = await ssrApp({
      files: { ...packages('catalog'), 'packages.js': readPackages },
      federation: {
        name: 'catalog',
        exposes: { './packages': './packages.js' },
        shared: { ...shared, i18n: { singleton: true, import: false } },
        shareScope,
        shareStrategy,
      },
    });

    const shop = await ssrApp({
      files: {
        ...packages('shop'),
        'packages.js': readPackages,
        'render.js': `
          import { getPackages } from './packages.js';

          export async function render() {
            const catalog = await import('catalog/packages');
            return JSON.stringify([getPackages(), catalog.getPackages()]);
          }`,
        'entry-server.js': `export { render } from './render.js';`,
        'main.js': `
          import { render } from './render.js';
          document.body.dataset.packages = await render();`,
      },
      federation: { name: 'shop', shared, shareStrategy, ssrEntryLoader: { strategy } },
      remotes: { catalog: { ...catalog, shareScope } },
    });

    const { page, pageErrors, waitFor } = await open(shop);
    await waitFor('document.body.dataset.packages');

    expect(JSON.parse((await page.textContent('#app'))!)).toEqual([ofShop, ofShop]);

    expect(await page.evaluate('JSON.parse(document.body.dataset.packages)')).toEqual([
      ofShop,
      ofShop,
    ]);

    expect(pageErrors).toEqual([]);
  }
);

const testIcons = ssrMode === 'dev-bundled' ? test : test.fails;

testIcons('a package without a main entry can be shared', async ({ ssrApp }) => {
  const icons = (app: string) =>
    pkg(
      'icons',
      { version: '1.0.0', type: 'module', exports: { './*': './*.js' } },
      { 'cart.js': `export const app = '${app}';` }
    );

  const shared = { 'icons/': { singleton: true } };

  const catalog = await ssrApp({
    files: { ...icons('catalog'), 'product.js': `export { app } from 'icons/cart';` },
    federation: { name: 'catalog', exposes: { './product': './product.js' }, shared },
  });

  const shop = await ssrApp({
    files: {
      ...icons('shop'),
      'entry-server.js': `
        import { app } from 'icons/cart';
        export const render = async () => [app, (await import('catalog/product')).app];`,
    },
    federation: { name: 'shop', shared },
    remotes: { catalog },
  });

  expect(await shop.render()).toEqual(['shop', 'shop']);
});
