import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it.each([
  { framework: 'framework', renderer: 'renderer', accepts: '19.0.0', selected: '19.0.0' },
  { framework: 'framework', renderer: 'renderer', accepts: '^19.0.0', selected: '19.1.0' },
  { framework: 'framework', renderer: 'renderer', accepts: '^18.0.0', selected: '19.1.0' },
  { framework: 'react', renderer: 'react-dom', accepts: '^19.0.0', selected: '19.0.0' },
])(
  'shares $framework $selected when the host bundles $renderer, which accepts $accepts',
  async ({ framework, renderer, accepts, selected }) => {
    const { app, open } = await createFederationTest();
    const shared = { [framework]: { singleton: true } };
    const createFramework = (version: string) =>
      pkg(
        framework,
        { version, type: 'module', main: 'index.js' },
        { 'index.js': `export const version = '${version}';` }
      );

    const remote = await app({
      files: {
        ...createFramework('19.1.0'),
        'main.js': `export { version } from '${framework}';`,
      },
      federation: { name: 'remote', exposes: { './version': './main.js' }, shared },
    });
    const host = await app({
      files: {
        ...createFramework('19.0.0'),
        ...pkg(
          renderer,
          {
            version: '19.0.0',
            type: 'module',
            main: 'index.js',
            peerDependencies: { [framework]: accepts },
          },
          { 'index.js': `export { version as rendererVersion } from '${framework}';` }
        ),
        'main.js': `
          import { version } from '${framework}';
          import { rendererVersion } from '${renderer}';

          const remote = await import('remote/version');
          window.versions = [version, rendererVersion, remote.version];
        `,
      },
      federation: { name: 'host', shared },
      remotes: { remote },
      viteConfig: { build: { target: 'esnext' } },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => 'versions' in window);

    expect(await page.evaluate('versions')).toEqual([selected, selected, selected]);
  },
  30_000
);
