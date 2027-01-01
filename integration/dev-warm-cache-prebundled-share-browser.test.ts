import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { bundledDev, createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

async function waitForCommittedDep(cacheDir: string, dep: string): Promise<void> {
  const metadataPath = path.join(cacheDir, 'deps/_metadata.json');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(metadataPath) && (await readFile(metadataPath, 'utf8')).includes(`"${dep}"`)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The optimizer did not commit ${dep} to ${metadataPath}`);
}

describe(`pre-bundled shared imports on a warm optimizer cache (Vite ${viteVersion})`, () => {
  for (const variant of [
    { name: 'exposes and remotes', federationName: 'warmCacheApp', hasRemotes: true },
    // Long enough that the virtual ids hash the owner key down.
    {
      name: 'exposes only, long name',
      federationName: 'warm-cache-checkout-micro-frontend',
      hasRemotes: false,
    },
  ]) {
    it(`mounts through react-dom/client after a restart (${variant.name})`, async ({ skip }) => {
      // Bundled dev has no dependency optimizer.
      skip(bundledDev);
      const { devApp, open } = await createFederationTest();

      async function loadWidget(app: { origin: string }) {
        const { page, pageErrors, waitFor } = await open(app);
        await waitFor(() => document.querySelector('#widget'));
        const text = await page.textContent('#widget');
        await page.close();
        return { text, errors: pageErrors };
      }

      // Nothing listens on the remote; having `remotes` configured is enough.
      const unusedRemote = await serveDirectory(import.meta.dirname);
      await unusedRemote.close();

      const cold = await devApp({
        // React 18 resolves from this example. Its react-dom/client reads react-dom
        // while createRoot runs, like the setup in #1384.
        nodeModules: 'examples/vite-webpack-rspack/remote/node_modules',
        files: {
          'index.html':
            '<div id="root"></div>\n<script type="module" src="/src/main.js"></script>\n',
          // react-dom/client is imported only inside the pre-bundled package, so the
          // entry crawl never sees it and only the optimizer reports the share.
          'src/main.js': `import React from 'react';
import { mount } from 'mf-warm-mount';
import { Widget } from './Widget.js';
mount(document.getElementById('root'), React.createElement(Widget));
`,
          'src/Widget.js': `import React from 'react';
export function Widget() {
  return React.createElement('span', { id: 'widget' }, 'mounted ' + React.version);
}
`,
          ...pkg(
            'mf-warm-mount',
            {
              version: '1.0.0',
              type: 'module',
              main: 'index.js',
              peerDependencies: { react: '*', 'react-dom': '*' },
            },
            {
              'index.js': `import { createRoot } from 'react-dom/client';
export function mount(element, node) {
  createRoot(element).render(node);
}
`,
            }
          ),
        },
        remotes: variant.hasRemotes ? { unusedRemote } : {},
        federation: {
          name: variant.federationName,
          exposes: { './Widget': './src/Widget.js' },
          shared: { react: { singleton: true }, 'react-dom': { singleton: true } },
        },
      });
      expect(await loadWidget(cold)).toEqual({ text: 'mounted 18.3.1', errors: [] });
      await waitForCommittedDep(cold.server.config.cacheDir, 'mf-warm-mount');

      // Same cache: Vite skips the dependency scan, so the optimizer's resolver
      // never runs and does not report react-dom/client.
      const warm = await cold.restart();
      expect(await loadWidget(warm)).toEqual({ text: 'mounted 18.3.1', errors: [] });
    }, 90_000);
  }
});
