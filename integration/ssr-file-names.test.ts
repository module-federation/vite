import { createRequire } from 'node:module';
import path from 'node:path';
import { createInstance } from '@module-federation/runtime';
import { build, createServer, version as viteVersion } from 'vite';
import { describe, expect, it, onTestFinished } from 'vitest';
import ssrEntryLoader from '../src/utils/ssrEntryLoader';
import { serveDirectory } from './helpers/browser';
import { createViteConfig } from './helpers/federation';
import { createWorkspace } from './helpers/workspace';

const require = createRequire(import.meta.url);

async function createRemote(name: string) {
  const { createProject } = await createWorkspace();
  const root = await createProject(name, {
    files: {
      'package.json': '{ "type": "module" }',
      'index.html': '<!doctype html>',
      'app.js': `export { value } from './100%.js'; export { other } from './a%20b.js'; export { space } from './my file.js';`,
      '100%.js': `export const value = 'percent';`,
      'a%20b.js': `export const other = 'encoded';`,
      'my file.js': `export const space = 'space';`,
    },
  });
  return createViteConfig({
    root,
    federation: { name, exposes: { './App': path.join(root, 'app.js') } },
    viteConfig: { build: { emptyOutDir: false, target: 'esnext' } },
  });
}

function loadInNode(name: string, origin: string) {
  const host = createInstance({
    name: `${name}-host`,
    remotes: [{ name, type: 'module', entry: `${origin}/remoteEntry.js` }],
    plugins: [
      ssrEntryLoader({
        resolvedShared: {
          '@module-federation/runtime': require.resolve('@module-federation/runtime'),
        },
      }),
    ],
  });
  return host.loadRemote(`${name}/App`);
}

describe('SSR of a remote with spaces and percent signs in its file names', () => {
  it('loads from a build', async () => {
    const config = await createRemote('percent-build');
    await build(config);
    await build({ ...config, build: { ...config.build, ssr: 'app.js' } });
    const server = await serveDirectory(path.join(config.root!, 'dist'));
    onTestFinished(() => server.close());

    expect(await loadInNode('percent-build', server.origin)).toMatchObject({
      value: 'percent',
      other: 'encoded',
      space: 'space',
    });
  }, 45_000);

  // Older versions have no `/__mf_runner__` endpoint.
  it.runIf(Number(viteVersion.split('.')[0]) >= 8)(
    'loads from a dev server',
    async () => {
      const server = await createServer({
        ...(await createRemote('percent-dev')),
        server: { host: '127.0.0.1', port: 0 },
      });
      onTestFinished(() => server.close());
      await server.listen();
      const address = server.httpServer!.address();
      if (!address || typeof address === 'string') throw new Error('The server has no port');

      expect(await loadInNode('percent-dev', `http://127.0.0.1:${address.port}`)).toMatchObject({
        value: 'percent',
        other: 'encoded',
        space: 'space',
      });
    },
    45_000
  );
});
