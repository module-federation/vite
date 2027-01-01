import { expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it('a dev server starts an app after federation if its page has icons and inline scripts', async ({
  skip,
}) => {
  // In bundled dev, Vite also bundles the scripts in <template>, also without this plugin.
  skip(bundledDev);
  const { devApp, open } = await createFederationTest();
  const host = await devApp({
    files: {
      ...pkg('kit', { version: '1.0.0' }, { 'index.js': `export const text = 'shared';` }),
      'index.html': `<!DOCTYPE html><html><head><title>Shop &amp; Cart</title></head><body>
        <!-- <script type="module" src="/missing.js"></script> -->
        <svg viewBox="0 0 8 8"><title>Logo</title><style>path { fill: red; }</style><path d="M0 0"/>
          <foreignObject><div>1 &lt; 2<br></div></foreignObject></svg>
        <template><script type="module" src="/missing.js"></script></template>
        <script>var html = '<!-- <script><\\/script> -->'; if (1 < 2) window.inline = true;</script>
        <output></output><script type="module" src="/main.js?a=1&amp;b=2"></script></body></html>`,
      'main.js': `import { text } from 'kit'; document.querySelector('output').textContent = text;`,
    },
    federation: { name: 'host', shared: ['kit'] },
  });

  const { page, pageErrors, waitFor } = await open(host);
  await waitFor(() => document.querySelector('output')?.textContent);

  expect(await page.innerText('output')).toBe('shared');
  expect(pageErrors).toEqual([]);
});
