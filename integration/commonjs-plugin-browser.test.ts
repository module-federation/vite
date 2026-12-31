import commonjs from '@rollup/plugin-commonjs';
import path from 'node:path';
import { build, mergeConfig, version, type UserConfig } from 'vite';
import { expect, it, onTestFinished } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { createFederationTest, createViteConfig } from './helpers/federation';
import { createWorkspace, pkg } from './helpers/workspace';

const theme = (color: string) =>
  pkg('theme', { version: '1.0.0' }, { 'index.js': `exports.color = '${color}';` });

// Vite 5-7 convert only the CommonJS files of packages. The plugin does not work with Vite 8.
it.skipIf(Number(version.split('.')[0]) >= 8)(
  'loads an expose that another CommonJS plugin converts before federation',
  async () => {
    const { app, open } = await createFederationTest();
    const { createProject } = await createWorkspace();
    const root = await createProject('remote', {
      files: {
        'main.js': '',
        'src/widget.js': `import settings from './settings.js'; export default settings.color;`,
        'src/settings.js': `module.exports = { color: require('theme').color };`,
        ...theme('red'),
      },
    });
    await build(
      mergeConfig<UserConfig, UserConfig>(
        { plugins: [{ ...commonjs({ include: '**/src/**' }), enforce: 'pre' }] },
        createViteConfig({
          root,
          federation: {
            name: 'remote',
            exposes: { './widget': './src/widget.js' },
            shared: ['theme'],
          },
        })
      )
    );
    const remote = await serveDirectory(path.join(root, 'dist'));
    onTestFinished(() => remote.close());
    const host = await app({
      files: {
        'main.js': `
          import { color } from 'theme';
          import('remote/widget').then((widget) => {
            document.body.innerText = [color, widget.default].join();
          });`,
        ...theme('blue'),
      },
      federation: { name: 'host', shared: ['theme'] },
      remotes: { remote },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('blue,blue');
  },
  30_000
);
