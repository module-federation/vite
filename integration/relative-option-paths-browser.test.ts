import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

// The root of the app is not the working directory here, as in a monorepo.
it.each(['app', 'devApp'] as const)(
  'resolves relative paths in the options against the root (%s)',
  async (serve) => {
    const { open, ...test } = await createFederationTest();
    const app = await test[serve]({
      files: {
        'src/theme.js': `export const theme = 'share';`,
        'src/plugin.js': `
          export default ({ key = 'plugin' } = {}) => {
            (globalThis.plugins ??= []).push(key);
            return { name: key };
          };`,
        'main.js': `
          import { theme } from 'app/theme';
          document.body.innerText = [theme, ...globalThis.plugins].join();`,
      },
      federation: {
        name: 'app',
        exposes: { './theme': './src/theme.js' },
        runtimePlugins: ['./src/plugin.js', ['./src/plugin', { key: 'plugin with options' }]],
        shared: { 'app/theme': { import: './src/theme', version: '1.0.0' } },
      },
    });

    const { page, waitFor } = await open(app);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('share,plugin,plugin with options');
  },
  30_000
);
