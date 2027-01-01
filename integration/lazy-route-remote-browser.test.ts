import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it('opens a lazy route in dev after its remotes have loaded, even if one is offline', async () => {
  const { devApp, open } = await createFederationTest();
  const shop = await devApp({
    files: { 'main.js': '', 'title.js': `export const title = 'shop';` },
    federation: { name: 'shop', exposes: { './title': './title.js' } },
  });
  const host = await devApp({
    files: {
      'main.js': `document.body.innerHTML = '<button>Shop</button><p></p>';
        document.querySelector('button').onclick = async () => {
          const route = await import('./route.js');
          document.querySelector('p').textContent = route.text;
        };`,
      'route.js': `import { title } from 'shop/title';
        import { title as offline } from 'offline/title';
        export const text = title + ' and ' + offline;`,
    },
    federation: { name: 'host' },
    remotes: { shop, offline: { origin: 'http://localhost:1' } },
  });

  const { page } = await open(host);
  await page.click('button');

  await expect.poll(() => page.innerText('p'), { timeout: 15_000 }).toBe('shop and undefined');
}, 30_000);
