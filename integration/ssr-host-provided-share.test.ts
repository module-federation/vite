import { createRequire } from 'node:module';
import path from 'node:path';
import { createInstance } from '@module-federation/runtime';
import { build } from 'vite';
import { expect, it, onTestFinished, vi } from 'vitest';
import ssrEntryLoader from '../src/utils/ssrEntryLoader';
import { serveDirectory } from './helpers/browser';
import { createViteConfig } from './helpers/federation';
import { createWorkspace, pkg } from './helpers/workspace';

const require = createRequire(import.meta.url);

// The hosts of all tests share one process and its module cache, so each test needs its own package.
async function loadInNode(hostVersion: string, name: string) {
  const kit = `${name}-kit`;
  const { createProject } = await createWorkspace();
  const root = await createProject(name, {
    files: {
      ...pkg(
        kit,
        { version: '1.0.5', type: 'module', exports: './index.js' },
        { 'index.js': `export const copy = 'remote';` }
      ),
      'package.json': '{ "type": "module" }',
      'index.html': '<!doctype html>',
      'app.js': `import { copy } from '${kit}'; export const used = copy;`,
    },
  });
  const config = createViteConfig({
    root,
    federation: {
      name,
      exposes: { './App': path.join(root, 'app.js') },
      shared: { [kit]: { import: false, requiredVersion: '^1.0.0' } },
    },
    viteConfig: { build: { emptyOutDir: false, target: 'esnext' } },
  });
  await build(config);
  await build({ ...config, build: { ...config.build, ssr: 'app.js' } });

  const server = await serveDirectory(path.join(root, 'dist'));
  onTestFinished(() => server.close());

  const host = createInstance({
    name: `${name}-host`,
    remotes: [{ name, type: 'module', entry: `${server.origin}/remoteEntry.js` }],
    shared: {
      [kit]: {
        version: hostVersion,
        lib: () => ({ copy: 'host' }),
        shareConfig: { singleton: false, requiredVersion: `^${hostVersion}` },
      },
    },
    plugins: [
      ssrEntryLoader({
        resolvedShared: {
          '@module-federation/runtime': require.resolve('@module-federation/runtime'),
        },
      }),
    ],
  });
  return host.loadRemote<{ used?: string }>(`${name}/App`);
}

it('gives a remote the non-singleton import: false share of its host in SSR', async () => {
  expect((await loadInNode('1.0.0', 'matching'))?.used).toBe('host');
}, 45_000);

it('still loads the remote in SSR, with a warning, if no version of the host matches', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());

  expect(await loadInNode('2.0.0', 'mismatching')).toMatchObject({ used: undefined });
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining(
      'Shared module "mismatching-kit" has "import: false", but no provider was available'
    ),
    expect.any(Error)
  );
}, 45_000);
