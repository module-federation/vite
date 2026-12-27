import { expect, it, onTestFinished } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { createFederationTest } from './helpers/federation';

const STATIC_IMPORT = `
  import { className } from 'cssRemote/Widget';
  document.querySelector('#target').className = className;
`;
const PRELOAD_REMOTE = `
  import { loadRemote, preloadRemote } from '@module-federation/runtime';
  await preloadRemote([{ nameOrAlias: 'cssRemote', exposes: ['Widget'] }]);
  const { className } = await loadRemote('cssRemote/Widget');
  document.querySelector('#target').className = className;
`;

it.each([
  { name: 'a static import', source: STATIC_IMPORT, corsCss: true, requests: 1 },
  { name: 'preloadRemote', source: PRELOAD_REMOTE, corsCss: true, requests: 1 },
  { name: 'preloadRemote without CORS', source: PRELOAD_REMOTE, corsCss: false, requests: 1 },
  // The failed hint and the retry add requests, so only the applied style matters.
  { name: 'a static import without CORS', source: STATIC_IMPORT, corsCss: false },
])(
  'loads the CSS of a bundleAllCSS remote with $name',
  async ({ source, corsCss, requests }) => {
    const { app, open } = await createFederationTest();
    const { outDir } = await app({
      files: {
        'index.html': '<!doctype html>',
        'widget.css': '.widget { color: rgb(255, 0, 0); }',
        'widget.js': 'import "./widget.css"; export const className = "widget";',
      },
      federation: {
        name: 'cssRemote',
        manifest: true,
        bundleAllCSS: true,
        exposes: { './Widget': './widget.js' },
      },
    });
    const remote = await serveDirectory(outDir, { corsCss });
    onTestFinished(() => remote.close());
    const host = await app({
      files: {
        'index.html': '<p id="target"></p><script type="module" src="/app.js"></script>',
        'app.js': source,
      },
      federation: {
        name: 'cssHost',
        remotes: {
          cssRemote: {
            name: 'cssRemote',
            type: 'module',
            entry: `${remote.origin}/mf-manifest.json`,
          },
        },
      },
    });

    const cssRequests: string[] = [];
    const { waitFor } = await open(host, (page) => {
      page.on('request', (request) => {
        if (request.url().endsWith('.css')) cssRequests.push(request.url());
      });
    });
    await waitFor(
      () => getComputedStyle(document.querySelector('#target')!).color === 'rgb(255, 0, 0)'
    );

    if (requests) expect(cssRequests).toHaveLength(requests);
  },
  45_000
);
