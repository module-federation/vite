/** Loads files with a space in their name, which the browser has to encode in URLs. */
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const name = 'about us';
const cases = (['app', 'devApp'] as const).flatMap((mode) =>
  (['html', 'entry'] as const).map((inject) => [mode, inject] as const)
);

describe('file names with a space', { timeout: 60_000 }, () => {
  it.each(cases)('load in %s with host init in the %s', async (mode, inject) => {
    const test = await createFederationTest();
    const kit = {
      packages: pkg(
        'kit',
        { version: '1.0.0', type: 'module', exports: `./${name}.js` },
        { [`${name}.js`]: `export const kit = 'kit';` }
      ),
      shared: { kit: { singleton: true } },
    };

    const remote = await test[mode]({
      files: {
        ...kit.packages,
        'main.js': '',
        [`${name}/${name}.js`]: `import './${name}.css'; export { kit } from 'kit';`,
        [`${name}/${name}.css`]: 'body { color: rgb(1, 2, 3); }',
      },
      federation: {
        name: 'remote',
        exposes: { './widget': `./${name}/${name}.js` },
        shared: kit.shared,
      },
    });
    const host = await test[mode]({
      files: {
        ...kit.packages,
        'index.html': `<!doctype html><script type="module" src="/${name}.js"></script>`,
        [`${name}.js`]: `import('./${name}/${name}.js');`,
        [`${name}/${name}.js`]: `
          import { kit } from 'kit';
          import('remote/widget').then((widget) => (window.result = [kit, widget.kit]));
        `,
      },
      federation: { name: 'host', hostInitInjectLocation: inject, shared: kit.shared },
      remotes: { remote },
    });

    const failed: string[] = [];
    const { page, pageErrors, waitFor } = await test.open(host, (page) => {
      page.on('response', (response) => {
        const { pathname } = new URL(response.url());
        if (response.status() >= 400 && pathname !== '/favicon.ico') failed.push(pathname);
      });
    });
    await waitFor('window.result');

    expect(await page.evaluate('window.result')).toEqual(['kit', 'kit']);
    await waitFor(`getComputedStyle(document.body).color === 'rgb(1, 2, 3)'`);
    expect({ pageErrors, failed }).toEqual({ pageErrors: [], failed: [] });
  });
});
