import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Plugin } from 'vite';
import { expect } from 'vitest';
import { test } from '../helpers/ssr';

const catalog = {
  files: { 'product.js': `export const product = 'Lamp';` },
  federation: { name: 'catalog', exposes: { './product': './product.js' } },
};

test.for(['virtual', 'workspace'] as const)(
  'initializes the runtime for a %s module outside of the app before its first call',
  async (kind, { ssrApp }) => {
    const code = `
      import { getInstance, loadRemote } from '@module-federation/runtime';

      const runtime = getInstance()?.name;
      const { product } = await loadRemote('catalog/product');
      export const render = () => [runtime, product];`;

    const virtual: Plugin = {
      name: 'virtual-page',
      resolveId: (id) => (id === 'virtual:page' ? '\0virtual:page' : undefined),
      load: (id) => (id === '\0virtual:page' ? code : undefined),
    };

    const workspace: Plugin = {
      name: 'workspace-page',
      enforce: 'pre',
      async resolveId(id) {
        if (id !== 'virtual:page') return;
        const directory = path.join(this.environment.config.root, '../page');
        await mkdir(directory, { recursive: true });
        await writeFile(path.join(directory, 'page.js'), code);
        return path.join(directory, 'page.js');
      },
    };

    const shop = await ssrApp({
      files: { 'entry-server.js': `export { render } from 'virtual:page';` },
      federation: { name: 'shop' },
      remotes: { catalog: await ssrApp(catalog) },
      viteConfig: { plugins: [kind === 'virtual' ? virtual : workspace] },
    });

    expect(await shop.render()).toEqual(['shop', 'Lamp']);
  }
);

test('only adds the host initialization to modules that need it', async ({ ssrApp }) => {
  const shop = await ssrApp({
    files: { 'price.js': `export const price = 10;` },
    federation: { name: 'shop' },
    remotes: { catalog: { origin: 'http://127.0.0.1:9' } },
  });

  const price = await shop.server!.environments.ssr.transformRequest('/price.js');

  expect(price?.code).not.toContain('__H_A_I__');
});
