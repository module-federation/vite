import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version, type Plugin } from 'vite';
import { describe, expect } from 'vitest';
import { test, type SsrAppOptions } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

const it = test.extend('catalog', { scope: 'file' }, ({ sharedSsrApp }) =>
  sharedSsrApp({
    files: { 'product.js': `export const product = 'Lamp';` },
    federation: { name: 'catalog', exposes: { './product': './product.js' } },
  })
);

const viteMajor = Number.parseInt(version);

const readProduct = `
  import { getInstance, loadRemote } from '@module-federation/runtime';

  const runtime = getInstance()?.name;

  export const render = async () =>
    [runtime, (await loadRemote('catalog/product')).product];`;

it('renders with a CommonJS server', async ({ ssrApp, catalog }) => {
  const commonjs: Plugin = {
    name: 'commonjs-server',
    config: (_, { isSsrBuild }) =>
      isSsrBuild
        ? {
            build: {
              rollupOptions: {
                output: { format: 'cjs', entryFileNames: '[name].js', chunkFileNames: '[hash].js' },
              },
            },
          }
        : {},
  };

  const shop = await ssrApp({
    files: { 'package.json': '{}', 'entry-server.js': readProduct },
    federation: { name: 'shop' },
    remotes: { catalog },
    viteConfig: { plugins: [commonjs] },
  });

  expect(await shop.render()).toEqual(['shop', 'Lamp']);
});

describe('a dependency that uses the runtime', () => {
  const shop: SsrAppOptions = {
    files: {
      ...pkg('consumer', { type: 'module', exports: './index.js' }, { 'index.js': readProduct }),
      'entry-server.js': `export { render } from 'consumer';`,
    },
    federation: { name: 'shop' },
  };

  it('uses the one of the app if it is bundled', async ({ ssrApp, catalog }) => {
    const viteConfig = { ssr: { noExternal: ['consumer'] } };
    const app = await ssrApp({ ...shop, viteConfig, remotes: { catalog } });

    expect(await app.render()).toEqual(['shop', 'Lamp']);
  });

  it('has none if it is external', async ({ ssrApp, catalog }) => {
    const app = await ssrApp({ ...shop, remotes: { catalog } });

    await expect(app.render()).rejects.toThrow('RUNTIME-009');
  });
});

const countInits = {
  'count-inits.js': `
    globalThis.inits = [];

    export default () => ({
      name: 'count-inits',
      beforeInit(args) {
        globalThis.inits.push(args.userOptions.name);
        return args;
      },
    });`,
};

it.for([
  ['build', 'version-first', false],
  ['build', 'loaded-first', false],
  ...(viteMajor >= 7
    ? ([
        ['app-build', 'version-first', false],
        ['app-build', 'loaded-first', true],
      ] as const)
    : []),
] as const)(
  'an app that loads its own container has one runtime (%s, %s, sharedConfigBuild: %s)',
  async ([mode, shareStrategy, sharedConfigBuild], { ssrApp, catalog }) => {
    const shop = await ssrApp({
      mode,
      files: {
        ...countInits,
        'cart.js': `
          import { getInstance } from '@module-federation/runtime';
          export const runtime = getInstance();`,
        'entry-server.js': `
          import { runtime } from './cart.js';

          export async function render(entry) {
            const container = await import(entry);
            const provider = { version: '1.0.0', get: () => () => ({}), loaded: true };
            const shared = { kit: { '1.0.0': provider } };
            const runtimes = [await container.init(shared), await container.init(shared)];
            const exposed = (await container.get('./cart'))();

            return {
              isSameRuntime: [...runtimes, exposed.runtime].every((other) => other === runtime),
              usesShares: runtime.shareScopeMap.default.kit['1.0.0'] === provider,
              inits: globalThis.inits,
            };
          }`,
      },
      federation: {
        name: 'shop',
        exposes: { './cart': './cart.js' },
        runtimePlugins: ['./count-inits.js'],
        shareStrategy,
      },
      remotes: { catalog },
      viteConfig: { builder: { sharedConfigBuild } },
    });

    const entry = pathToFileURL(path.join(shop.outDir, 'remoteEntry.ssr.js')).href;

    expect(await shop.render(entry)).toEqual({
      isSameRuntime: true,
      usesShares: true,
      inits: ['shop'],
    });
  }
);

it.for(['html', 'entry'] as const)(
  'a server without remotes starts without the runtime (%s)',
  async (hostInitInjectLocation, { ssrApp }) => {
    const shop = await ssrApp({
      files: {
        'entry-server.js': `export const render = () => typeof globalThis.__FEDERATION__;`,
      },
      federation: { name: 'shop', hostInitInjectLocation },
    });

    expect(await shop.render()).toBe('undefined');
  }
);
