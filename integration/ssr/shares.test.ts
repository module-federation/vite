import { describe, expect } from 'vitest';
import { test } from '../helpers/ssr';
import { pkg } from '../helpers/workspace';

const kit = (version: string, copy: string) =>
  pkg(
    'kit',
    { version, type: 'module', exports: './index.js' },
    { 'index.js': `export const copy = '${copy}';` }
  );

describe('a remote with an import: false share', () => {
  const remote = {
    files: {
      ...kit('1.0.5', 'remote'),
      'product.js': `import { copy } from 'kit'; export const product = copy;`,
    },
    federation: {
      name: 'catalog',
      exposes: { './product': './product.js' },
      shared: { kit: { import: false as const, requiredVersion: '^1.0.0' } },
    },
  };

  const host = (version: string) => ({
    files: {
      ...kit(version, 'host'),
      'entry-server.js': `
        import { copy } from 'kit';
        export const render = async () => [copy, (await import('catalog/product')).product];`,
    },
    federation: { name: 'shop', shared: { kit: { requiredVersion: `^${version}` } } },
  });

  test('uses the copy of the host', async ({ ssrApp }) => {
    const catalog = await ssrApp(remote);
    const shop = await ssrApp({ ...host('1.0.0'), remotes: { catalog } });

    expect(await shop.render()).toEqual(['host', 'host']);
  });

  test('still loads, with a warning, if the host has no matching version', async ({ ssrApp }) => {
    const catalog = await ssrApp(remote);
    const shop = await ssrApp({ ...host('2.0.0'), remotes: { catalog } });

    expect((await shop.render())[0]).toBe('host');

    expect(shop.logs.join()).toContain(
      'Shared module "kit" has "import: false", but no provider was available'
    );
  });
});

test('renders modules that use a shared package while they load', async ({ ssrApp }) => {
  const app = await ssrApp({
    files: {
      ...pkg(
        'ui',
        { version: '1.0.0', type: 'module', exports: './index.js' },
        {
          'index.js': `
            export const defineComponent = ({ setup }) => ({ render: setup() });
            export const h = (tag, children) => '<' + tag + '>' + children + '</' + tag + '>';`,
        }
      ),
      'App.js': `
        import { defineComponent, h } from 'ui';
        export default defineComponent({ setup: () => () => h('h1', 'Shop') });`,
      'entry-server.js': `import App from './App.js'; export const render = () => App.render();`,
    },
    federation: {
      name: 'shop',
      exposes: { './App': './App.js' },
      shared: { ui: { singleton: true } },
      shareStrategy: 'version-first',
      hostInitInjectLocation: 'entry',
    },
    viteConfig: { ssr: { noExternal: true } },
  });

  expect(await app.render()).toBe('<h1>Shop</h1>');
});

test('bundles a shared package that Node cannot load', async ({ ssrApp }) => {
  const app = await ssrApp({
    files: {
      ...pkg(
        'ui',
        { type: 'module', main: 'index.js' },
        { 'index.js': `import './ui.css'; export const render = () => 'ui';`, 'ui.css': '' }
      ),
      'entry-server.js': `export { render } from 'ui';`,
    },
    federation: { name: 'shop', shared: ['ui'] },
    viteConfig: { ssr: { noExternal: ['ui'] } },
  });

  expect(await app.render()).toBe('ui');
});

describe('a shared package with an entry for browsers and one for servers', () => {
  const entry = (name: string) => `export const name = '${name}'; export default {};`;

  const library = (name: string) =>
    pkg(
      name,
      {
        version: '1.0.0',
        type: 'module',
        exports: {
          '.': { browser: './browser.js', default: './server.js' },
          './custom': { 'custom-server': './server.js', default: './browser.js' },
        },
      },
      { 'browser.js': entry('browser'), 'server.js': entry('server') },
      'packages'
    );

  test.for([
    ['eager', { singleton: true, eager: true }],
    ['lazy', { singleton: true }],
    ['tree-shaken', { singleton: true, treeShaking: { mode: 'runtime-infer' } }],
  ] as const)('of a monorepo uses each in its place (%s)', async ([, share], { ssrApp, open }) => {
    const app = await ssrApp({
      files: {
        'package.json': JSON.stringify({
          type: 'module',
          dependencies: { lib: 'workspace:*', ui: 'workspace:*' },
        }),
        ...library('lib'),
        // Only this package has access to `icons`, as with pnpm.
        ...pkg(
          'ui',
          {
            version: '1.0.0',
            type: 'module',
            exports: './index.js',
            dependencies: { icons: 'workspace:*' },
          },
          { 'index.js': `export { name as icons } from 'icons';` },
          'packages'
        ),
        ...library('icons'),
        'names.js': `
          import { name as lib } from 'lib';
          import { name as custom } from 'lib/custom';
          import { icons } from 'ui';

          export const names = [lib, custom, icons].join();`,
        'main.js': `import { names } from './names.js'; document.body.dataset.names = names;`,
        'entry-server.js': `import { names } from './names.js'; export const render = () => names;`,
      },
      links: {
        lib: 'packages/lib',
        ui: 'packages/ui',
        '../packages/ui/node_modules/icons': 'packages/icons',
      },
      federation: {
        name: 'shop',
        // Adds the shared map to the server.
        remotes: { catalog: 'catalog@http://127.0.0.1:9/remoteEntry.js' },
        shared: { lib: share, 'lib/custom': share, icons: share },
      },
      viteConfig: {
        ssr: { noExternal: true, resolve: { conditions: ['custom-server'] } },
        builder: { sharedConfigBuild: true, sharedPlugins: true },
      },
    });

    const { page } = await open(app);

    await expect
      .poll(() => page.evaluate('document.body.dataset.names'))
      .toBe('browser,browser,browser');

    expect(await page.textContent('#app')).toBe('server,server,server');
  });
});
