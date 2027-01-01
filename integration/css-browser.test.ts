import type { Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { createFederationTest, type AppOptions } from './helpers/federation';

const catalog = {
  files: {
    'main.js': '',
    'Product.js': `
      import './product.css';
      import styles from './product.module.css';
      export const className = 'product ' + styles.card;
      export const loadDetails = () => import('./details.js');`,
    'product.css': `@import './theme.css'; .product { color: rgb(0, 0, 255); }`,
    'theme.css': '.product { padding-top: 2px; }',
    'product.module.css': '.card { margin-top: 3px; }',
    'details.js': `import './details.css';`,
    'details.css': '.product { border-top: 4px solid; }',
  },
  federation: { name: 'catalog', exposes: { './Product': './Product.js' } },
} satisfies AppOptions;

const shop = {
  files: {
    'index.html': `<link rel="stylesheet" href="/page.css"><p>Lamp</p>
      <script type="module" src="/main.js"></script>`,
    'page.css': 'p { letter-spacing: 5px; }',
    'main.css': 'p { text-indent: 6px; }',
    'main.js': `
      import './main.css';
      import { className, loadDetails } from 'catalog/Product';
      document.querySelector('p').className = className;
      loadDetails();`,
  },
  federation: { name: 'shop' },
} satisfies AppOptions;

const getStyles = (page: Page) =>
  page.locator('p').evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      remote: style.color,
      remoteImport: style.paddingTop,
      remoteModule: style.marginTop,
      remoteLazy: style.borderTopWidth,
      hostPage: style.letterSpacing,
      host: style.textIndent,
    };
  });

const styles = {
  remote: 'rgb(0, 0, 255)',
  remoteImport: '2px',
  remoteModule: '3px',
  remoteLazy: '4px',
  hostPage: '5px',
  host: '6px',
};

it.each([
  ['default options', {}],
  [
    'a single CSS file',
    {
      federation: { ...catalog.federation, bundleAllCSS: true },
      viteConfig: { build: { cssCodeSplit: false } },
    },
  ],
] satisfies [string, Partial<AppOptions>][])(
  'a page has the styles of its host and a remote with %s',
  async (_setup, options) => {
    const { app, open } = await createFederationTest();
    const remote = await app({ ...catalog, ...options });
    const { page } = await open(await app({ ...shop, remotes: { catalog: remote } }));

    await expect.poll(() => getStyles(page)).toEqual(styles);
  }
);

it('a page shows an edited stylesheet of a remote without a reload', async () => {
  const { devApp, open } = await createFederationTest();
  const remote = await devApp(catalog);
  const host = await devApp({ ...shop, remotes: { catalog: remote } });
  const { page, waitFor } = await open(host);
  await expect.poll(() => getStyles(page)).toEqual(styles);
  await waitFor('document.body.dataset.visited = true');

  await remote.writeFiles({ 'product.css': '.product { color: rgb(255, 0, 0); }' });

  await expect.poll(async () => (await getStyles(page)).remote).toBe('rgb(255, 0, 0)');
  expect(await page.evaluate(() => document.body.dataset.visited)).toBe('true');
});
