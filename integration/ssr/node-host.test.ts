import { createRequire } from 'node:module';
import { getInstance, init, loadRemote } from '@module-federation/runtime';
import { expect } from 'vitest';
import ssrEntryLoader, { revalidate } from '../../src/utils/ssrEntryLoader';
import { test } from '../helpers/ssr';

const require = createRequire(import.meta.url);

// A server that Vite does not build: it initializes the runtime itself.
test('a plain Node host keeps one instance of a remote that it loads again', async ({ ssrApp }) => {
  const catalog = await ssrApp({
    files: { 'product.js': `export const product = 'Lamp';` },
    federation: { name: 'catalog', exposes: { './product': './product.js' } },
  });

  init({
    name: 'node-host',
    remotes: [{ name: 'catalog', type: 'module', entry: `${catalog.origin}/remoteEntry.js` }],
    plugins: [
      ssrEntryLoader({
        resolvedShared: {
          '@module-federation/runtime': require.resolve('@module-federation/runtime'),
        },
      }),
    ],
  });

  for (const isSecond of [false, true]) {
    if (isSecond) revalidate();
    expect(await loadRemote('catalog/product')).toMatchObject({ product: 'Lamp' });
  }

  expect(getInstance()?.name).toBe('node-host');
  const names = globalThis.__FEDERATION__.__INSTANCES__.map(({ name }) => name);
  expect(names.filter((name) => name === 'catalog')).toHaveLength(1);
});
