import { expect } from 'vitest';
import { nodeModules } from '../helpers/react';
import { ssrMode, test } from '../helpers/ssr';

const react19 = 'examples/vite-runtime-register/vite-host/node_modules';
const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };

test('renders a remote React component and hydrates it', async ({ ssrApp, open }) => {
  const catalog = await ssrApp({
    nodeModules,
    files: {
      'price.js': `export const price = '10 EUR';`,
      'Product.jsx': `
        import { useState } from 'react';
        import { price } from './price.js';

        export default function Product() {
          const [count, setCount] = useState(0);
          return <button onClick={() => setCount(count + 1)}>Lamp, {price}, {count} in cart</button>;
        }`,
    },
    federation: { name: 'catalog', exposes: { './Product': './Product.jsx' }, shared },
  });

  const shop = await ssrApp({
    nodeModules,
    files: {
      'App.jsx': `
        import { useId } from 'react';
        export const App = ({ Product }) => <main id={useId()}><Product /></main>;`,
      'entry-server.js': `
        import { PassThrough } from 'node:stream';
        import { text } from 'node:stream/consumers';
        import { createElement } from 'react';
        import { renderToPipeableStream } from 'react-dom/server';
        import { App } from './App.jsx';

        export async function render() {
          const { default: Product } = await import('catalog/Product');
          return text(renderToPipeableStream(createElement(App, { Product })).pipe(new PassThrough()));
        }`,
      'main.js': `
        import { createElement } from 'react';
        import { hydrateRoot } from 'react-dom/client';
        import { App } from './App.jsx';

        const { default: Product } = await import('catalog/Product');
        hydrateRoot(document.querySelector('#app'), createElement(App, { Product }));`,
    },
    federation: { name: 'shop', shared },
    remotes: { catalog },
  });

  expect(await shop.render()).toContain('Lamp');

  const { page, pageErrors, consoleErrors } = await open(shop);
  const button = page.locator('button');

  await expect
    .poll(async () => (await button.click(), button.textContent()))
    .toMatch(/Lamp, 10 EUR, [1-9]\d* in cart/);

  expect([...pageErrors, ...consoleErrors]).toEqual([]);
});

// Without this plugin too, a server that Vite bundles in dev has no `require()` in CommonJS
// packages that it imports dynamically, such as React DOM.
test.skipIf(ssrMode === 'dev-bundled')(
  'renders a remote React island and hydrates it',
  async ({ ssrApp, open }) => {
    const catalog = await ssrApp({
      nodeModules: react19,
      files: {
        'counter/index.js': `export { default } from './Counter.js';`,
        'counter/Counter.js': `
          import { createElement, useState } from 'react';

          export default function Counter({ start }) {
            const [count, setCount] = useState(start);
            return createElement('button', { onClick: () => setCount(count + 1) }, count);
          }`,
      },
      federation: {
        name: 'catalog',
        manifest: true,
        exposes: { './Counter': './counter' },
        experiments: { ssrMode: 'ISLAND' },
      },
      viteConfig: ssrMode.startsWith('dev')
        ? { optimizeDeps: { include: ['react', 'react-dom/client'] } }
        : { ssr: { noExternal: true } },
    });

    const shop = await ssrApp({
      nodeModules: react19,
      files: {
        'main.js': `
          import { loadRemote } from '@module-federation/runtime';

          const { __mf_island } = await loadRemote('catalog/Counter');
          await __mf_island.hydrate(document.body);
          document.body.dataset.hydrated = '';`,
        'entry-server.js': `
          import { createElement } from 'react';
          import { renderToReadableStream } from 'react-dom/server';
          import Counter from 'catalog/Counter?mf-island';

          export const render = async () => {
            const stream = await renderToReadableStream(createElement(Counter, { start: 5 }));
            return new Response(stream).text();
          };`,
      },
      federation: { name: 'shop' },
      remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' } },
    });

    expect(await shop.render()).toContain('<button>5</button>');

    const { page, pageErrors, waitFor } = await open(shop);
    await waitFor('document.body.dataset.hydrated === ""');
    await page.click('button');
    await expect.poll(() => page.textContent('button')).toBe('6');
    expect(pageErrors).toEqual([]);
  }
);
