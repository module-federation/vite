import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

it('runs the inline scripts of each page in order, before and after the entry', async () => {
  const { devApp, open } = await createFederationTest();
  const html = (name: string) => `
    <script type="module">window.order = ['${name}'];</script>
    <script type="module" src="/main.js"></script>
    <script type="module">window.order.push('last');</script>`;
  const { origin } = await devApp({
    files: {
      ...pkg('kit', { main: 'index.js' }, { 'index.js': `export const kit = 'kit';` }),
      'index.html': html('home'),
      'about.html': html('about'),
      'main.js': `import { kit } from 'kit'; window.order.push(kit);`,
    },
    federation: { name: 'host', shared: ['kit'] },
    viteConfig: { build: { rollupOptions: { input: ['index.html', 'about.html'] } } },
  });
  const home = await open({ origin });
  const about = await open({ origin: `${origin}/about.html` });

  await expect.poll(() => home.page.evaluate('window.order')).toEqual(['home', 'kit', 'last']);
  await expect.poll(() => about.page.evaluate('window.order')).toEqual(['about', 'kit', 'last']);
});
