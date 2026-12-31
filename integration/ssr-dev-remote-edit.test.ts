import { version, type Plugin, type ViteDevServer } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { getFreePort } from './helpers/browser';
import { createFederationTest, type AppOptions } from './helpers/federation';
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

describe.runIf(Number(version.split('.')[0]) >= 8)('dev SSR after an edit in a remote', () => {
  const price = (value: string) => ({ 'price.js': `export const price = '${value}';\n` });
  const product = `import { price } from './price.js';\nexport default () => price;\n`;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const render = async (server: ViteDevServer) =>
    (await server.ssrLoadModule('/entry-server.js')).render();
  const expectRender = (server: ViteDevServer, expected: string) =>
    expect.poll(() => render(server), { timeout: 5000 }).toBe(expected);

  /** Starts a remote and hosts that render its `./product`, connected to it. */
  async function start(
    name: string,
    files: AppOptions['files'],
    plugins: Plugin[] = [],
    hosts = 1
  ) {
    const { devApp } = await createFederationTest();
    const dev = { remoteHmr: true };
    const port = await getFreePort();
    const startRemote = (files: AppOptions['files'], file = './product.js') =>
      devApp({
        files,
        federation: { name, exposes: { './product': file }, dev },
        viteConfig: { plugins, server: { port, strictPort: true } },
      });
    const remote = await startRemote(files);
    const servers: ViteDevServer[] = [];
    for (let i = 0; i < hosts; i++) {
      const { server } = await devApp({
        files: { 'entry-server.js': `export { default as render } from '${name}/product';\n` },
        federation: { name: `${name}Host${i}`, dev },
        remotes: { [name]: remote },
        viteConfig: { appType: 'custom' },
      });
      servers.push(server);
    }
    await expect.poll(() => remote.server.ws.clients.size).toBe(hosts);
    return { remote, servers, startRemote };
  }

  it('updates every host after the remote rendered the edit itself', async () => {
    const files = { 'product.js': product, ...price('10') };
    const { remote, servers } = await start('several', files, [], 2);
    for (const server of servers) await expectRender(server, '10');
    for (const value of ['12', '15']) {
      await remote.writeFiles(price(value));
      // From then on, the server of the remote tells every host that its code is current.
      await expect
        .poll(async () => (await remote.server.ssrLoadModule('/product.js')).default())
        .toBe(value);
      for (const server of servers) await expectRender(server, value);
    }
  }, 30_000);

  it('uses the exposes of a restarted remote', async () => {
    const files = { 'product.js': product, ...price('10') };
    const { remote, servers, startRemote } = await start('restarted', files);
    await expectRender(servers[0], '10');
    await remote.server.close();
    await startRemote({ 'new.js': `export default () => 'new';\n` }, './new.js');
    await expectRender(servers[0], 'new');
  }, 30_000);

  it('renders an edit that another module of the remote accepts', async () => {
    const accept = `import.meta.hot?.accept('./price.js', () => {});\n`;
    const files = { 'product.js': product + accept, ...price('10') };
    const { remote, servers } = await start('accepting', files);
    await expectRender(servers[0], '10');
    await remote.writeFiles(price('12'));
    await expectRender(servers[0], '12');
  }, 30_000);

  it.each([0, 1])(
    'renders an edit made while the host loads the remote (%i other pages)',
    async (pages) => {
      let onLoad = () => {};
      const isLoading = new Promise<void>((resolve) => (onLoad = resolve));
      const slow: Plugin = {
        name: 'slow',
        async transform(_code, id) {
          if (!id.includes('/slow.js')) return;
          onLoad();
          await wait(1000);
        },
      };
      const files = {
        'product.js': `${product}import './slow.js';\n`,
        'slow.js': '',
        ...price('10'),
      };
      const { remote, servers } = await start(`loading${pages}`, files, [slow]);
      const first = render(servers[0]);
      await isLoading;
      await wait(200);
      await remote.writeFiles(price('12'));
      await wait(200);
      // The load from before the edit has the old module.
      if (pages) await render(servers[0]);
      await first;
      await expectRender(servers[0], '12');
    },
    30_000
  );
});
