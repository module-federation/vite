import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

interface PreloadResult {
  url: string;
  resourceType: string;
  status: string;
}

interface TestWindow extends Window {
  preloadNested(): Promise<{ matchedVersion: string; results: PreloadResult[] }>;
  loadWidget(): Promise<void>;
}

it.each([
  ['build', 'app'],
  ['serve', 'devApp'],
] as const)(
  'loads and preloads nested manifest remotes in the browser (%s)',
  async (_command, start) => {
    const { open, [start]: startApp } = await createFederationTest();
    const nested = await startApp({
      files: {
        'index.html': '<!doctype html>',
        'value.js': 'export const value = "nested value";',
      },
      federation: { name: 'nested', manifest: true, exposes: { './Value': './value.js' } },
    });
    const nestedEntry = `${nested.origin}/mf-manifest.json`;
    const nestedRemote = { name: 'nested', type: 'module', entry: nestedEntry };
    const middle = await startApp({
      files: {
        'index.html': '<script type="module" src="/widget.js"></script>',
        'widget.js': 'export { value } from "nested/Value";',
      },
      federation: {
        name: 'middle',
        manifest: true,
        exposes: { './Widget': './widget.js' },
        remotes: { nested: nestedRemote },
      },
    });
    const middleRemote = {
      name: 'middle',
      type: 'module',
      entry: `${middle.origin}/mf-manifest.json`,
    };
    const host = await startApp({
      files: {
        'index.html': '<div id="result"></div><script type="module" src="/app.js"></script>',
        'app.js': `
            import { createInstance } from '@module-federation/runtime';

            let matchedVersion;
            let preloadResults;
            const runtime = createInstance({
              name: 'manifestPreloadHost',
              remotes: ${JSON.stringify([middleRemote, nestedRemote])},
              plugins: [{
                name: 'record-preload',
                afterLoadSnapshot({ moduleInfo, remoteSnapshot }) {
                  if (moduleInfo.name === 'middle') {
                    matchedVersion = remoteSnapshot.remotesInfo?.nested?.matchedVersion;
                  }
                },
                afterPreloadRemote({ results }) { preloadResults = results; },
              }],
            });

            window.preloadNested = async () => {
              // Traversal uses cached snapshots. Prime the nested snapshot without
              // preloading the exposed module's assets.
              await runtime.preloadRemote([{ nameOrAlias: 'nested', exposes: ['unused'] }]);
              await runtime.preloadRemote([{ nameOrAlias: 'middle', depsRemote: true }]);
              return { matchedVersion, results: preloadResults.flatMap(({ results }) => results) };
            };

            window.loadWidget = async () => {
              // Keep the namespace so Vite 5/6 don't destructure before federation resolves the remote.
              const widget = await import('middle/Widget');
              document.querySelector('#result').textContent = widget.value;
            };
          `,
      },
      federation: {
        name: 'manifestHost',
        manifest: true,
        remotes: { middle: middleRemote },
        shareStrategy: 'loaded-first',
      },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => 'preloadNested' in window);
    const { matchedVersion, results } = await page.evaluate(() =>
      (window as TestWindow).preloadNested()
    );
    await page.evaluate(() => (window as TestWindow).loadWidget());
    expect(await page.locator('#result').textContent()).toBe('nested value');
    expect(matchedVersion).toBe(nestedEntry);
    expect(results.filter(({ url }) => new URL(url).origin === nested.origin)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceType: 'js',
          status: 'success',
        }),
      ])
    );
  },
  45_000
);
