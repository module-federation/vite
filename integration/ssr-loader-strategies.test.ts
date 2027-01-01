import { createRequire } from 'node:module';
import path from 'node:path';
import { createInstance } from '@module-federation/runtime';
import { expect, it } from 'vitest';
import ssrEntryLoader from '../src/utils/ssrEntryLoader';
import { bundledDev, createFederationTest } from './helpers/federation';
import { createWorkspace, pkg } from './helpers/workspace';

// Bundled dev does not run the SSR build that this test needs.
it.skipIf(bundledDev).each(['temp-file', 'vm'] as const)(
  'a server loads a remote with the packages of the host (%s)',
  async (strategy) => {
    const { app } = await createFederationTest();
    const { createProject } = await createWorkspace();
    const kit = pkg(
      'kit',
      { version: '1.0.0', exports: { '.': './index.js', './*': './*.js' } },
      {
        'index.js': `exports.names = [];`,
        'button.js': `const { names } = require('kit'); exports.add = (name) => names.push(name);`,
      }
    );
    const { origin } = await app({
      files: {
        ...kit,
        // The remote contains this package, which requires a shared one.
        ...pkg('legacy', {}, { 'index.js': `exports.count = () => require('kit').names.length;` }),
        'main.js': '',
        'widget.js': `import { names } from 'kit';
          import { add } from 'kit/button';
          import { count } from 'legacy';
          export const render = async () => {
            add('remote ' + count());
            return (await import('./list.js')).list(names);
          };`,
        'list.js': `export const list = (names) => names.join();`,
        'entry-server.js': `export { render } from './widget.js';`,
      },
      federation: { name: 'remote', exposes: { './widget': './widget.js' } },
      viteConfig: { ssr: { noExternal: ['legacy'] } },
      ssr: 'entry-server.js',
    });
    const kitPath = path.join(
      await createProject('host', { files: kit }),
      'node_modules/kit/index.js'
    );
    const host = createInstance({
      name: `host-${strategy}`,
      remotes: [{ name: 'remote', entry: `${origin}/remoteEntry.js`, type: 'module' }],
      plugins: [
        ssrEntryLoader({
          strategy,
          resolvedShared: { kit: kitPath, 'kit/': kitPath },
        }),
      ],
    });
    createRequire(kitPath)(kitPath).names.push('host');

    const widget = await host.loadRemote<{ render: () => Promise<string> }>('remote/widget');

    expect(await widget?.render()).toBe('host,remote 1');
  }
);

it('a server loads a remote that Rspack built', async () => {
  const { serveFiles } = await createFederationTest();
  const { origin } = await serveFiles({
    'mf-manifest.json': JSON.stringify({
      id: 'shop',
      name: 'shop',
      metaData: {
        name: 'shop',
        globalName: 'shop',
        type: 'app',
        publicPath: 'auto',
        buildInfo: { buildVersion: '1', buildName: 'shop' },
        remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
        ssrRemoteEntry: { name: 'server.js', path: '', type: 'commonjs-module' },
      },
      shared: [],
      remotes: [],
      exposes: [],
    }),
    'server.js': `module.exports.shop = { init() {}, get: async () => () => ({ name: 'cart' }) };`,
  });
  const host = createInstance({
    name: 'host-rspack',
    remotes: [{ name: 'shop', entry: `${origin}/mf-manifest.json` }],
    plugins: [ssrEntryLoader()],
  });

  expect(await host.loadRemote('shop/cart')).toEqual({ name: 'cart' });
});
