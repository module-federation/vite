import { version, type Plugin } from 'vite';
import { expect, it, vi } from 'vitest';
import { getFreePort } from './helpers/browser';
import { createFederationTest } from './helpers/federation';
import { react } from './helpers/react';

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
it.runIf(Number(version.split('.')[0]) >= 8).each([true, 'full-reload'] as const)(
  'renders the current code of a remote on the server in dev with remoteHmr: %s',
  async (remoteHmr) => {
    const { devApp } = await createFederationTest();
    const dev = { remoteHmr };
    const catalog = await devApp({
      files: {
        'price.js': `export const price = '10 EUR';`,
        'product.js': `import { price } from './price.js'; export default () => 'Lamp, ' + price;`,
      },
      federation: { name: 'catalog', exposes: { './product': './product.js' }, dev },
      viteConfig: { plugins: [await react()], server: { port: await getFreePort() } },
    });
    const shop = await devApp({
      files: {
        'entry-server.js': `
          import product from 'catalog/product';
          let renders = 0;
          export const render = () => product() + ', render ' + ++renders;`,
      },
      federation: { name: 'shop', dev },
      remotes: { catalog },
      viteConfig: { appType: 'custom', plugins: [await react(), ssr] },
    });
    const getPage = async () => (await fetch(shop.origin)).text();
    const catalogRequest = vi.fn();

    await vi.waitFor(() => expect(catalog.server.ws.clients.size).toBe(1));
    expect(await getPage()).toMatch('Lamp, 10 EUR');
    catalog.server.httpServer?.on('request', catalogRequest);
    expect(await getPage()).toBe('Lamp, 10 EUR, render 2');
    expect(catalogRequest).not.toHaveBeenCalled();

    await catalog.writeFiles({ 'price.js': `export const price = '12 EUR';` });
    await expect.poll(getPage).toMatch('Lamp, 12 EUR');

    await catalog.server.close();
    expect(await getPage()).toMatch('Lamp, 12 EUR');

    await catalog.writeFiles({ 'price.js': `export const price = '15 EUR';` });
    await catalog.restart();
    await expect.poll(getPage, { timeout: 5000 }).toMatch('Lamp, 15 EUR');
  }
);
