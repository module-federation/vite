import { version as viteVersion } from 'vite';
import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it(`keeps disabled capabilities of a remote out of other dev remotes (Vite ${viteVersion})`, async () => {
  const { devApp, open } = await createFederationTest();
  const shared = { 'shared-value': { singleton: true } };
  const sharedValue = pkg(
    'shared-value',
    { version: '1.0.0', main: 'index.js' },
    { 'index.js': `export const value = 'shared';\n` }
  );
  const slim = await devApp({
    files: { 'main.js': '', 'src/slim.js': `export const text = 'slim';\n` },
    federation: {
      name: 'slim',
      exposes: { './text': './src/slim.js' },
      disableRemote: true,
      disableShared: true,
      disableSnapshot: true,
    },
  });
  const full = await devApp({
    files: {
      ...sharedValue,
      'main.js': '',
      'src/full.js': `import { value } from 'shared-value';\nexport const text = value;\n`,
    },
    federation: { name: 'full', exposes: { './text': './src/full.js' }, shared },
  });
  const host = await devApp({
    files: {
      ...sharedValue,
      'index.html': '<div id="root"></div><script type="module" src="/src/main.js"></script>\n',
      // The order matters: the runtime of the second remote starts after the flags of the first.
      'src/main.js': `
        const slim = await import('slim/text');
        const full = await import('full/text');
        document.getElementById('root').textContent = slim.text + ' ' + full.text;
      `,
    },
    remotes: { slim, full },
    viteConfig: { build: { target: 'esnext' } },
    federation: { name: 'host', shared },
  });

  const { page, pageErrors, waitFor } = await open(host);
  await waitFor(() => document.getElementById('root')?.textContent === 'slim shared');
  expect(
    await page.evaluate(() => Object.keys(window).filter((key) => key.startsWith('FEDERATION_')))
  ).toEqual([]);
  expect(pageErrors).toEqual([]);
}, 60_000);
