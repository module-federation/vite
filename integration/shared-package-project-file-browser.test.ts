import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const installedKit = {
  ESM: pkg(
    'kit',
    { version: '1.0.0', type: 'module', exports: './index.js' },
    { 'index.js': `export default { source: 'installed package' };` }
  ),
  CommonJS: pkg(
    'kit',
    { version: '1.0.0', main: './index.js' },
    { 'index.js': `module.exports = { source: 'installed package' };` }
  ),
};

it.each([
  ['ESM', 'kit.js'],
  ['ESM', 'kit/index.js'],
  ['CommonJS', 'kit.js'],
] as const)(
  'shares the installed %s package in dev when the project has its own %s',
  async (format, file) => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      files: {
        ...installedKit[format],
        'index.html': '<!doctype html>',
        [file]: `import kit from 'kit'; export const source = kit.source;`,
      },
      federation: { name: 'remote', exposes: { './kit': `./${file}` }, shared: { kit: {} } },
    });
    const host = await devApp({
      files: {
        'index.html': '<p id="result"></p><script type="module" src="/main.js"></script>',
        'main.js': `import('remote/kit').then(({ source }) => {
          document.querySelector('#result').textContent = source;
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
