import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTempProject, pkg, writeFiles } from './tempProject';
import ssrEntryLoaderPlugin from '../ssrEntryLoader';

const sharedPackage = (marker: string) =>
  pkg(
    'mf-ssr-rebase-shared',
    { main: 'index.cjs' },
    { 'index.cjs': `module.exports = { marker: ${JSON.stringify(marker)} };` }
  );

async function loadSharedMarker(serverEntry: string): Promise<string | undefined> {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/javascript');
    response.end('export { default as shared } from "mf-ssr-rebase-shared";');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no TCP address');

  const argv1 = process.argv[1];
  process.argv[1] = serverEntry;
  try {
    // Build-machine path that no longer exists after deployment, plus the
    // internal flag the plugin sets for `vite build` output.
    const options = {
      resolvedShared: { 'mf-ssr-rebase-shared': '/build/machine/node_modules/gone/index.js' },
      rebaseSharedAtRuntime: true,
    };
    const loaded = (await ssrEntryLoaderPlugin(options).loadEntry!({
      remoteInfo: {
        name: 'remote',
        entry: `http://127.0.0.1:${address.port}/remoteEntry.ssr.js`,
      },
    })) as { shared: { marker: string } } | undefined;
    return loaded?.shared.marker;
  } finally {
    process.argv[1] = argv1;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('ssrEntryLoaderPlugin — rebaseSharedAtRuntime', () => {
  it('pins shared imports to the copy next to the running server entry', async () => {
    // A relocated server output with its own copy of the shared package.
    const output = createTempProject({ 'index.mjs': '', ...sharedPackage('deployed') });
    const serverEntry = join(output, 'index.mjs');

    expect(await loadSharedMarker(serverEntry)).toBe('deployed');
  });

  it('resolves from the app root when the entry is a CLI inside node_modules', async () => {
    // `vite preview`: argv[1] is the CLI in the pnpm store, next to a hoisted copy.
    const cli = 'node_modules/.pnpm/cli@1.0.0/node_modules/cli/bin/cli.js';
    const root = createTempProject({ [cli]: '' });
    writeFiles(join(root, 'node_modules/.pnpm'), sharedPackage('hoisted'));
    const cliEntry = join(root, cli);
    const app = join(root, 'app');
    writeFiles(app, sharedPackage('host'));

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(app);
    try {
      expect(await loadSharedMarker(cliEntry)).toBe('host');
    } finally {
      cwd.mockRestore();
    }
  });
});
