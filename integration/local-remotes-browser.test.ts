import { once } from 'node:events';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';
import { counter, MOUNT, nodeModules, react } from './helpers/react';
import { pkg } from './helpers/workspace';

/** Renders the `value` export of each expose into an element with the id of its remote. */
const valueHost = (...exposes: string[]) => ({
  'index.html': '<script type="module" src="/src/main.js"></script>\n',
  'src/main.js': exposes
    .map(
      (expose) => `import('${expose}').then(({ value }) => {
        const element = document.createElement('p');
        element.id = '${expose.split('/')[0]}';
        element.textContent = value;
        document.body.append(element);
      });\n`
    )
    .join(''),
});
const configured = (name: string, entry = `http://127.0.0.1:9/${name}/remoteEntry.js`) => ({
  [name]: { name, type: 'module', entry },
});
async function getFreePort() {
  const server = createNetServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}
const share = (version: string) =>
  pkg(
    'share-lib',
    { version, type: 'module', main: 'index.js' },
    {
      'index.js': `export const value = 'share-lib ${version}';\n`,
    }
  );

// Vite's bundled dev does not support local remotes. The plugin warns and ignores them.
describe.skipIf(bundledDev)(`experiments.localRemotes (Vite ${viteVersion})`, () => {
  it('hot updates two local remotes next to a remote that uses its configured entry', async () => {
    const { devApp, localRemote, open } = await createFederationTest();
    const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };
    const remotes = await Promise.all(
      ['catalog', 'cart'].map(async (name) =>
        localRemote({
          nodeModules,
          files: { ...counter(name), ...MOUNT },
          viteConfig: {
            plugins: [await react()],
            // What a remote sets to run on its own.
            base: `/${name}-app/`,
            server: { origin: 'http://127.0.0.1:9', port: 9, strictPort: true, cors: false },
          },
          federation: {
            name,
            filename: `${name}-entry.js`,
            exposes: { './Counter': './src/mount.jsx' },
            shared,
          },
        })
      )
    );
    const account = await devApp({
      files: { 'value.js': 'export const value = "configured entry";\n' },
      federation: { name: 'account', exposes: { './value': './value.js' } },
    });
    const host = await devApp({
      nodeModules,
      files: {
        'index.html': '<script type="module" src="/src/main.jsx"></script>\n',
        'src/main.jsx': `
          for (const [name, load] of [
            ['catalog', () => import('catalog/Counter')],
            ['cart', () => import('cart/Counter')],
          ]) {
            const element = document.body.appendChild(document.createElement('div'));
            element.id = name;
            load().then(({ mount }) => mount(element));
          }
          import('account/value').then(({ value }) => {
            document.body.appendChild(document.createElement('p')).textContent = value;
          });
        `,
      },
      remotes: { account },
      viteConfig: { plugins: [await react()] },
      federation: {
        name: 'host',
        remotes: { ...configured('catalog'), ...configured('cart') },
        shared,
        dev: { remoteHmr: true },
        experiments: { localRemotes: { catalog: '../catalog', cart: '../cart' } },
      },
    });

    const requests: string[] = [];
    const { page, pageErrors, waitFor } = await open(host, (page) =>
      page.on('request', (request) => requests.push(request.url()))
    );
    await waitFor(
      () =>
        document.querySelector('#catalog button')?.textContent === 'catalog 0' &&
        document.querySelector('#cart button')?.textContent === 'cart 0' &&
        document.querySelector('p')?.textContent === 'configured entry'
    );
    await page.click('#catalog button');
    await page.click('#cart button');
    await waitFor(
      () =>
        document.querySelector('#catalog button')?.textContent === 'catalog 1' &&
        document.querySelector('#cart button')?.textContent === 'cart 1'
    );

    // The counts survive only if Fast Refresh applies the updates.
    await remotes[0].writeFiles(counter('new catalog'));
    await waitFor(() => document.querySelector('#catalog button')?.textContent === 'new catalog 1');
    await remotes[1].writeFiles(counter('new cart'));
    await waitFor(() => document.querySelector('#cart button')?.textContent === 'new cart 1');
    expect(await page.textContent('#catalog button')).toBe('new catalog 1');

    expect(new Set(requests.map((url) => new URL(url).origin))).toEqual(
      new Set([host.origin, account.origin])
    );
    expect(requests).toContain(`${account.origin}/remoteEntry.js`);
    expect(pageErrors).toEqual([]);
  }, 90_000);

  for (const hostHasReact of [true, false]) {
    it(`hot updates a remote that enables remoteHmr by itself with hostHasReact: ${hostHasReact}`, async () => {
      const { devApp, localRemote, open } = await createFederationTest();
      const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };
      const remote = await localRemote({
        nodeModules,
        files: { ...counter('before'), ...MOUNT },
        viteConfig: { plugins: [await react()] },
        federation: {
          name: 'catalog',
          exposes: { './Counter': './src/mount.jsx' },
          shared,
          dev: { remoteHmr: true },
        },
      });
      const host = await devApp({
        nodeModules,
        files: {
          'index.html': '<div id="root"></div><script type="module" src="/src/main.js"></script>\n',
          'src/main.js': `import('catalog/Counter').then(({ mount }) => mount(document.getElementById('root')));\n`,
        },
        viteConfig: { base: '/app/', plugins: hostHasReact ? [await react()] : [] },
        federation: {
          name: 'host',
          remotes: configured('catalog'),
          ...(hostHasReact ? { shared } : {}),
          experiments: { localRemotes: { catalog: '../catalog' } },
        },
      });

      const { page, pageErrors, waitFor } = await open({ origin: `${host.origin}/app/` });
      await waitFor(() => document.querySelector('button')?.textContent === 'before 0');
      await page.click('button');
      await remote.writeFiles(counter('after'));
      await waitFor(() => document.querySelector('button')?.textContent === 'after 1');
      expect(pageErrors).toEqual([]);
    }, 60_000);
  }

  it('keeps the packages of the host and its local remotes apart', async () => {
    const { devApp, localRemote, open } = await createFederationTest();
    const shared = { 'share-lib': {} };
    // Like projects without a package.json, which use the cache of the closest one.
    const viteConfig = { cacheDir: '../.vite' };
    for (const [name, version] of [
      ['catalog', '2.0.0'],
      ['cart', '3.0.0'],
    ]) {
      await localRemote({
        files: { ...share(version), 'value.js': `export { value } from 'share-lib';\n` },
        viteConfig,
        federation: { name, exposes: { './value': './value.js' }, shared },
      });
    }
    const files = valueHost('catalog/value', 'cart/value');
    const host = await devApp({
      files: {
        ...share('1.0.0'),
        ...files,
        'src/main.js': `import { value } from 'share-lib';\nwindow.hostValue = value;\n${files['src/main.js']}`,
      },
      viteConfig,
      federation: {
        name: 'host',
        remotes: { ...configured('catalog'), ...configured('cart') },
        shared,
        experiments: { localRemotes: { catalog: '../catalog', cart: '../cart' } },
      },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('#catalog') && document.querySelector('#cart'));
    expect(
      await page.evaluate(() => [
        Reflect.get(window, 'hostValue'),
        document.querySelector('#catalog')?.textContent,
        document.querySelector('#cart')?.textContent,
      ])
    ).toEqual(['share-lib 1.0.0', 'share-lib 2.0.0', 'share-lib 3.0.0']);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('loads a local remote from another local remote, also in a page of another host', async () => {
    const { devApp, localRemote, open } = await createFederationTest();
    await localRemote({
      files: { 'value.js': `export const value = 'local cart';\n` },
      federation: { name: 'cart', exposes: { './value': './value.js' } },
    });
    await localRemote({
      files: {
        'value.js': `import { value as cart } from 'cart/value';\nexport const value = 'catalog with ' + cart;\n`,
      },
      federation: {
        name: 'catalog',
        exposes: { './value': './value.js' },
        remotes: configured('cart'),
      },
    });
    const host = await devApp({
      files: {
        ...valueHost('catalog/value'),
        'value.js': `import { value as catalog } from 'catalog/value';\nexport const value = 'host with ' + catalog;\n`,
      },
      federation: {
        name: 'host',
        exposes: { './value': './value.js' },
        remotes: { ...configured('catalog'), ...configured('cart') },
        experiments: { localRemotes: { catalog: '../catalog', cart: '../cart' } },
      },
    });
    const shell = await devApp({
      files: valueHost('host/value'),
      remotes: { host },
      federation: { name: 'shell' },
    });

    const hostPage = await open(host);
    await hostPage.waitFor(
      () => document.querySelector('#catalog')?.textContent === 'catalog with local cart'
    );
    const shellPage = await open(shell);
    await shellPage.waitFor(
      () => document.querySelector('#host')?.textContent === 'host with catalog with local cart'
    );
    expect([...hostPage.pageErrors, ...shellPage.pageErrors]).toEqual([]);
  }, 60_000);

  it('reloads a host that has a base when a local remote without a framework changes', async () => {
    const { devApp, localRemote, open } = await createFederationTest();
    const catalog = await localRemote({
      files: { 'value.js': `export const value = 'before';\n` },
      federation: { name: 'catalog', exposes: { './value': './value.js' } },
    });
    const host = await devApp({
      files: valueHost('카탈로그/value'),
      viteConfig: { base: '/app/' },
      federation: {
        name: 'host',
        // Percent-encoded in URLs.
        remotes: { 카탈로그: configured('catalog').catalog },
        dev: { remoteHmr: true },
        experiments: { localRemotes: { 카탈로그: '../catalog' } },
      },
    });

    const { pageErrors, waitFor } = await open({ origin: `${host.origin}/app/` });
    await waitFor(() => document.querySelector('#카탈로그')?.textContent === 'before');
    await catalog.writeFiles({ 'value.js': `export const value = 'after';\n` });
    await waitFor(() => document.querySelector('#카탈로그')?.textContent === 'after');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('loads local remotes into a page of another server through server.origin', async () => {
    const { devApp, localRemote, open, serveFiles } = await createFederationTest();
    await localRemote({
      files: {
        'value.js': `import logo from './logo.png';\nexport const value = logo;\n`,
        'logo.png': 'x'.repeat(5000),
      },
      viteConfig: {
        plugins: [
          {
            name: 'own-server',
            config: () => ({ base: '/own/', server: { origin: 'http://127.0.0.1:9' } }),
          },
        ],
      },
      federation: { name: 'catalog', exposes: { './value': './value.js' } },
    });
    const port = await getFreePort();
    const origin = `http://127.0.0.1:${port}`;
    await devApp({
      files: valueHost('catalog/value'),
      viteConfig: { server: { port, strictPort: true, origin } },
      federation: {
        name: 'host',
        remotes: configured('catalog'),
        experiments: { localRemotes: { catalog: '../catalog' } },
      },
    });
    const backend = await serveFiles({
      'index.html': `<script type="module" src="${origin}/src/main.js"></script>\n`,
    });

    const { page, pageErrors, waitFor } = await open(backend);
    await waitFor(() => document.querySelector('#catalog'));
    expect(await page.textContent('#catalog')).toBe(`${origin}/__mf_remote__/catalog/logo.png`);
    expect(pageErrors).toEqual([]);
  }, 60_000);
});
