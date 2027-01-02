import { expect } from 'vitest';
import { test } from '../helpers/ssr';

test('loads a remote with spaces and percent signs in its file names', async ({ ssrApp }) => {
  const catalog = await ssrApp({
    files: {
      'products.js': `
        export { percent } from './100%.js';
        export { encoded } from './a%20b.js';
        export { space } from './my file.js';`,
      '100%.js': `export const percent = 'percent';`,
      'a%20b.js': `export const encoded = 'encoded';`,
      'my file.js': `export const space = 'space';`,
    },
    federation: { name: 'catalog', exposes: { './products': './products.js' } },
  });

  const shop = await ssrApp({
    files: {
      'entry-server.js': `
        export const render = async () => ({ ...(await import('catalog/products')) });`,
    },
    federation: { name: 'shop' },
    remotes: { catalog },
  });

  expect(await shop.render()).toMatchObject({
    percent: 'percent',
    encoded: 'encoded',
    space: 'space',
  });
});
