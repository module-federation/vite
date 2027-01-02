import { expect } from 'vitest';
import { test, type SsrAppOptions } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

type Federation = Partial<SsrAppOptions['federation']>;

const shared = { kit: { singleton: true } };

// The options of the host and its remote, and how often a page loads `kit`.
const setups: [name: string, shop: Federation, catalog: Federation, loads: number][] = [
  [
    'the host initialization in the entry',
    { shared, hostInitInjectLocation: 'entry', shareStrategy: 'loaded-first' },
    { shared, shareStrategy: 'loaded-first' },
    1,
  ],
  [
    'the runtime of the host',
    { shared, experiments: { provideExternalRuntime: true } },
    { shared, experiments: { externalRuntime: true } },
    1,
  ],
  [
    'a remote without unused runtime features',
    { shared },
    { shared, disableRemote: true, disableSnapshot: true },
    1,
  ],
  [
    'nothing shared',
    { disableShared: true },
    { disableRemote: true, disableShared: true, disableSnapshot: true },
    2,
  ],
];

test.for(setups)(
  'renders on the server and in the browser with %s',
  async ([, shopOptions, catalogOptions, loads], { ssrApp, open }) => {
    const kit = pkg(
      'kit',
      { version: '1.0.0', type: 'module', exports: './index.js' },
      { 'index.js': `export const count = (globalThis.loads = (globalThis.loads ?? 0) + 1);` }
    );

    const viteConfig = { ssr: { noExternal: ['kit'] } };

    const catalog = await ssrApp({
      files: {
        ...kit,
        'product.js': `
          import { count } from 'kit';
          export const product = (import.meta.env.SSR ? 'server' : 'browser') + ' ' + count;`,
      },
      federation: { ...catalogOptions, name: 'catalog', exposes: { './product': './product.js' } },
      viteConfig,
    });

    const shop = await ssrApp({
      files: {
        ...kit,
        'render.js': `
          import 'kit';
          export const render = async () => (await import('catalog/product')).product;`,
        'entry-server.js': `
          globalThis.loads = 0;
          export const render = async () => (await import('./render.js')).render();`,
        'main.js': `
          import { render } from './render.js';
          document.body.dataset.product = await render();`,
      },
      federation: { ...shopOptions, name: 'shop' },
      remotes: { catalog },
      viteConfig,
    });

    const { page, pageErrors, waitFor } = await open(shop);
    await waitFor('document.body.dataset.product');

    expect(await page.textContent('#app')).toBe(`server ${loads}`);
    expect(await page.evaluate('document.body.dataset.product')).toBe(`browser ${loads}`);
    expect(pageErrors).toEqual([]);
  }
);

test('renders with the Node target on a server without a browser app', async ({ ssrApp }) => {
  const catalog = await ssrApp({
    files: { 'product.js': `export const product = 'Lamp';` },
    federation: { name: 'catalog', target: 'node', exposes: { './product': './product.js' } },
  });

  const shop = await ssrApp({
    files: {
      'entry-server.js': `
        export const render = async () => (await import('catalog/product')).product;`,
    },
    federation: { name: 'shop', target: 'node' },
    remotes: { catalog },
  });

  expect(await shop.render()).toBe('Lamp');
});
