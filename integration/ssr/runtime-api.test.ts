import { describe, expect } from 'vitest';
import { test } from '../helpers/ssr';

const product = (name: string) => ({
  files: { 'product.js': `export const product = '${name}';` },
  federation: { name: 'catalog', exposes: { './product': './product.js' } },
});

/** A runtime plugin that counts how often the host initializes. */
const countInits = {
  'count-inits.js': `
    export default () => ({
      name: 'count-inits',
      beforeInit(args) {
        globalThis.inits = (globalThis.inits ?? 0) + 1;
        return args;
      },
    });`,
};

test.for(['version-first', 'loaded-first'] as const)(
  'every app of a chain uses its own runtime on the server and in the browser (%s)',
  async (shareStrategy, { ssrApp, open }) => {
    const catalog = await ssrApp(product('Lamp'));

    const checkout = await ssrApp({
      files: {
        'cart.js': `
          import { getInstance, loadRemote } from '@module-federation/runtime';

          const first = getInstance()?.name;

          export const getCart = async () => {
            const { product } = await loadRemote('catalog/product');
            return { runtimes: [first, getInstance()?.name], product };
          };`,
      },
      federation: { name: 'checkout', exposes: { './cart': './cart.js' }, shareStrategy },
      remotes: { catalog },
    });

    const shop = await ssrApp({
      files: {
        'app.js': `
          import { getInstance, loadRemote } from '@module-federation/runtime';

          const first = getInstance()?.name;

          export const load = async () => {
            const { getCart } = await loadRemote('checkout/cart');
            return { runtimes: [first, getInstance()?.name], cart: await getCart() };
          };`,
        'entry-server.js': `
          import { load } from './app.js';
          export const render = async () => JSON.stringify(await load());`,
        'main.js': `
          import { load } from './app.js';
          window.result = await load();`,
      },
      federation: { name: 'shop', shareStrategy },
      remotes: { checkout },
    });

    const expected = {
      runtimes: ['shop', 'shop'],
      cart: { runtimes: ['checkout', 'checkout'], product: 'Lamp' },
    };

    expect(JSON.parse(await shop.render())).toEqual(expected);

    const { page, pageErrors, consoleErrors, waitFor } = await open(shop);
    await waitFor('window.result');
    expect(await page.evaluate('window.result')).toEqual(expected);
    expect([...pageErrors, ...consoleErrors]).toEqual([]);
  }
);

test.for(['version-first', 'loaded-first'] as const)(
  'a server initializes once and requests nothing before it loads a remote (%s)',
  async (shareStrategy, { ssrApp }) => {
    const catalog = await ssrApp(product('Lamp'));

    const shop = await ssrApp({
      files: {
        ...countInits,
        'entry-server.js': `
          import '@module-federation/runtime';
          export const render = () => globalThis.inits;`,
      },
      federation: { name: 'shop', runtimePlugins: ['./count-inits.js'], shareStrategy },
      remotes: { catalog },
    });

    const inits = (globalThis as { inits?: number }).inits ?? 0;

    expect((await shop.render()) - inits).toBe(1);
    expect(catalog.requests).toEqual([]);
  }
);

describe('a remote that the app registers itself', () => {
  test.for([
    ['init', { name: 'catalog' }],
    ['registerRemotes', { name: 'catalog' }],
    ['registerRemotes', { name: 'replacement', alias: 'catalog' }],
  ] as const)('with %s() as %o replaces the configured one', async ([api, names], { ssrApp }) => {
    const configured = await ssrApp(product('Lamp'));

    const replacement = await ssrApp({
      ...product('Chair'),
      federation: { ...product('Chair').federation, name: names.name },
    });

    const remotes = JSON.stringify([
      { ...names, type: 'module', entry: `${replacement.origin}/remoteEntry.js` },
    ]);

    const shop = await ssrApp({
      files: {
        'entry-server.js': `
          import { init, loadRemote, registerRemotes } from '@module-federation/runtime';
          ${api === 'init' ? `init({ name: 'shop', remotes: ${remotes} })` : `registerRemotes(${remotes})`};
          export const render = async () => (await loadRemote('catalog/product')).product;`,
      },
      federation: { name: 'shop' },
      remotes: { catalog: configured },
    });

    expect(await shop.render()).toBe('Chair');
    expect(configured.requests).toEqual([]);
  });
});
