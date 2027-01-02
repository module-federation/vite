import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version, type RunnableDevEnvironment } from 'vite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { getOrigin } from './helpers/browser';
import { bundledDev, createFederationTest } from './helpers/federation';

const files = {
  'main.js': '',
  'reexports.js': `
    export { product as reexported, default as reexportedDefault } from 'catalog/product';
    export * as reexportedNamespace from 'catalog/product';`,
  'entry-server.js': `
    import 'catalog/product';
    import onlyDefault from 'catalog/product';
    import withNamed, { product as named, default as defaultAsNamed } from 'catalog/product';
    import * as namespace from 'catalog/product';
    import { reexported, reexportedDefault, reexportedNamespace } from './reexports.js';
    export const render = () => [
      onlyDefault, withNamed, named, defaultAsNamed, namespace?.product,
      reexported, reexportedDefault, reexportedNamespace?.product,
    ];`,
};

async function buildCatalog({ app }: Awaited<ReturnType<typeof createFederationTest>>) {
  return app({
    files: { 'main.js': '', 'product.js': `export const product = 'Lamp'; export default 'Lamp';` },
    federation: { name: 'catalog', exposes: { './product': './product.js' } },
    ssr: 'product.js',
  });
}

// Rendering remotes on a dev server needs Vite 8.
const rendersInDev = Number(version.split('.')[0]) >= 8;
const modes = [...(bundledDev ? [] : ['production']), ...(rendersInDev ? ['dev'] : [])];
// Vite does not watch the files of a host in bundled dev.
const seesHostEdits = rendersInDev && !bundledDev;

describe.each(modes)('a %s server that statically imports a remote', (mode) => {
  async function startShop(
    { app, devApp }: Awaited<ReturnType<typeof createFederationTest>>,
    catalog: { origin: string }
  ): Promise<() => unknown[]> {
    const name = `shop-${mode}-${new URL(catalog.origin).port}`;
    const shop = { files, federation: { name }, remotes: { catalog } };
    if (mode === 'dev') {
      const { server } = await devApp(shop);
      return (await server.ssrLoadModule('/entry-server.js')).render;
    }
    const { outDir } = await app({ ...shop, ssr: 'entry-server.js' });
    return (await import(pathToFileURL(path.join(outDir, 'entry-server.js')).href)).render;
  }

  it('reads the values of every kind of import', async () => {
    const test = await createFederationTest();
    const render = await startShop(test, await buildCatalog(test));

    if (mode === 'dev') await expect.poll(render).toEqual(Array(8).fill('Lamp'));
    else expect(render()).toEqual(Array(8).fill('Lamp'));
  }, 30_000);

  it('keeps running while the remote is offline', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const render = await startShop(await createFederationTest(), { origin: 'http://127.0.0.1:9' });

    await vi.waitFor(() => expect(logError).toHaveBeenCalled());
    expect(render()).toEqual(Array(8).fill(undefined));
    logError.mockRestore();
  }, 30_000);

  it.runIf(mode === 'production')(
    'starts without a remote that never answers',
    async () => {
      const catalog = createServer(() => {}).listen(0, '127.0.0.1');
      await once(catalog, 'listening');
      onTestFinished(() => catalog.closeAllConnections());

      const render = await startShop(await createFederationTest(), { origin: getOrigin(catalog) });

      expect(render()).toEqual(Array(8).fill(undefined));
    },
    30_000
  );
});

it.runIf(seesHostEdits)('a dev server renders a remote after an edit in the host', async () => {
  const test = await createFederationTest();
  const { server, writeFiles } = await test.devApp({
    files: {
      'title.js': `export const title = 'Sale';`,
      'entry-server.js': `
        import { product } from 'catalog/product';
        import { title } from './title.js';
        export const render = () => title + ': ' + product;`,
    },
    federation: { name: 'edited-shop' },
    remotes: { catalog: await buildCatalog(test) },
  });
  const { runner } = server.environments.ssr as RunnableDevEnvironment;
  const render = async () => (await runner.import('/entry-server.js')).render();

  expect(await render()).toBe('Sale: Lamp');
  await writeFiles({ 'title.js': `export const title = 'New';` });

  await expect.poll(render).toBe('New: Lamp');
});
