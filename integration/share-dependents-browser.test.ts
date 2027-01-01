import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const scenarios = [
  { framework: 'framework', renderer: 'renderer', accepts: '19.0.0', selected: '19.0.0' },
  { framework: 'framework', renderer: 'renderer', accepts: '^19.0.0', selected: '19.1.0' },
  { framework: 'framework', renderer: 'renderer', accepts: '^18.0.0', selected: '19.1.0' },
  { framework: 'framework/client', renderer: 'renderer', accepts: '19.0.0', selected: '19.0.0' },
  {
    framework: 'framework',
    renderer: 'workspace-renderer',
    accepts: '19.0.0',
    selected: '19.0.0',
    directory: 'packages',
  },
  { framework: 'react', renderer: 'react-dom', accepts: '^19.0.0', selected: '19.0.0' },
];

it.each(
  (['app', 'devApp'] as const).flatMap((serve) =>
    scenarios.map((scenario) => ({ ...scenario, serve }))
  )
)(
  'shares $framework $selected when the host bundles $renderer, which accepts $accepts ($serve)',
  async ({ framework, renderer, accepts, selected, directory, serve }) => {
    const { open, ...test } = await createFederationTest();
    const shared = { [framework]: { singleton: true } };
    const [frameworkPackage] = framework.split('/');
    const createFramework = (version: string) =>
      pkg(
        frameworkPackage,
        { version, type: 'module', exports: { '.': './index.js', './client': './index.js' } },
        { 'index.js': `export const version = '${version}';` }
      );

    const remote = await test[serve]({
      files: {
        ...createFramework('19.1.0'),
        'main.js': `export { version } from '${framework}';`,
      },
      federation: { name: 'remote', exposes: { './version': './main.js' }, shared },
    });
    const host = await test[serve]({
      files: {
        ...createFramework('19.0.0'),
        ...pkg(
          renderer,
          {
            version: '19.0.0',
            type: 'module',
            main: 'index.js',
            peerDependencies: { [frameworkPackage]: accepts },
          },
          { 'index.js': `export { version as rendererVersion } from '${framework}';` },
          directory
        ),
        'main.js': `
          import { version } from '${framework}';
          import { rendererVersion } from '${renderer}';

          const remote = await import('remote/version');
          window.versions = [version, rendererVersion, remote.version];
        `,
      },
      links: directory ? { [renderer]: `${directory}/${renderer}` } : {},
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

it.each(['app', 'devApp'] as const)(
  'shares a subpath that only a dependency imports (%s)',
  async (serve) => {
    const { open, ...test } = await createFederationTest();
    const files = {
      ...pkg(
        'kit',
        { version: '1.0.0', type: 'module', exports: { './*': './*.js' } },
        { 'instance.js': 'export const instance = {};' }
      ),
      ...pkg(
        'ui',
        { version: '1.0.0', type: 'module', exports: './index.js' },
        { 'index.js': `export { instance } from 'kit/instance';` }
      ),
    };
    const shared = { 'kit/': { singleton: true } };
    const remote = await test[serve]({
      files: { ...files, 'main.js': '', 'widget.js': `export { instance } from 'ui';` },
      federation: { name: 'remote', exposes: { './widget': './widget.js' }, shared },
    });
    const host = await test[serve]({
      files: {
        ...files,
        'main.js': `import { instance } from 'ui'; import * as remote from 'remote/widget';
          document.body.textContent = remote.instance === instance ? 'shared' : 'different';`,
      },
      federation: { name: 'host', shared },
      remotes: { remote },
    });

    const { page } = await open(host);

    await expect.poll(() => page.innerText('body'), { timeout: 15_000 }).toBe('shared');
  },
  60_000
);
