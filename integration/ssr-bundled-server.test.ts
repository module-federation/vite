import {
  isRunnableDevEnvironment,
  mergeConfig,
  version,
  type UserConfig,
  type ViteDevServer,
} from 'vite';
import { describe, expect, it } from 'vitest';
import { getFreePort } from './helpers/browser';
import { createFederationTest, type AppOptions } from './helpers/federation';
import { nodeModules } from './helpers/react';
import { pkg } from './helpers/workspace';

const unbundled: UserConfig = {};
const bundledServer: UserConfig = {
  environments: {
    ssr: { isBundled: true, build: { rolldownOptions: { input: '/entry-server.js' } } },
  },
};
const bundledClientAndServer: UserConfig = {
  ...bundledServer,
  experimental: { bundledDev: true },
};

const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };
const dev = { remoteHmr: true };

const catalog = {
  nodeModules,
  files: {
    'main.js': '',
    'entry-server.js': '',
    'price.js': `export const price = '10 EUR';`,
    'Product.jsx': `
      import { useState } from 'react';
      import { price } from './price.js';
      export default function Product() {
        const [name] = useState(import.meta.env.SSR ? 'Lamp' : 'Lamp for browsers');
        return <b>{name}, {price}</b>;
      }
    `,
  },
  federation: { name: 'catalog', exposes: { './Product': './Product.jsx' }, shared, dev },
} satisfies AppOptions;

let hosts = 0;
function shop(catalog: { origin: string }, viteConfig: UserConfig): AppOptions {
  // All tests share one federation runtime, which tells hosts and remotes apart by their name.
  const name = `catalog${++hosts}`;
  return {
    nodeModules,
    files: {
      'entry-server.js': `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        export async function render() {
          const { default: Product } = await import('${name}/Product');
          return renderToStaticMarkup(createElement(Product));
        }
      `,
    },
    federation: { name: `shop${hosts}`, shared, dev },
    remotes: { [name]: catalog },
    viteConfig,
  };
}

async function render({ environments: { ssr } }: ViteDevServer): Promise<string> {
  if (!isRunnableDevEnvironment(ssr)) throw new Error('The SSR environment has no runner');
  return (await ssr.runner.import('/entry-server.js')).render();
}

// Older versions do not bundle servers in dev.
describe.runIf(Number.parseInt(version) >= 8)('dev SSR with a bundled server', () => {
  it.each([
    ['a host that bundles its server', bundledServer, unbundled],
    ['a host that bundles its client and server', bundledClientAndServer, unbundled],
    ['a remote that bundles its server', unbundled, bundledServer],
    ['a remote that bundles its client and server', unbundled, bundledClientAndServer],
  ])('renders a remote React component with %s', async (_setup, hostConfig, remoteConfig) => {
    const { devApp } = await createFederationTest();
    const remote = await devApp({ ...catalog, viteConfig: remoteConfig });
    const { server } = await devApp(shop(remote, hostConfig));

    expect(await render(server)).toBe('<b>Lamp, 10 EUR</b>');
  });

  it.each([
    ['a host', unbundled],
    ['a host that bundles its server', bundledServer],
  ])(
    'renders a remote from production before and after a restart of %s',
    async (_setup, config) => {
      const { app, devApp } = await createFederationTest();
      const remote = await app({ ...catalog, ssr: 'entry-server.js' });
      const { server } = await devApp(shop(remote, config));

      expect(await render(server)).toBe('<b>Lamp, 10 EUR</b>');
      await server.restart();
      expect(await render(server)).toBe('<b>Lamp, 10 EUR</b>');
    }
  );

  it('bundles a shared package that Node cannot load with resolve.noExternal', async () => {
    const { devApp } = await createFederationTest();
    const { server } = await devApp({
      files: {
        'entry-server.js': `export { render } from 'ui';`,
        ...pkg(
          'ui',
          { type: 'module', main: 'index.js' },
          {
            'index.js': `import './ui.css'; export const render = () => 'ui';`,
            'ui.css': '',
          }
        ),
      },
      federation: { name: 'app', shared: ['ui'] },
      viteConfig: mergeConfig(bundledServer, {
        environments: { ssr: { resolve: { noExternal: ['ui'] } } },
      }),
    });

    expect(await render(server)).toBe('ui');
  });

  it('renders an edit in a remote with dev.remoteHmr', async () => {
    const { devApp } = await createFederationTest();
    const server = { port: await getFreePort() };
    const remote = await devApp({ ...catalog, viteConfig: { ...bundledServer, server } });
    const host = await devApp(shop(remote, bundledServer));
    await expect.poll(() => remote.server.ws.clients.size).toBe(1);
    expect(await render(host.server)).toBe('<b>Lamp, 10 EUR</b>');

    await remote.writeFiles({ 'price.js': `export const price = '12 EUR';` });
    await expect.poll(() => render(host.server), { timeout: 5000 }).toBe('<b>Lamp, 12 EUR</b>');
  });
});
