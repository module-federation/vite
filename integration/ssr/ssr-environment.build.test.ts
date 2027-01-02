import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { version, type Plugin } from 'vite';
import { describe, expect } from 'vitest';
import { federation } from '../../src';
import { test, type SsrAppOptions } from '../helpers/ssr';

/**
 * Like the compiler of TanStack Start: only the server of the app gets the body of a server
 * function. The browser, and a remote entry for other servers, get a request to that server.
 */
const serverFunctions: Plugin = {
  name: 'server-functions',
  transform(_code, id) {
    if (id.endsWith('server-function.js') && this.environment.name !== 'ssr')
      return `export const getPrice = () => 'request';`;
  },
};

const catalog = (ssrEnvironment?: string): SsrAppOptions => ({
  mode: 'app-build',
  files: {
    'server-function.js': `export const getPrice = () => 'secret';`,
    'price.js': `export { getPrice } from './server-function.js';`,
    'main.js': `import './price.js';`,
    'entry-server.js': `export { getPrice as render } from './server-function.js';`,
  },
  federation: {
    name: 'catalog',
    manifest: true,
    exposes: { './price': './price.js' },
    // Internal: integrations of frameworks set it, users don't.
    ...{ ssrEnvironment },
  },
  viteConfig: { plugins: [serverFunctions] },
});

const shop: SsrAppOptions = {
  files: {
    'entry-server.js': `
      export const render = async () => (await import('catalog/price')).getPrice();`,
  },
  federation: { name: 'shop' },
};

async function readOutput(directory: string) {
  const files = (await readdir(directory, { recursive: true })).filter((file) =>
    /\.js(?:on)?$/.test(file)
  );

  const code = await Promise.all(files.map((file) => readFile(path.join(directory, file), 'utf8')));
  return { files, code: code.join('\n') };
}

describe.runIf(Number.parseInt(version) >= 7)('the environment of the SSR remote entry', () => {
  test('is the one of the server by default', async ({ ssrApp }) => {
    const remote = await ssrApp(catalog());
    const host = await ssrApp({ ...shop, remotes: { catalog: remote } });

    expect(await host.render()).toBe('secret');
  });

  test.for([
    ['mf_ssr', 'dist/mf_ssr', false],
    ['mf_ssr', 'dist/mf_ssr', true],
    // The output directory of the server has this name.
    ['server', 'dist/mf-server', false],
  ] as const)(
    'can be another one, without code of the server (%s in %s, framework build: %s)',
    async ([name, directory, isFramework], { ssrApp }) => {
      const options = catalog(name);

      if (isFramework)
        options.viteConfig!.builder = {
          async buildApp(builder) {
            await builder.build(builder.environments.client);
            await builder.build(builder.environments.ssr);
          },
        };

      const remote = await ssrApp(options);
      const host = await ssrApp({ ...shop, remotes: { catalog: remote } });

      expect(await host.render()).toBe('request');
      expect(await remote.render()).toBe('secret');

      const root = path.join(remote.outDir, '../..');
      const client = await readOutput(remote.outDir);
      const server = await readOutput(path.join(root, 'dist/server'));
      const dedicated = await readOutput(path.join(root, directory));
      expect(client.code).not.toContain('secret');
      expect(server.files).not.toContain('remoteEntry.ssr.js');
      expect(dedicated.files).toContain('remoteEntry.ssr.js');
      expect(dedicated.files).not.toContain('remoteEntry.js');
      expect(client.files).toEqual(expect.arrayContaining(dedicated.files));
    }
  );

  test('keeps the input and output of an app without a server', async ({ ssrApp }) => {
    const options = { ...catalog('mf_ssr'), outDir: 'dist' };

    options.viteConfig = {
      ...options.viteConfig,
      build: { rollupOptions: { input: { main: '/index.html' } } },
      builder: {
        buildApp: async (builder) => void (await builder.build(builder.environments.client)),
      },
    };

    const remote = await ssrApp(options);
    const host = await ssrApp({ ...shop, remotes: { catalog: remote } });

    expect(await host.render()).toBe('request');
    expect(existsSync(path.join(remote.outDir, 'index.html'))).toBe(true);
    expect(existsSync(path.join(remote.outDir, 'mf_ssr/index.html'))).toBe(false);
  });

  test('cannot be the client', () => {
    expect(() => federation({ name: 'catalog', ...{ ssrEnvironment: 'client' } })).toThrow(
      /Invalid ssrEnvironment/
    );
  });
});
