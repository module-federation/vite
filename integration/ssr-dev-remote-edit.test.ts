import { version, type Plugin } from 'vite';
import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

const ssr: Plugin = {
  name: 'ssr',
  configureServer: (server) => () => {
    server.middlewares.use(async (_req, res, next) => {
      try {
        const { render } = await server.ssrLoadModule('/entry-server.js');
        res.end(render());
      } catch (error) {
        next(error);
      }
    });
  },
};

// Older versions do not load remotes on the server in dev.
it.runIf(Number(version.split('.')[0]) >= 8)(
  'renders the current code of a remote on the server in dev',
  async () => {
    const { devApp } = await createFederationTest();
    const catalog = await devApp({
      files: {
        'price.js': `export const price = '10 EUR';`,
        'product.js': `import { price } from './price.js'; export default () => 'Lamp, ' + price;`,
      },
      federation: { name: 'catalog', exposes: { './product': './product.js' } },
    });
    const shop = await devApp({
      files: {
        'entry-server.js': `
          import product from 'catalog/product';
          let renders = 0;
          export const render = () => product() + ', render ' + ++renders;`,
      },
      federation: { name: 'shop' },
      remotes: { catalog },
      viteConfig: { appType: 'custom', plugins: [ssr] },
    });
    const getPage = async () =>
      (await fetch(shop.origin, { headers: { accept: 'text/html' } })).text();

    // The server keeps its state as long as the remote does not change.
    expect(await getPage()).toBe('Lamp, 10 EUR, render 1');
    expect(await getPage()).toBe('Lamp, 10 EUR, render 2');

    await catalog.writeFiles({ 'price.js': `export const price = '12 EUR';` });
    await expect.poll(getPage).toMatch('Lamp, 12 EUR');

    await catalog.server.close();
    expect(await getPage()).toMatch('Lamp, 12 EUR');
  }
);
