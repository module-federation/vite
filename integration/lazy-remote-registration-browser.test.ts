import { describe, expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';

const product = (name: string, options: object = {}) => ({
  files: { 'main.js': '', 'product.js': `export const product = '${name}';` },
  federation: { name: 'catalog', exposes: { './product': './product.js' }, ...options },
});

describe.each(bundledDev ? (['app'] as const) : (['app', 'devApp'] as const))('%s', (kind) => {
  it.each(['html', 'entry'] as const)(
    'a loaded-first host requests a remote only when it uses it (%s)',
    async (hostInitInjectLocation) => {
      const { [kind]: app, open } = await createFederationTest();
      const catalog = await app(product('Lamp', { manifest: true }));
      const replacement = await app(product('Chair', { name: 'replacement' }));
      const other = await app(product('Table', { name: 'other' }));

      const shop = await app({
        files: {
          'main.js': `
          import { loadRemote, preloadRemote, registerRemotes } from '@module-federation/runtime';
          const replacement = {
            name: 'replacement',
            entry: '${replacement.origin}/remoteEntry.js',
            type: 'module',
          };
          window.shop = {
            load: async () => (await loadRemote('catalog/product')).product,
            preload: () => preloadRemote([{ nameOrAlias: 'catalog', exposes: ['product'] }]),
            register: (alias) => registerRemotes([{ ...replacement, alias }]),
          };`,
        },
        federation: { name: 'shop', shareStrategy: 'loaded-first', hostInitInjectLocation },
        remotes: { catalog: { ...catalog, entry: 'mf-manifest.json' }, other },
      });

      const requests: string[] = [];

      const { page, waitFor } = await open(shop, (page) =>
        page.on('request', (request) => requests.push(request.url()))
      );

      const requested = ({ origin }: { origin: string }) =>
        requests.filter((url) => url.startsWith(`${origin}/`));

      const reload = async () => {
        await page.reload();
        requests.length = 0;
        await waitFor('window.shop');
      };

      await waitFor('window.shop');
      expect([...requested(catalog), ...requested(other)]).toEqual([]);
      expect(await page.evaluate('shop.load()')).toBe('Lamp');
      // It is too late to replace a remote that is loaded.
      await page.evaluate(`shop.register('unused'); shop.register('catalog')`);
      expect(await page.evaluate('shop.load()')).toBe('Lamp');

      await reload();
      await page.evaluate('shop.preload()');
      expect(requested(catalog)).toContain(`${catalog.origin}/mf-manifest.json`);
      expect(await page.evaluate('shop.load()')).toBe('Lamp');

      await reload();
      await page.evaluate(`shop.register('catalog')`);
      expect(await page.evaluate('shop.load()')).toBe('Chair');
      expect(requested(other)).toEqual([]);
    }
  );
});
