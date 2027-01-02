import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it.each([
  ['dev', 'devApp', 'html'],
  ['a build that injects the host init into the entry', 'app', 'entry'],
] as const)(
  'opens a lazy route in %s after its remotes have loaded, even if one is offline',
  async (_, mode, hostInitInjectLocation) => {
    const { [mode]: start, open } = await createFederationTest();
    const shop = await start({
      files: { 'main.js': '', 'title.js': `export const title = 'shop';` },
      federation: { name: 'shop', exposes: { './title': './title.js' } },
    });
    const host = await start({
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
      federation: { name: 'host', hostInitInjectLocation },
      remotes: { shop, offline: { origin: 'http://localhost:1' } },
    });

    const { page } = await open(host);
    await page.click('button');

    await expect.poll(() => page.innerText('p'), { timeout: 15_000 }).toBe('shop and undefined');
  },
  30_000
);

// TanStack Router splits a route into `import('./route.js?tsr-split=component')`.
it.each([
  ['a build', 'app', 'loaded-first'],
  ['dev', 'devApp', 'loaded-first'],
  ['dev', 'devApp', 'version-first'],
] as const)(
  'opens a lazy route with a query after its remotes have loaded in %s (%s, %s)',
  async (_, mode, shareStrategy) => {
    const { app, [mode]: start, open } = await createFederationTest();
    const shop = await app({
      files: { 'main.js': '', 'title.js': `export const title = 'shop';` },
      federation: { name: 'shop', exposes: { './title': './title.js' } },
    });
    const host = await start({
      files: {
        'main.js': `document.body.innerHTML = '<button>Shop</button><p></p>';
          document.querySelector('button').onclick = async () => {
            const route = await import('./route.js?tsr-split=component');
            document.querySelector('p').textContent = route.getText();
          };`,
        'route.js': `import { title } from 'shop/title';
          export const getText = () => 'title: ' + title;`,
      },
      federation: { name: 'host', shareStrategy },
      remotes: { shop },
    });

    const { page } = await open(host);
    await page.click('button');

    await expect.poll(() => page.innerText('p')).not.toBe('');
    expect(await page.innerText('p')).toBe('title: shop');
  },
  30_000
);
