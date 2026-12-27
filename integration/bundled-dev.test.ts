import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const supportsBundledDev = Number.parseInt(viteVersion, 10) >= 8;

const viteConfig = { experimental: { bundledDev: true } };

const INDEX_HTML = '<script type="module" src="/src/main.js"></script>\n';

describe.skipIf(!supportsBundledDev)('Vite bundledDev Module Federation compatibility', () => {
  it('loads an expose from a bundledDev remote', async () => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': 'document.body.textContent = "remote-ready";\n',
        'src/App.js': `
          document.body.dataset.remoteExpose = 'remote-expose-ready';
          export default 'remote-expose-ready';
        `,
      },
      viteConfig,
      federation: { name: 'bundledDevRemote', exposes: { './App': './src/App.js' } },
    });
    const host = await devApp({
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': `
          (async () => {
            const remote = await import('bundledDevRemote/App');
            document.body.textContent = remote.default;
          })();
        `,
      },
      viteConfig,
      remotes: { bundledDevRemote: remote },
      federation: { name: 'bundledDevHost' },
    });

    expect(remote.server.config.experimental.bundledDev).toBe(true);
    expect(host.server.config.experimental.bundledDev).toBe(true);

    const remoteEntryResponse = await fetch(`${remote.origin}/remoteEntry.js`);
    expect(remoteEntryResponse.status).toBe(200);
    const remoteEntrySource = await remoteEntryResponse.text();
    expect(remoteEntrySource).toMatch(/\binit\b/);
    expect(remoteEntrySource).toMatch(/\bget\b/);

    const errorResponses: string[] = [];
    const { pageErrors, waitFor } = await open(host, (page) =>
      page.on('response', (response) => {
        if (response.status() >= 400) errorResponses.push(`${response.status()} ${response.url()}`);
      })
    );
    await waitFor(() => document.body.textContent === 'remote-expose-ready');
    expect(pageErrors).toEqual([]);
    expect(errorResponses).toEqual([]);

    await remote.writeFiles({
      'src/App.js': `
        document.body.dataset.remoteExpose = 'remote-expose-updated';
        export default 'remote-expose-updated';
      `,
    });
    await waitFor(() => document.body.dataset.remoteExpose === 'remote-expose-updated');
  }, 60_000);

  it('serves a bundledDev remote expose graph in a few requests', async () => {
    const { devApp, open } = await createFederationTest();
    const moduleCount = 50;
    const chain: Record<string, string> = {};
    for (let i = 0; i < moduleCount; i++) {
      chain[`src/chain/m${i}.js`] =
        i + 1 < moduleCount
          ? `import next from './m${i + 1}.js';\nexport default ${i} + next;\n`
          : `export default ${i};\n`;
    }
    const remote = await devApp({
      files: {
        ...chain,
        // An inline html module shared with the expose, like the React Refresh preamble.
        'index.html': `<script type="module">import "/src/preamble.js";</script>\n${INDEX_HTML}`,
        'src/preamble.js': 'export const preamble = true;\n',
        'src/main.js': 'document.body.dataset.remoteMain = "ran";\n',
        'src/App.js': `
          import './preamble.js';
          import sum from './chain/m0.js';
          export default 'chain-' + sum;
        `,
      },
      viteConfig,
      federation: { name: 'bundledDevChainRemote', exposes: { './App': './src/App.js' } },
    });
    const host = await devApp({
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': `
          (async () => {
            const remote = await import('bundledDevChainRemote/App');
            document.body.textContent = remote.default;
          })();
        `,
      },
      viteConfig,
      remotes: { bundledDevChainRemote: remote },
      federation: { name: 'bundledDevChainHost' },
    });

    const remoteRequests: string[] = [];
    const { page, pageErrors, waitFor } = await open(host, (page) =>
      page.on('request', (request) => {
        if (request.url().startsWith(remote.origin)) remoteRequests.push(request.url());
      })
    );
    await waitFor(() => document.body.textContent?.startsWith('chain-'));
    expect(await page.evaluate(() => document.body.textContent)).toBe(
      `chain-${(moduleCount * (moduleCount - 1)) / 2}`
    );
    expect(pageErrors).toEqual([]);
    expect(remoteRequests.length).toBeLessThan(15);
    // The remote's own app entry must not run inside the host page.
    expect(await page.evaluate(() => document.body.dataset.remoteMain)).toBeUndefined();
    // The remote's modules live in its own Rolldown dev runtime, not the host's.
    const hostRuntimeIds = await page.evaluate(() => [
      ...((
        globalThis as { __rolldown_runtime__?: { moduleCache?: Map<string, unknown> } }
      ).__rolldown_runtime__?.moduleCache?.keys() ?? []),
    ]);
    expect(hostRuntimeIds.length).toBeGreaterThan(0);
    expect(hostRuntimeIds.filter((id) => id.includes('bundledDevChainRemote/src/'))).toEqual([]);
  }, 60_000);

  it('keeps a remoteHmr remote on bundledDev', async () => {
    const { devApp } = await createFederationTest();
    const remote = await devApp({
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': 'document.body.textContent = "remote-ready";\n',
        'src/App.js': 'export default "remote-hmr";\n',
      },
      viteConfig,
      federation: {
        name: 'bundledDevRemoteHmr',
        exposes: { './App': './src/App.js' },
        dev: { remoteHmr: true },
      },
    });

    expect(remote.server.config.experimental.bundledDev).toBe(true);
  }, 60_000);

  it('loads a statically imported expose from a bundledDev remote', async () => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': 'document.body.textContent = "remote-ready";\n',
        'src/App.js': 'export default "static-remote-expose-ready";\n',
      },
      viteConfig,
      federation: { name: 'bundledDevStaticRemote', exposes: { './App': './src/App.js' } },
    });
    const host = await devApp({
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': `
          import remote from 'bundledDevStaticRemote/App';
          document.body.textContent = remote;
        `,
      },
      viteConfig,
      remotes: { bundledDevStaticRemote: remote },
      federation: { name: 'bundledDevStaticHost' },
    });

    expect(host.server.config.experimental.bundledDev).toBe(true);

    const { pageErrors, waitFor } = await open(host);
    await waitFor(() => document.body.textContent === 'static-remote-expose-ready');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('keeps a singleton shared dependency aligned across Host and Remote', async () => {
    const { devApp, open } = await createFederationTest();
    const sharedPackage = pkg(
      'mock-shared-dep',
      { version: '1.0.0', type: 'module', exports: './index.js' },
      { 'index.js': 'export const instance = {};\n' }
    );
    const shared = { 'mock-shared-dep': { singleton: true } };
    const remote = await devApp({
      files: {
        ...sharedPackage,
        'index.html': INDEX_HTML,
        'src/main.js': 'document.body.textContent = "remote-ready";\n',
        'src/App.js': `
          import { instance } from 'mock-shared-dep';
          export default instance;
        `,
      },
      viteConfig,
      federation: { name: 'bundledDevSharedRemote', exposes: { './App': './src/App.js' }, shared },
    });
    const host = await devApp({
      files: {
        ...sharedPackage,
        'index.html': INDEX_HTML,
        'src/main.js': `
          import { instance as hostInstance } from 'mock-shared-dep';
          (async () => {
            const remote = await import('bundledDevSharedRemote/App');
            document.body.textContent = remote.default === hostInstance
              ? 'shared-singleton-ready'
              : 'shared-singleton-mismatch';
          })();
        `,
      },
      viteConfig,
      remotes: { bundledDevSharedRemote: remote },
      federation: { name: 'bundledDevSharedHost', shared },
    });

    expect(remote.server.config.experimental.bundledDev).toBe(true);
    expect(host.server.config.experimental.bundledDev).toBe(true);

    const { pageErrors, waitFor } = await open(host);
    await waitFor(() => document.body.textContent === 'shared-singleton-ready');
    expect(pageErrors).toEqual([]);
  }, 60_000);
});
