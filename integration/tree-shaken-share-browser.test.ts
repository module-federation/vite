import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it('loads a share with treeShaking and lists its used exports in the manifest', async () => {
  const { app, open } = await createFederationTest();
  const { origin } = await app({
    files: {
      ...pkg(
        'kit',
        { version: '1.0.0', type: 'module', exports: './index.js' },
        { 'index.js': `export const used = 'used'; export const unused = 'unused';` }
      ),
      'widget.js': `export { used } from 'kit';`,
      'main.js': `import { used } from './widget.js'; document.body.textContent = used;`,
    },
    federation: {
      name: 'app',
      manifest: true,
      exposes: { './widget': './widget.js' },
      shared: { kit: { treeShaking: { mode: 'runtime-infer' } } },
    },
  });

  const { page, waitFor } = await open({ origin });
  await waitFor(() => document.body.innerText);
  expect(await page.innerText('body')).toBe('used');

  const manifest = await (await fetch(`${origin}/mf-manifest.json`)).json();
  expect(manifest.shared).toMatchObject([{ name: 'kit', usedExports: ['used'] }]);
});
