import { expect, it, onTestFinished } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { createFederationTest } from './helpers/federation';

const SOURCES = {
  'a static import': `
    import { className } from 'cssRemote/Widget';
    document.querySelector('#target').className = className;
  `,
  'a dynamic import': `
    import('cssRemote/Widget').then(({ className }) => {
      document.querySelector('#target').className = className;
    });
  `,
  preloadRemote: `
    import { loadRemote, preloadRemote } from '@module-federation/runtime';
    await preloadRemote([{ nameOrAlias: 'cssRemote', exposes: ['Widget'] }]);
    const { className } = await loadRemote('cssRemote/Widget');
    document.querySelector('#target').className = className;
  `,
};

interface Case {
  css: 'default' | 'cssCodeSplit: false' | 'bundleAllCSS';
  source: keyof typeof SOURCES;
  corsCss: boolean;
  shareStrategy?: 'version-first' | 'loaded-first';
}

it.each<Case>([
  { css: 'default', source: 'a static import', corsCss: true },
  { css: 'default', source: 'a static import', corsCss: false },
  { css: 'default', source: 'a static import', corsCss: false, shareStrategy: 'loaded-first' },
  { css: 'default', source: 'a dynamic import', corsCss: false },
  // Only the manifest lists this CSS. No module of the remote loads it.
  { css: 'cssCodeSplit: false', source: 'a static import', corsCss: true },
  {
    css: 'cssCodeSplit: false',
    source: 'a static import',
    corsCss: true,
    shareStrategy: 'loaded-first',
  },
  { css: 'cssCodeSplit: false', source: 'a dynamic import', corsCss: true },
  { css: 'bundleAllCSS', source: 'a static import', corsCss: true },
  { css: 'bundleAllCSS', source: 'a static import', corsCss: false },
  { css: 'bundleAllCSS', source: 'preloadRemote', corsCss: true },
  { css: 'bundleAllCSS', source: 'preloadRemote', corsCss: false },
])(
  'loads the CSS of a remote once ($css, $source, corsCss: $corsCss, shareStrategy: $shareStrategy)',
  async ({ css, source, corsCss, shareStrategy }) => {
    const { app, builtApp, open } = await createFederationTest();
    const { outDir } = await builtApp({
      files: {
        'index.html': '<!doctype html>',
        'widget.css': '.widget { color: rgb(255, 0, 0); }',
        'widget.js': 'import "./widget.css"; export const className = "widget";',
      },
      viteConfig: { build: { cssCodeSplit: css !== 'cssCodeSplit: false' } },
      federation: {
        name: 'cssRemote',
        manifest: true,
        bundleAllCSS: css === 'bundleAllCSS',
        exposes: { './Widget': './widget.js' },
      },
    });
    const remote = await serveDirectory(outDir, { corsCss });
    onTestFinished(() => remote.close());
    const host = await app({
      files: {
        'index.html': '<p id="target"></p><script type="module" src="/app.js"></script>',
        'app.js': SOURCES[source],
      },
      federation: {
        name: 'cssHost',
        shareStrategy,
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
    const { consoleErrors, pageErrors, waitFor } = await open(host, (page) => {
      page.on('request', (request) => {
        if (request.url().endsWith('.css')) cssRequests.push(request.url());
      });
    });
    await waitFor(
      () => getComputedStyle(document.querySelector('#target')!).color === 'rgb(255, 0, 0)'
    );

    expect(cssRequests).toHaveLength(1);
    expect([...consoleErrors, ...pageErrors]).toEqual([]);
  },
  45_000
);
