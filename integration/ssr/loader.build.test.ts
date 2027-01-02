import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { version } from 'vite';
import { expect } from 'vitest';
import { nodeModules } from '../helpers/react';
import { test } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

const react = { singleton: true };

const kit = pkg(
  'kit',
  { version: '1.0.0', exports: { '.': './index.js', './*': './*.js' } },
  {
    'index.js': `exports.names = [];`,
    'button.js': `const { names } = require('kit'); exports.add = (name) => names.push(name);`,
  }
);

const productPage = {
  files: {
    'entry-server.js': `
      export const render = async () => (await import('catalog/product')).product;`,
  },
  federation: { name: 'shop' },
};

const it = test
  .extend('catalog', { scope: 'file' }, ({ sharedSsrApp }) =>
    sharedSsrApp({
      nodeModules,
      files: {
        ...kit,
        // The remote contains this package, which requires one of the server.
        ...pkg('legacy', {}, { 'index.js': `exports.count = () => require('kit').names.length;` }),
        'Product.jsx': `
          import { useState } from 'react';
          import { names } from 'kit';
          import { add } from 'kit/button';
          import { count } from 'legacy';

          export default function Product() {
            const [name] = useState('Lamp');
            return <b>{name}</b>;
          }

          export async function track() {
            add('catalog ' + count());
            return (await import('./list.js')).list(names);
          }`,
        'list.js': `export const list = (names) => names.join();`,
      },
      federation: {
        name: 'catalog',
        manifest: true,
        exposes: { './Product': './Product.jsx' },
        shared: { react },
      },
      viteConfig: { ssr: { noExternal: ['legacy'] } },
    })
  )
  .extend('cart', { scope: 'file' }, ({ sharedSsrApp }) =>
    sharedSsrApp({
      nodeModules,
      files: {
        'Cart.jsx': `
          import { useState } from 'react';

          export default function Cart() {
            const [size] = useState(3);
            return <i>{size}</i>;
          }`,
      },
      federation: {
        name: 'cart',
        manifest: true,
        exposes: { './Cart': './Cart.jsx' },
        shared: { react },
      },
    })
  );

it.for([
  ['temp-file', 'version-first', 'catalog'],
  ['temp-file', 'loaded-first', undefined],
  ['vm', 'version-first', 'catalog'],
  ['vm', 'version-first', undefined],
  ['vm', 'loaded-first', undefined],
] as const)(
  'remotes use the packages of the server, also after revalidate() (%s, %s, %s)',
  async ([strategy, shareStrategy, remote], { ssrApp, catalog, cart }) => {
    const shop = await ssrApp({
      // An escaped character in URLs.
      directory: 'shop%41',
      nodeModules,
      files: {
        ...kit,
        'entry-server.js': `
          import { createElement } from 'react';
          import { renderToString } from 'react-dom/server';
          import { names } from 'kit';
          import { loadRemote } from '@module-federation/runtime';
          import { revalidate } from '@module-federation/vite/ssrEntryLoader';

          export async function render() {
            const { default: Product, track } = await loadRemote('catalog/Product');
            const { default: Cart } = await loadRemote('cart/Cart');
            names.splice(0, names.length, 'shop');
            return [renderToString(createElement('p', null, createElement(Product), createElement(Cart))), await track()];
          }

          export const refresh = (remote) => revalidate(remote);`,
      },
      federation: {
        name: 'shop',
        shared: { react, kit: {}, 'kit/': {} },
        shareStrategy,
        ssrEntryLoader: { strategy },
      },
      remotes: {
        catalog: { ...catalog, entry: 'mf-manifest.json' },
        cart: { ...cart, entry: 'mf-manifest.json' },
      },
    });

    const expected = ['<p><b>Lamp</b><i>3</i></p>', 'shop,catalog 1'];

    expect(await shop.render()).toEqual(expected);
    expect(shop.logs).toEqual([]);
    await shop.call('refresh', remote);
    expect(await shop.render()).toEqual(expected);
  }
);

it('loads a remote with a separate server build', async ({ ssrApp, serveFiles }) => {
  const catalog = await serveFiles({
    '__mf_server__/remoteEntry.ssr.js': `
      export const init = () => {};
      export const get = async () => () => ({ product: 'Lamp' });`,
  });

  const shop = await ssrApp({ ...productPage, remotes: { catalog } });

  expect(await shop.render()).toBe('Lamp');
});

it('loads a remote that Rspack built', async ({ ssrApp, serveFiles }) => {
  const entry = (name: string, type: string) => ({ name, path: '', type });

  const catalog = await serveFiles({
    'mf-manifest.json': JSON.stringify({
      id: 'catalog',
      name: 'catalog',
      metaData: {
        name: 'catalog',
        globalName: 'catalog',
        type: 'app',
        publicPath: 'auto',
        buildInfo: { buildVersion: '1', buildName: 'catalog' },
        remoteEntry: entry('remoteEntry.js', 'global'),
        ssrRemoteEntry: entry('server.js', 'commonjs-module'),
      },
      shared: [],
      remotes: [],
      exposes: [],
    }),
    'server.js': `
      module.exports.catalog = { init() {}, get: async () => () => ({ product: 'Lamp' }) };`,
  });

  const shop = await ssrApp({
    ...productPage,
    remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' } },
  });

  expect(await shop.render()).toBe('Lamp');
});

it.for([
  ['build', false],
  ...(Number.parseInt(version) >= 7
    ? ([
        ['app-build', false],
        ['app-build', true],
      ] as const)
    : []),
] as const)(
  'the browser does not download the loader (%s, sharedConfigBuild: %s)',
  async ([mode, sharedConfigBuild], { ssrApp, open, cart }) => {
    const load = `(await import('cart/Cart')).default.name`;

    const shop = await ssrApp({
      mode,
      nodeModules,
      files: {
        'entry-server.js': `export const render = async () => ${load};`,
        'main.js': `document.body.dataset.cart = ${load};`,
      },
      federation: { name: 'shop' },
      remotes: { cart },
      viteConfig: { builder: { sharedConfigBuild } },
    });

    const { page, waitFor } = await open(shop);
    await waitFor('document.body.dataset.cart');
    expect(await page.textContent('#app')).toBe('Cart');

    const scripts = shop.requests.filter((file) => file.endsWith('.js'));

    const code = await Promise.all(
      scripts.map((file) => readFile(path.join(shop.outDir, file), 'utf8'))
    );

    expect(code.join()).toContain('cart/Cart');
    expect(code.join()).not.toMatch(/ssr-entry-loader|ssrVmStrategy/);
  }
);
