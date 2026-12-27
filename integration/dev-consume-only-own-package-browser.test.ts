import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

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

describe(`import: false share required by its own unshared subpath in dev (Vite ${viteVersion})`, () => {
  it('reads the host copy on a cold and a warm optimizer cache', async () => {
    const { devApp, open, serveFiles } = await createFederationTest();

    async function readFromHost({ origin }: { origin: string }): Promise<unknown> {
      const host = await serveFiles({ 'index.html': hostPage(`${origin}/remoteEntry.js`) });
      const { page, waitFor } = await open(host);
      await waitFor(() => '__result' in window);
      const result = await page.evaluate(() => (window as any).__result);
      await page.close();
      return result;
    }

    const cold = await devApp({
      files: {
        'index.html': '<script type="module" src="/expose.js"></script>\n',
        'expose.js': "import { read } from 'host-lib/sub';\nexport const value = () => read();\n",
        // Same shape as `react/compiler-runtime`: an unshared subpath whose internal file requires the
        // package root, which is an `import: false` share the host provides.
        ...pkg(
          'host-lib',
          { version: '1.0.0', exports: { '.': './index.js', './sub': './sub.js' } },
          {
            'index.js': "exports.state = 'local';\n",
            'sub.js': "module.exports = require('./cjs/sub.js');\n",
            'cjs/sub.js': "const lib = require('host-lib');\nexports.read = () => lib.state;\n",
          }
        ),
      },
      federation: {
        name: 'consumeOnlyRemote',
        exposes: { './exposed': './expose.js' },
        shared: { 'host-lib': { singleton: true, import: false } },
      },
    });
    expect(await readFromHost(cold)).toBe('from-host');

    const warm = await cold.restart();
    expect(await readFromHost(warm)).toBe('from-host');
  }, 60_000);
});
