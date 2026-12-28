import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it.each(['kit.js', 'kit/index.js'])(
  'shares the installed package in dev when the project has its own %s',
  async (file) => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      files: {
        ...pkg(
          'kit',
          { version: '1.0.0', type: 'module', exports: './index.js' },
          { 'index.js': `export const source = 'installed package';` }
        ),
        'index.html': '<!doctype html>',
        [file]: `export * from 'kit';`,
      },
      federation: { name: 'remote', exposes: { './kit': `./${file}` }, shared: { kit: {} } },
    });
    const host = await devApp({
      files: {
        'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
        'main.js': `import('remote/kit').then((kit) => {
          document.querySelector('#result').textContent = kit.source;
        });`,
      },
      remotes: { remote },
      federation: { name: 'host' },
    });

    const { page } = await open(host);

    // Vite reloads the page if it optimizes the package only now.
    await expect
      .poll(() => page.locator('#result').textContent(), { timeout: 15_000 })
      .toBe('installed package');
  },
  45_000
);
