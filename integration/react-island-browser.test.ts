import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version as viteVersion } from 'vite';
import { expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';

const nodeModules = 'examples/vite-vite/vite-remote/node_modules';

// Vite 5 writes the SSR build's `remoteEntry.js` over the one for the browser.
// Bundled dev does not run the SSR build that this test needs.
it.skipIf(viteVersion.startsWith('5.') || bundledDev)(
  'renders a React island of a remote on the server and hydrates it in the browser',
  async () => {
    const { app, open } = await createFederationTest();
    const shop = await app({
      nodeModules,
      files: {
        'main.js': '',
        'counter/index.js': `export { default } from './Counter.js';`,
        'counter/Counter.js': `
          import { createElement, useState } from 'react';
          export default function Counter({ start }) {
            const [count, setCount] = useState(start);
            return createElement('button', { onClick: () => setCount(count + 1) }, count);
          }`,
        'entry-server.js': `export { default } from './counter';`,
      },
      federation: {
        name: 'shop',
        manifest: true,
        exposes: { './Counter': './counter' },
        experiments: { ssrMode: 'ISLAND' },
      },
      viteConfig: { ssr: { noExternal: true } },
      ssr: 'entry-server.js',
    });
    const host = await app({
      nodeModules,
      files: {
        'main.js': `
          import { loadRemote } from '@module-federation/runtime';
          const { __mf_island } = await loadRemote('shop/Counter');
          await __mf_island.hydrate(document.body);
          document.body.dataset.hydrated = '';`,
        'entry-server.js': `
          import { createElement } from 'react';
          import { renderToReadableStream } from 'react-dom/server';
          import Counter from 'shop/Counter?mf-island';
          export const render = async () => {
            const stream = await renderToReadableStream(createElement(Counter, { start: 5 }));
            return new Response(stream).text();
          };`,
      },
      federation: { name: 'host' },
      remotes: { shop: { ...shop, entry: 'mf-manifest.json' } },
      ssr: 'entry-server.js',
    });

    const { render } = await import(pathToFileURL(path.join(host.outDir, 'entry-server.js')).href);
    const html = await render();
    expect(html).toContain('<button>5</button>');

    await appendFile(path.join(host.outDir, 'index.html'), html);
    const { page, pageErrors, waitFor } = await open(host);
    await waitFor('document.body.dataset.hydrated === ""');
    await page.click('button');
    expect(await page.textContent('button')).toBe('6');
    expect(pageErrors).toEqual([]);
  },
  60_000
);
