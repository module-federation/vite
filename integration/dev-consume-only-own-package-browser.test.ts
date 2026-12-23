import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer as createViteServer, version as viteVersion } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { federation } from '../src';
import { createBrowser, serveDirectory } from './helpers/browser';

// Same shape as `react/compiler-runtime`: an unshared subpath whose internal file requires the
// package root, which is an `import: false` share the host provides.
const FIXTURE = {
  'remote/index.html': '<script type="module" src="/expose.js"></script>\n',
  'remote/expose.js': "import { read } from 'host-lib/sub';\nexport const value = () => read();\n",
  'remote/node_modules/host-lib/package.json': JSON.stringify({
    name: 'host-lib',
    version: '1.0.0',
    exports: { '.': './index.js', './sub': './sub.js' },
  }),
  'remote/node_modules/host-lib/index.js': "exports.state = 'local';\n",
  'remote/node_modules/host-lib/sub.js': "module.exports = require('./cjs/sub.js');\n",
  'remote/node_modules/host-lib/cjs/sub.js':
    "const lib = require('host-lib');\nexports.read = () => lib.state;\n",
};

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanupTasks.splice(0).reverse()) await cleanup();
});

const hostPage = (remoteEntry: string) => `<!doctype html>
<script type="module">
  try {
    const container = await import(${JSON.stringify(remoteEntry)});
    await container.init({
      'host-lib': { '1.0.0': { from: 'host', get: async () => () => ({ state: 'from-host' }) } },
    });
    const factory = await container.get('./exposed');
    window.__result = factory().value();
  } catch (error) {
    window.__result = String(error);
  }
</script>`;

async function readFromHost(root: string): Promise<unknown> {
  const server = await createViteServer({
    root: path.join(root, 'remote'),
    cacheDir: path.join(root, 'cache'),
    configFile: false,
    logLevel: 'silent',
    plugins: [
      federation({
        name: 'consumeOnlyRemote',
        filename: 'remoteEntry.js',
        exposes: { './exposed': './expose.js' },
        shared: { 'host-lib': { singleton: true, import: false } },
        dts: false,
      }),
    ],
    server: { host: '127.0.0.1', port: 0, cors: true },
  });
  const browser = await createBrowser();
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Vite server did not bind');
    await writeFile(
      path.join(root, 'host/index.html'),
      hostPage(`http://127.0.0.1:${address.port}/remoteEntry.js`)
    );
    const host = await serveDirectory(path.join(root, 'host'));
    try {
      const page = await browser.newPage();
      await page.goto(host.origin);
      await page.waitForFunction(() => '__result' in window, null, { timeout: 15_000 });
      return await page.evaluate(() => (window as any).__result);
    } finally {
      await host.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
}

describe(`import: false share required by its own unshared subpath in dev (Vite ${viteVersion})`, () => {
  it('reads the host copy on a cold and a warm optimizer cache', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'mf-dev-consume-only-')));
    cleanupTasks.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'host'), { recursive: true });
    for (const [file, code] of Object.entries(FIXTURE)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), code);
    }

    expect(await readFromHost(root)).toBe('from-host');
    expect(await readFromHost(root)).toBe('from-host');
  }, 60_000);
});
