import { setTimeout } from 'node:timers/promises';
import type { Plugin } from 'vite';
import { expect } from 'vitest';
import { react } from '../helpers/react';
import { test, type SsrApp, type SsrAppOptions } from '../helpers/ssr';

const dev = { remoteHmr: true };
const price = (value: string) => ({ 'price.js': `export const price = '${value}';` });

const catalog: SsrAppOptions = {
  files: {
    ...price('10'),
    'product.js': `import { price } from './price.js'; export default () => price;`,
  },
  federation: { name: 'catalog', exposes: { './product': './product.js' }, dev },
};

const shop = (remote: SsrApp, name = 'shop'): SsrAppOptions => ({
  files: { 'entry-server.js': `export { default as render } from 'catalog/product';` },
  federation: { name, dev },
  remotes: { catalog: remote },
});

const expectRender = (app: SsrApp, expected: string) =>
  expect.poll(() => app.render()).toBe(expected);

test.for([true, 'full-reload'] as const)(
  'renders the current code of a remote with remoteHmr: %s, also after it restarts',
  async (remoteHmr, { ssrApp }) => {
    const options = { dev: { remoteHmr } };
    const viteConfig = { plugins: [await react()] };

    const remote = await ssrApp({
      ...catalog,
      federation: { ...catalog.federation, ...options },
      viteConfig,
    });

    const host = await ssrApp({
      ...shop(remote),
      federation: { name: 'shop', ...options },
      viteConfig,
    });

    expect(await host.render()).toBe('10');
    const requests = remote.requests.length;
    expect(await host.render()).toBe('10');
    expect(remote.requests).toHaveLength(requests);

    await remote.stop();
    expect(await host.render()).toBe('10');

    await remote.update(price('12'));
    await remote.restart();
    await expectRender(host, '12');

    await remote.update(price('15'));
    await expectRender(host, '15');
  }
);

test('updates every host after the remote rendered the edit itself', async ({ ssrApp }) => {
  const remote = await ssrApp({
    ...catalog,
    files: {
      ...catalog.files,
      'entry-server.js': `export { default as render } from './product.js';`,
    },
  });

  const hosts = [await ssrApp(shop(remote)), await ssrApp(shop(remote, 'admin'))];
  for (const host of hosts) await expectRender(host, '10');

  for (const value of ['12', '15']) {
    await remote.update(price(value));
    // From then on, the server of the remote tells every host that its code is current.
    await expectRender(remote, value);
    for (const host of hosts) await expectRender(host, value);
  }
});

test('uses the exposes of a restarted remote', async ({ ssrApp }) => {
  const remote = await ssrApp(catalog);
  const host = await ssrApp(shop(remote));
  await expectRender(host, '10');

  await remote.stop();

  await ssrApp({
    files: { 'new.js': `export default () => 'new';` },
    federation: { ...catalog.federation, exposes: { './product': './new.js' } },
    viteConfig: { server: { port: Number(new URL(remote.origin).port) } },
  });

  await expectRender(host, 'new');
});

test('renders an edit that another module of the remote accepts', async ({ ssrApp }) => {
  const remote = await ssrApp({
    ...catalog,
    files: {
      ...price('10'),
      'product.js': `
        import { price } from './price.js';

        export default () => price;
        import.meta.hot?.accept('./price.js', () => {});`,
    },
  });

  const host = await ssrApp(shop(remote));
  await expectRender(host, '10');

  await remote.update(price('12'));

  await expectRender(host, '12');
});

test.for([0, 1])(
  'renders an edit made while the host loads the remote (%i other pages)',
  async (pages, { ssrApp }) => {
    let onLoad = () => {};
    const isLoading = new Promise<void>((resolve) => (onLoad = resolve));

    const slow: Plugin = {
      name: 'slow',
      async transform(_code, id) {
        if (!id.includes('/slow.js')) return;
        onLoad();
        await setTimeout(1000);
      },
    };

    const remote = await ssrApp({
      ...catalog,
      files: {
        ...price('10'),
        'product.js': `
          import { price } from './price.js';

          export default () => price;
          import './slow.js';`,
        'slow.js': '',
      },
      viteConfig: { plugins: [slow] },
    });

    const host = await ssrApp(shop(remote));

    const first = host.render();
    await isLoading;
    await setTimeout(200);
    await remote.update(price('12'));
    await setTimeout(200);
    // The load from before the edit has the old module.
    if (pages) await host.render();
    await first;

    await expectRender(host, '12');
  }
);
