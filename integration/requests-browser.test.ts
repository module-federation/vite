/**
 * Shows the waterfall of requests that a page needs to load its remotes.
 *
 * A request is indented below the one whose response made the page send it. Every level is a round
 * trip, and requests on the same level are sent at the same time. A failing snapshot means that
 * loading changed. Fewer requests or levels are an improvement, more make the page slower. If the
 * change is intended, update the snapshots with
 * `pnpm vitest run integration/requests-browser.test.ts -u`.
 *
 * Do not add a test here by default. To cover an option or a combination of options, extend the
 * matrix in helpers/requestCombinations.ts. One matrix row covers many combinations, and a test
 * here covers only one. Add a test here only for one of these reasons, and write the reason above
 * the test:
 * - Setup: the page needs code or packages that a matrix row cannot have.
 * - Reference: the matrix has these options, but each row changes many options. This page changes
 *   only a few, so it shows their effect without the effect of other options.
 *
 * These tests use inline snapshots because each page has its own code. The snapshot is then next to
 * the code that causes the requests. The matrix rows share their code, so their snapshots are in
 * __snapshots__.
 *
 * To add a test, copy one, describe its apps and leave `toMatchInlineSnapshot()` empty. Vitest
 * fills it in. The pull requests in a title are changes that the test keeps from regressing.
 *
 * Bundlers split chunks differently, so this only runs with Vite 8. Bundled dev splits them
 * differently too, and is not what users download.
 */
import { version } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  chainedShares,
  formatRequests,
  recordPageLoad,
  sharingHost,
  sharingRemote,
  showStaticWidget,
  showWidget,
  widget,
  type PageApp,
} from './helpers/recordPageLoad';
import { bundledDev } from './helpers/federation';
import { pkg } from './helpers/workspace';

const REACT = 'examples/vite-webpack-rspack/remote/node_modules';
const VUE = 'examples/vite-vite/vite-remote/node_modules';
const singleton = { singleton: true };
const reactShares = { react: singleton, 'react-dom': singleton };

const importingRemote: PageApp = {
  files: {
    'main.js': '',
    'first.js': `import { middle } from './middle.js'; export const value = 'first ' + middle;`,
    'second.js': `import { middle } from './middle.js'; export const value = 'second ' + middle;`,
    'third.js': `import { deep } from './deep.js'; export const value = 'third ' + deep;`,
    'middle.js': `import { deep } from './deep.js'; export const middle = 'middle ' + deep;`,
    'deep.js': `export const deep = 'deep';`,
  },
  federation: {
    exposes: { './First': './first.js', './Second': './second.js', './Third': './third.js' },
  },
};

const reactRemote: PageApp = {
  nodeModules: REACT,
  files: {
    'main.js': '',
    'widget.js': `import { createElement, useState } from 'react';
      export function Widget() {
        const [text] = useState('widget');
        return createElement('p', null, text);
      }`,
  },
  federation: { exposes: { './Widget': './widget.js' }, shared: reactShares },
};

const reactHost: PageApp = {
  nodeModules: REACT,
  files: {
    'main.js': `import { createElement } from 'react';
      import { flushSync } from 'react-dom';
      import { createRoot } from 'react-dom/client';
      import { Widget } from 'remote/Widget';

      const element = document.createElement('div');
      flushSync(() => createRoot(element).render(createElement(Widget)));
      document.body.textContent = element.textContent;`,
  },
  federation: { shared: reactShares },
};

const multiPageHost: PageApp = {
  files: {
    'main.js': showWidget,
    'admin.html': '<script type="module" src="/admin.js"></script>',
    'admin.js': `document.body.textContent = 'admin';`,
  },
  viteConfig: { build: { rollupOptions: { input: ['index.html', 'admin.html'] } } },
};

const isSupported = Number.parseInt(version) >= 8 && !bundledDev;

describe.runIf(isSupported)('requests for', { timeout: 30_000 }, () => {
  // Reference: all options have the default value, and there are no shares. Compare the other tests
  // with this one.
  it('a dynamically imported remote (#1682, #1688, #1701, #1714, #1715, #1768)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget },
      host: { files: { 'main.js': showWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "9 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)"
    `);
  });

  // Reference: only `entry` and `import` change. The host preloads the files that the manifest
  // lists.
  it('a statically imported remote with a manifest (#1716, #1725, #1726)', async () => {
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: { remote: widget },
      host: { files: { 'main.js': showStaticWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "10 requests in 3 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/mf-runtime.js (preloaded)
          remote/remoteEntry.js
          remote/widget.js (preloaded)"
    `);
  });

  it('resolves an empty publicPath against the remote manifest for early preloads', async () => {
    const manifest = {
      additionalData({ stats }: { stats: Record<string, unknown> }) {
        (stats.metaData as { publicPath: string }).publicPath = '';
      },
    };
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: { remote: { ...widget, federation: { ...widget.federation, manifest } } },
      host: { files: { 'main.js': showStaticWidget } },
      result: 'widget',
    });

    expect(requests.filter(({ file }) => file === 'widget.js').map(({ app }) => app)).toEqual([
      'remote',
    ]);
  });

  // Reference: all options have the default value in dev, and there are no shares.
  it('a dynamically imported remote in dev (#1779)', async () => {
    const requests = await recordPageLoad({
      serve: 'devApp',
      remotes: { remote: widget },
      host: { files: { 'main.js': showWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 10 round trips
      host/index.html
        host/client
          host/env.mjs
            host/virtual:mf:__H_A_I__hostAutoInit__H_A_I__.js
              host/virtual:mf-REMOTE_ENTRY_ID:__mfe_internal__host__remoteEntry_js
                host/@module-federation_runtime.js
                host/virtual:mf-exposes:__mfe_internal__host__remoteEntry_js
            remote/remoteEntry.js
              remote/@module-federation_runtime.js
                remote/client
                  remote/env.mjs
                    remote/widget.js
                      host/main.js
                        host/virtual:mf:__loadRemote__.js
              remote/virtual:mf-exposes:__mfe_internal__remote__remoteEntry_js
        host/virtual:mf-html-entry-proxy"
    `);
  });

  // Setup: React is a CommonJS package with subpaths, such as `react-dom/client`. The shares of the
  // matrix are ES modules without subpaths.
  it('a React component from a remote in dev', async () => {
    const requests = await recordPageLoad({
      serve: 'devApp',
      remotes: { remote: reactRemote },
      host: reactHost,
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "40 requests in 25 round trips
      host/index.html
        host/client
          host/env.mjs
            host/virtual:mf:__H_A_I__hostAutoInit__H_A_I__.js
              host/@module-federation_runtime_helpers.js
                host/utils.js
                  host/virtual:mf-REMOTE_ENTRY_ID:__mfe_internal__host__remoteEntry_js
                    host/@module-federation_runtime.js
                    host/virtual:mf-exposes:__mfe_internal__host__remoteEntry_js
                      host/virtual:mf-localSharedImportMap:
                        host/virtual:mf:__prebuild__react__prebuild__.js
                          host/react.js
                            host/react.js
                              host/rolldown-runtime.js
                                host/virtual:mf:__prebuild__react_mf_1_jsx_mf_2_dev_mf_2_runtime__prebuild__.js
                                  host/react_jsx-dev-runtime.js
                                host/virtual:mf:__prebuild__react_mf_1_jsx_mf_2_runtime__prebuild__.js
                                  host/react_jsx-runtime.js
                                host/virtual:mf:__prebuild__react_mf_2_dom__prebuild__.js
                                  host/react-dom.js
                                    host/react-dom.development.js
                                      host/virtual:mf:__loadShare__react__loadShare__.js
                                        remote/virtual:mf-localSharedImportMap:
                                          remote/widget.js
                                            remote/virtual:mf:__loadShare__react__loadShare__.js
                                              host/main.js
                                                host/virtual:mf:__loadRemote__.js
                                                host/virtual:mf:__loadShare__react_mf_2_dom__loadShare__.js
                                                host/virtual:mf:__loadShare__react_mf_2_dom_mf_1_client__loadShare__.js
                                                  host/virtual:mf:__prebuild__react_mf_2_dom_mf_1_client__prebuild__.js
                                                    host/react-dom_client.js
                                                      host/client.js
            remote/remoteEntry.js
              remote/@module-federation_runtime_helpers.js
                remote/utils.js
                  remote/client
                    remote/env.mjs
              remote/@module-federation_runtime.js
              remote/virtual:mf-exposes:__mfe_internal__remote__remoteEntry_js
        host/virtual:mf-html-entry-proxy"
    `);
  });

  // Setup: the host calls the runtime API. It has no `import` of the remote that the plugin can
  // find.
  it('a remote loaded with loadRemote()', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget },
      host: {
        files: {
          'main.js': `import { loadRemote } from '@module-federation/runtime';
            loadRemote('remote/Widget').then(({ value }) => document.body.textContent = value);`,
        },
      },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "9 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)"
    `);
  });

  // Reference: only `entry` changes.
  it("a remote with a varFilename and type: 'var' in the host", async () => {
    const requests = await recordPageLoad({
      entry: 'remoteEntry.var.js',
      remotes: { remote: widget },
      host: { files: { 'main.js': showWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "10 requests in 6 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
          remote/remoteEntry.var.js
            remote/remoteEntry.js
              remote/mf-runtime.js
                remote/widget.js (preloaded)"
    `);
  });

  // Reference: only `remotes` changes.
  it('two remotes imported at the same time (#1701)', async () => {
    const requests = await recordPageLoad({
      remotes: { one: widget, two: widget },
      host: {
        files: {
          'main.js': `Promise.all([import('one/Widget'), import('two/Widget')])
            .then((modules) => document.body.textContent = modules.map(({ value }) => value).join(' '));`,
        },
      },
      result: 'widget widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "12 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        one/remoteEntry.js (preloaded)
          one/mf-runtime.js
        two/remoteEntry.js (preloaded)
          two/mf-runtime.js
            one/widget.js (preloaded)
            two/widget.js (preloaded)"
    `);
  });

  // Setup: the host imports the second remote only after a click. A matrix page imports all its
  // remotes when it opens.
  it('a loaded-first host that has not imported its second remote yet (#1000, #1162)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget, later: widget },
      host: {
        files: { 'main.js': `document.onclick = () => import('later/Widget'); ${showWidget}` },
        federation: { shareStrategy: 'loaded-first' },
      },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "9 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
          remote/remoteEntry.js
            remote/mf-runtime.js
              remote/widget.js (preloaded)"
    `);
  });

  // Reference: only `import` changes.
  it('a lazy host page that statically imports a remote', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget },
      host: {
        files: {
          'main.js': `import('./page.js').then(({ page }) => document.body.textContent = page);`,
          'page.js': `import { value } from 'remote/Widget'; export const page = value;`,
        },
      },
      result: 'widget',
    });

    // Vite 8.5 no longer preloads the page: its only other file is one that the entry has loaded.
    expect(formatRequests(requests).replace('host/page.js (preloaded)', 'host/page.js'))
      .toMatchInlineSnapshot(`
      "10 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)
              host/page.js"
    `);
  });

  // Reference: only `import` changes, in dev.
  it('a lazy host page that statically imports a remote in dev (#1846)', async () => {
    const requests = await recordPageLoad({
      serve: 'devApp',
      remotes: { remote: widget },
      host: { files: { 'main.js': `import('./page.js');`, 'page.js': showStaticWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "17 requests in 11 round trips
      host/index.html
        host/client
          host/env.mjs
            host/virtual:mf:__H_A_I__hostAutoInit__H_A_I__.js
              host/virtual:mf-REMOTE_ENTRY_ID:__mfe_internal__host__remoteEntry_js
                host/@module-federation_runtime.js
                host/virtual:mf-exposes:__mfe_internal__host__remoteEntry_js
            remote/remoteEntry.js
              remote/@module-federation_runtime.js
                remote/client
                  remote/env.mjs
                    host/main.js
                      host/virtual:mf:__loadRemote__.js
                        remote/widget.js
                          host/page.js
              remote/virtual:mf-exposes:__mfe_internal__remote__remoteEntry_js
        host/virtual:mf-html-entry-proxy"
    `);
  });

  // Reference: only `host init` changes.
  it('a host with hostInitInjectLocation: entry (#1550)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget },
      host: { files: { 'main.js': showWidget }, federation: { hostInitInjectLocation: 'entry' } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "9 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/main.js (preloaded)
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)"
    `);
  });

  // Reference: only `remotes` changes.
  it('a remote that statically imports another remote (#1778)', async () => {
    const requests = await recordPageLoad({
      remotes: {
        inner: widget,
        outer: {
          uses: ['inner'],
          files: {
            'main.js': '',
            'widget.js': `import { value as inner } from 'inner/Widget';
              export const value = 'outer ' + inner;`,
          },
          federation: { exposes: { './Widget': './widget.js' } },
        },
      },
      host: {
        files: {
          'main.js': `import('outer/Widget').then(({ value }) => document.body.textContent = value);`,
        },
      },
      result: 'outer widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "14 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        inner/remoteEntry.js (preloaded)
          inner/mf-runtime.js
        outer/remoteEntry.js (preloaded)
          outer/mf-runtime.js
            outer/__loadRemote__.js (preloaded)
            outer/hostInit.js (preloaded)
              inner/widget.js (preloaded)
            outer/widget.js (preloaded)"
    `);
  });

  // Setup: the host imports two exposes of one remote, one after the other. A matrix page imports
  // one expose of each remote.
  it('two exposes with common imports, imported one after the other (#1675)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: importingRemote },
      host: {
        files: {
          'main.js': `(async () => {
            const first = await import('remote/First');
            const second = await import('remote/Second');
            document.body.textContent = first.value + ', ' + second.value;
          })();`,
        },
      },
      result: 'first middle deep, second middle deep',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "12 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/deep.js (preloaded)
            remote/first.js (preloaded)
            remote/middle.js (preloaded)
              remote/second.js (preloaded)"
    `);
  });

  // Setup: the host imports two exposes of one remote at the same time. A matrix page imports one
  // expose of each remote.
  it('two exposes with a common import, imported at the same time (#1675)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: importingRemote },
      host: {
        files: {
          'main.js': `Promise.all([import('remote/First'), import('remote/Third')])
            .then((modules) => document.body.textContent = modules.map(({ value }) => value).join(', '));`,
        },
      },
      result: 'first middle deep, third deep',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "12 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/deep.js (preloaded)
            remote/first.js (preloaded)
            remote/middle.js (preloaded)
            remote/third.js (preloaded)"
    `);
  });

  // Setup: the remote is in a subdirectory of its server. The preload URLs must contain that
  // directory.
  it('a remote with a manifest that is deployed under a base path', async () => {
    const requests = await recordPageLoad({
      entry: 'app/mf-manifest.json',
      remotes: {
        remote: {
          ...widget,
          federation: { ...widget.federation, publicPath: 'auto' },
          viteConfig: { base: '/app/', build: { outDir: 'dist/app' } },
        },
      },
      host: { files: { 'main.js': showWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "10 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/mf-runtime.js
          remote/remoteEntry.js
            remote/widget.js (preloaded)"
    `);
  });

  // Setup: the name of the remote entry has a hash, so only the manifest contains the name. This
  // must not add a request.
  it('a remote with a manifest and a hashed entry filename (#1726, #1778)', async () => {
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: {
        remote: {
          ...widget,
          federation: { ...widget.federation, filename: 'assets/remoteEntry-[hash].js' },
        },
      },
      host: { files: { 'main.js': showWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "10 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/mf-runtime.js
          remote/remoteEntry.js
            remote/widget.js (preloaded)"
    `);
  });

  // Setup: the expose calls `import()` for a module that has a stylesheet. The exposes of the
  // matrix have only static imports.
  it('an expose that lazily imports a module with a stylesheet', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          files: {
            'main.js': '',
            'widget.js': `export const value = import('./page.js').then(({ page }) => page);`,
            'page.js': `import './page.css'; import { text } from './text.js'; export const page = text;`,
            'text.js': `export const text = 'page';`,
            'page.css': 'body { color: red }',
          },
          federation: { exposes: { './Widget': './widget.js' } },
        },
      },
      host: {
        files: {
          'main.js': `import('remote/Widget').then(async ({ value }) => document.body.textContent = await value);`,
        },
      },
      result: 'page',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "11 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)
              remote/page.css
              remote/page.js (preloaded)"
    `);
  });

  // Setup: the remote puts its packages in a `codeSplitting` group, and the expose imports a
  // package that is not a share.
  it('a remote with shares and a vendor chunk (#1654)', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          fixture: 'chained-shares-remote',
          files: {
            ...pkg('format', { type: 'module' }, { 'index.js': `export const format = String;` }),
            'widget.js': `import { format } from 'format';
              import { describe } from 'gamma';
              export const value = format(describe());`,
          },
          federation: { ...sharingRemote.federation, exposes: { './Widget': './widget.js' } },
          viteConfig: {
            build: {
              rolldownOptions: {
                output: { codeSplitting: { groups: [{ name: 'vendor', test: /node_modules/ }] } },
              },
            },
          },
        },
      },
      host: { files: { 'main.js': showWidget } },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "15 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/__prebuild__alpha__prebuild__.js (preloaded)
            remote/__prebuild__beta__prebuild__.js (preloaded)
            remote/__prebuild__gamma__prebuild__.js (preloaded)
            remote/rolldown-runtime.js (preloaded)
              remote/vendor.js (preloaded)
              remote/widget.js (preloaded)"
    `);
  });

  // Setup: the host and the remote both have `modulePreload: false`. A matrix row sets it for one
  // of them.
  it('a host and a remote with modulePreload: false (#940)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: { ...importingRemote, viteConfig: { build: { modulePreload: false } } } },
      host: {
        files: {
          'main.js': `import('remote/First').then(({ value }) => document.body.textContent = value);`,
        },
        viteConfig: { build: { modulePreload: false } },
      },
      result: 'first middle deep',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "11 requests in 9 round trips
      host/index.html
        host/mf-entry-bootstrap-0.js
          host/hostInit.js
            host/mf-runtime.js
              host/remoteEntry.js
                host/index.js
                  remote/first.js
                    remote/middle.js
                      remote/deep.js
          remote/remoteEntry.js
            remote/mf-runtime.js"
    `);
  });

  // Setup: two exposes import the same script and stylesheet. The host must preload each file only
  // once.
  it('two exposes with a manifest that import the same script and stylesheet (#1725)', async () => {
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: {
        remote: {
          files: {
            'main.js': '',
            'one.js': `import './shared.js'; export const one = 'one';`,
            'two.js': `import './shared.js'; export const two = 'two';`,
            'shared.js': `import './style.css'; console.log('shared');`,
            'style.css': 'body { color: red }',
          },
          federation: { exposes: { './One': './one.js', './Two': './two.js' } },
        },
      },
      host: {
        files: {
          'main.js': `import { one } from 'remote/One';
            import { two } from 'remote/Two';
            document.body.textContent = one + ' ' + two;`,
        },
      },
      result: 'one two',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "13 requests in 3 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/mf-runtime.js (preloaded)
          remote/one.js (preloaded)
          remote/remoteEntry.js
          remote/shared.css (preloaded)
          remote/shared.js (preloaded)
          remote/two.js (preloaded)"
    `);
  });

  // Reference: only `entry`, `import` and `css` change.
  it('a remote with a manifest and bundleAllCSS, which adds the CSS of every expose (#1752)', async () => {
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: {
        remote: {
          files: {
            'main.js': '',
            'widget.js': `import './widget.css'; export const value = 'widget';`,
            'widget.css': 'body { color: red }',
            'button.js': `import './button.css';`,
            'button.css': 'button { color: blue }',
          },
          federation: {
            exposes: { './Widget': './widget.js', './Button': './button.js' },
            bundleAllCSS: true,
          },
        },
      },
      host: { files: { 'main.js': showStaticWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "12 requests in 3 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/button.css (preloaded)
          remote/mf-runtime.js (preloaded)
          remote/remoteEntry.js
          remote/widget.css (preloaded)
          remote/widget.js (preloaded)"
    `);
  });

  // Setup: the shares import a stylesheet. The shares of the matrix have no CSS.
  it('shares that import the same stylesheet (#1681)', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          fixture: 'styled-shares-remote',
          federation: {
            exposes: { './Widget': './exposed-module.js' },
            shared: { base: {}, card: {}, dialog: {} },
          },
        },
      },
      host: { files: { 'main.js': showWidget } },
      result: 'base card base dialog',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "15 requests in 6 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/__prebuild__base__prebuild__.js (preloaded)
            remote/__prebuild__card__prebuild__.js (preloaded)
            remote/__prebuild__dialog__prebuild__.js (preloaded)
            remote/rolldown-runtime.js (preloaded)
              remote/theme.css
                remote/exposed-module.js (preloaded)"
    `);
  });

  // Reference: only `provider` changes.
  it('shares that only the remote provides (#1668)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: sharingRemote },
      host: { files: { 'main.js': showWidget } },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "14 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/__prebuild__alpha__prebuild__.js (preloaded)
            remote/__prebuild__beta__prebuild__.js (preloaded)
            remote/__prebuild__gamma__prebuild__.js (preloaded)
            remote/rolldown-runtime.js (preloaded)
              remote/exposed-module.js (preloaded)"
    `);
  });

  // Reference: only `shares` changes.
  it('shares that only the host provides, with import: false in the remote (#1778)', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          ...sharingRemote,
          federation: {
            ...sharingRemote.federation,
            shared: chainedShares({ import: false, singleton: true }),
          },
        },
      },
      host: sharingHost('1.1.0', { 'main.js': showWidget }),
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "15 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            host/__loadShare__shared.js (preloaded)
            host/__prebuild__alpha__prebuild__.js (preloaded)
            host/__prebuild__beta__prebuild__.js (preloaded)
            host/__prebuild__gamma__prebuild__.js (preloaded)
            host/rolldown-runtime.js (preloaded)
              remote/exposed-module.js (preloaded)"
    `);
  });

  // Setup: the expose uses a share only after it calls `import()`. The share must not load before
  // that.
  it('a share of the host that an expose only needs in a lazily imported module', async () => {
    const charts = pkg('charts', {}, { 'index.js': `export const draw = () => 'chart';` });
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          files: {
            ...charts,
            'main.js': '',
            'widget.js': `export const loadChart = () => import('./chart.js');`,
            'chart.js': `import { draw } from 'charts'; export const value = draw();`,
          },
          federation: {
            exposes: { './Widget': './widget.js' },
            shared: { charts: { import: false } },
          },
        },
      },
      host: {
        files: {
          ...charts,
          'main.js': `import('remote/Widget')
            .then(({ loadChart }) => loadChart())
            .then(({ value }) => document.body.textContent = value);`,
        },
        federation: { shared: ['charts'] },
      },
      result: 'chart',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "12 requests in 6 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)
              host/__prebuild__charts__prebuild__.js
                remote/chart.js"
    `);
  });

  // Setup: each share has a different provider: `react` is from the host and `react-dom` is from
  // the remote. In the matrix, all shares have the same configuration.
  it('a remote that uses the React of the host with its own react-dom', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          nodeModules: REACT,
          files: {
            'main.js': '',
            'widget.js': `import { createElement, useState } from 'react';
              import { flushSync } from 'react-dom';
              import { createRoot } from 'react-dom/client';

              function Widget() {
                const [text] = useState('widget');
                return createElement('p', null, text);
              }
              export const mount = (element) =>
                flushSync(() => createRoot(element).render(createElement(Widget)));`,
          },
          federation: {
            exposes: { './Widget': './widget.js' },
            shared: { react: { singleton: true, import: false }, 'react-dom': singleton },
          },
        },
      },
      host: {
        nodeModules: REACT,
        files: {
          'main.js': `import 'react';
            import('remote/Widget').then(({ mount }) => mount(document.body));`,
        },
        federation: { shared: { react: singleton } },
      },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 5 round trips
      host/index.html
        host/__loadShare__react__loadShare__.js.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
          remote/rolldown-runtime.js
            remote/__loadShare__react__loadShare__.js (preloaded)
            remote/__loadShare__shared.js (preloaded)
            remote/__prebuild__react_mf_2_dom__prebuild__.js (preloaded)
              remote/widget.js (preloaded)
            remote/__prebuild__react_mf_2_dom_mf_1_client__prebuild__.js (preloaded) (never used)"
    `);
  });

  // Setup: Vue calls the `import()` of the remote while it renders. In the matrix, `main.js` or
  // `page.js` imports the remote.
  it('a Vue component from a remote, loaded with defineAsyncComponent()', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          nodeModules: VUE,
          files: {
            'main.js': '',
            'widget.js': `import { h, ref } from 'vue';
              export default { setup: () => { const text = ref('widget'); return () => h('p', text.value); } };`,
          },
          federation: { exposes: { './Widget': './widget.js' }, shared: ['vue'] },
        },
      },
      host: {
        nodeModules: VUE,
        files: {
          'main.js': `import { createApp, defineAsyncComponent } from 'vue';
            createApp(defineAsyncComponent(() => import('remote/Widget'))).mount(document.body);`,
        },
        federation: { shared: ['vue'] },
      },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "12 requests in 4 round trips
      host/index.html
        host/__loadShare__vue__loadShare__.js.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/widget.js (preloaded)"
    `);
  });

  // Reference: all options have the default value, with shares. Compare the other tests that have
  // shares with this one.
  it('a remote that uses newer shares of the host (#1675, #1723)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: sharingRemote },
      host: sharingHost('1.1.0', { 'main.js': showWidget }),
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            host/__loadShare__shared.js (preloaded)
            host/__prebuild__alpha__prebuild__.js (preloaded)
            host/__prebuild__beta__prebuild__.js (preloaded)
            host/__prebuild__gamma__prebuild__.js (preloaded)
            host/rolldown-runtime.js (preloaded)
              remote/__loadShare__shared.js (preloaded)
              remote/exposed-module.js (preloaded)"
    `);
  });

  // Reference: only `shares` changes. The host preloads its newer copies, but the page uses the
  // copies of the remote. The matrix row with these values has no preloads in the host.
  it('a remote that does not use the newer non-singleton shares of the host', async () => {
    const createShares = (version: string) => chainedShares({ version, requiredVersion: '*' });
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          ...sharingRemote,
          federation: { ...sharingRemote.federation, shared: createShares('1.0.0') },
        },
      },
      host: {
        ...sharingHost('1.1.0', { 'main.js': showWidget }),
        federation: { shared: createShares('1.1.0') },
      },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "19 requests in 9 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            host/__loadShare__alpha__loadShare__.js.js (preloaded) (never used)
            host/__loadShare__beta__loadShare__.js.js (preloaded) (never used)
            host/__prebuild__gamma__prebuild__.js (preloaded) (never used)
            host/rolldown-runtime.js (preloaded) (never used)
            remote/__prebuild__alpha__prebuild__.js
              remote/rolldown-runtime.js
                remote/__prebuild__beta__prebuild__.js
                  remote/__loadShare__shared.js (preloaded after loading)
                    remote/__prebuild__gamma__prebuild__.js
                      remote/exposed-module.js (preloaded)"
    `);
  });

  // Setup: the share has only an `import` condition in its `exports`.
  it('a shared package that only has an import condition (#1812)', async () => {
    const shared = ['kit'];
    const files = pkg(
      'kit',
      { type: 'module', exports: { import: './index.js' } },
      { 'index.js': `export const text = 'widget';` }
    );
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          files: {
            ...files,
            'main.js': '',
            'widget.js': `import { text } from 'kit'; export const value = text;`,
          },
          federation: { exposes: { './Widget': './widget.js' }, shared },
        },
      },
      host: { files: { ...files, 'main.js': showWidget }, federation: { shared } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "13 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            host/__prebuild__kit__prebuild__.js (preloaded) (never used)
            remote/__prebuild__kit__prebuild__.js
              remote/__loadShare__shared.js (preloaded)
              remote/widget.js (preloaded)"
    `);
  });

  // Reference: only `entry` and `import` change, with shares.
  it('a statically imported remote with a manifest that uses newer shares of the host (#1676, #1723, #1725)', async () => {
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: { remote: sharingRemote },
      host: sharingHost('1.1.0', { 'main.js': showStaticWidget }),
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "17 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/__loadShare__shared.js (preloaded)
          remote/exposed-module.js (preloaded)
          remote/mf-runtime.js (preloaded)
          remote/remoteEntry.js
            host/__loadShare__shared.js (preloaded)
            host/__prebuild__alpha__prebuild__.js (preloaded)
            host/__prebuild__beta__prebuild__.js (preloaded)
            host/__prebuild__gamma__prebuild__.js (preloaded)
            host/rolldown-runtime.js (preloaded)"
    `);
  });

  // Reference: only `host uses shares` changes.
  it('a remote that uses newer shares which the host imports too', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: sharingRemote },
      host: sharingHost('1.1.0', { 'main.js': `import 'gamma'; ${showWidget}` }),
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 5 round trips
      host/index.html
        host/__loadShare__shared.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            host/__prebuild__alpha__prebuild__.js (preloaded)
            host/__prebuild__beta__prebuild__.js (preloaded)
            host/__prebuild__gamma__prebuild__.js (preloaded)
            host/rolldown-runtime.js (preloaded)
              remote/__loadShare__shared.js (preloaded)
              remote/exposed-module.js (preloaded)"
    `);
  });

  // Setup: the host has no remote, and its configuration has a share that no code imports. That
  // share must not load.
  it('a host with a shared subpath that is never imported (#1631)', async () => {
    const requests = await recordPageLoad({
      host: {
        files: {
          'main.js': `import { button } from 'ui'; document.body.textContent = button;`,
          ...pkg(
            'ui',
            { version: '1.0.0', type: 'module', dependencies: { theme: '1.0.0' } },
            {
              'index.js': `import { color } from 'theme'; export const button = color + ' button';`,
            }
          ),
          ...pkg(
            'theme',
            { version: '1.0.0', type: 'module' },
            {
              'index.js': `export const color = 'red';`,
              'unused.js': `export const unused = 'unused';`,
            }
          ),
        },
        federation: {
          shared: { ui: singleton, theme: singleton, 'theme/unused.js': singleton },
        },
      },
      result: 'red button',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "9 requests in 2 round trips
      host/index.html
        host/__loadShare__theme__loadShare__.js.js (preloaded)
        host/__loadShare__ui__loadShare__.js.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)"
    `);
  });

  // Setup: the share is a linked workspace package, and a subpath of it is also a share.
  it('a remote that shares a subpath of a workspace package (#1763)', async () => {
    const workspacePackage = {
      files: {
        'packages/ui/package.json': JSON.stringify({
          name: 'ui',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.js', './button': './button.js' },
        }),
        'packages/ui/index.js': `export const color = 'red';`,
        'packages/ui/button.js': `import { color } from 'ui'; export const button = color + ' button';`,
      },
      links: { ui: 'packages/ui' },
    };

    const requests = await recordPageLoad({
      remotes: {
        remote: {
          ...workspacePackage,
          files: {
            ...workspacePackage.files,
            'main.js': '',
            'widget.js': `export { button as value } from 'ui/button';`,
          },
          federation: {
            exposes: { './Widget': './widget.js' },
            shared: { ui: singleton, 'ui/button': singleton },
          },
        },
      },
      host: {
        ...workspacePackage,
        files: { ...workspacePackage.files, 'main.js': `import 'ui'; ${showWidget}` },
        federation: { shared: { ui: singleton } },
      },
      result: 'red button',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "15 requests in 5 round trips
      host/index.html
        host/__loadShare__shared.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            host/ui.js (preloaded)
            remote/__loadShare__ui__loadShare__.js.js (preloaded)
            remote/button.js (preloaded)
              remote/__loadShare__shared.js (preloaded)
              remote/widget.js (preloaded)"
    `);
  });

  // Setup: only the shares of the host are eager. In the matrix, `eager` applies to all apps.
  it('a remote that uses newer eager shares of the host (#1180)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: sharingRemote },
      host: {
        ...sharingHost('1.1.0', { 'main.js': showWidget }),
        federation: {
          shared: chainedShares({ version: '1.1.0', eager: true, singleton: true }),
        },
      },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "14 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/loadShare-eager.js (preloaded)
        host/localSharedImportMap.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        host/rolldown-runtime.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/exposed-module.js (preloaded)"
    `);
  });

  // Setup: the host and the remote have the same version of each share. In the matrix, the versions
  // are always different.
  it('non-singleton shares that the host and the remote both import', async () => {
    const requests = await recordPageLoad({
      remotes: {
        remote: {
          ...sharingRemote,
          federation: { ...sharingRemote.federation, shared: chainedShares({}) },
        },
      },
      host: {
        ...sharingHost('1.1.0', { 'main.js': `import 'gamma'; ${showWidget}` }),
        federation: { shared: chainedShares({}) },
      },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "14 requests in 4 round trips
      host/index.html
        host/__loadShare__alpha__loadShare__.js.js (preloaded)
        host/__loadShare__beta__loadShare__.js.js (preloaded)
        host/__loadShare__gamma__loadShare__.js.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/exposed-module.js (preloaded)"
    `);
  });

  // Setup: the lazy page imports a share and no expose. In the matrix, the lazy page imports an
  // expose.
  it('a lazy host page that uses newer shares of the remote (#1723, #1744)', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: sharingRemote },
      host: sharingHost('0.9.0', {
        'main.js': `import('./page.js').then(({ value }) => document.body.textContent = value);`,
        'page.js': `import { describe } from 'gamma'; export const value = describe();`,
      }),
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 5 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/__loadShare__shared.js (preloaded)
            remote/__prebuild__alpha__prebuild__.js (preloaded)
            remote/__prebuild__beta__prebuild__.js (preloaded)
            remote/__prebuild__gamma__prebuild__.js (preloaded)
            remote/rolldown-runtime.js (preloaded)
              host/__loadShare__shared.js (preloaded)
              host/page.js (preloaded)"
    `);
  });

  // Setup: the browser opens the remote, and its page imports its own expose. There is no host.
  it('a remote opened as its own page', async () => {
    const requests = await recordPageLoad({
      host: {
        ...sharingRemote,
        files: {
          'index.html': '<script type="module" src="/main.js"></script>',
          'main.js': `import { value } from './exposed-module.js'; document.body.textContent = value;`,
        },
      },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "13 requests in 3 round trips
      host/index.html
        host/__loadShare__shared.js (preloaded)
        host/exposed-module.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
          host/__prebuild__alpha__prebuild__.js (preloaded)
          host/__prebuild__beta__prebuild__.js (preloaded)
          host/__prebuild__gamma__prebuild__.js (preloaded)
          host/rolldown-runtime.js (preloaded)"
    `);
  });

  // Setup: the browser opens the remote, and its page does not import the expose. The expose must
  // not load.
  it('a remote opened as its own page, which does not use its exposes', async () => {
    const requests = await recordPageLoad({
      host: {
        ...widget,
        files: { ...widget.files, 'main.js': `document.body.textContent = 'page';` },
      },
      result: 'page',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "6 requests in 2 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/remoteEntry.js (preloaded)"
    `);
  });

  // Setup: the host has two HTML files. Only the files for the open page must load.
  it('one page of a multi-page host', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget },
      host: multiPageHost,
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "10 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-1.js
        host/mf-runtime.js (preloaded)
        host/modulepreload-polyfill.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)"
    `);
  });

  // Setup: the host has two HTML files, and each entry module starts the host.
  it('one page of a multi-page host with hostInitInjectLocation: entry', async () => {
    const requests = await recordPageLoad({
      remotes: { remote: widget },
      host: { ...multiPageHost, federation: { hostInitInjectLocation: 'entry' } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "10 requests in 4 round trips
      host/index.html
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/main.js (preloaded)
        host/mf-runtime.js (preloaded)
        host/modulepreload-polyfill.js (preloaded)
        host/remoteEntry.js (preloaded)
        remote/remoteEntry.js (preloaded)
          remote/mf-runtime.js
            remote/widget.js (preloaded)"
    `);
  });

  // Setup: React is a CommonJS package with subpaths, such as `react-dom/client`. The shares of the
  // matrix are ES modules without subpaths.
  it('a React component from a statically imported remote with a manifest (#1727)', async () => {
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: { remote: reactRemote },
      host: reactHost,
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 3 round trips
      host/index.html
        host/__loadShare__react__loadShare__.js.js (preloaded)
        host/__loadShare__react_mf_2_dom__loadShare__.js.js (preloaded)
        host/__loadShare__react_mf_2_dom_mf_1_client__loadShare__.js.js (preloaded)
        host/hostInit.js (preloaded)
        host/index.js (preloaded)
        host/mf-entry-bootstrap-0.js
        host/mf-runtime.js (preloaded)
        host/pendingShares.js (preloaded)
        host/remoteEntry.js (preloaded)
        host/rolldown-runtime.js (preloaded)
        remote/mf-manifest.json (preloaded)
          remote/__loadShare__shared.js (preloaded)
          remote/mf-runtime.js (preloaded)
          remote/remoteEntry.js
          remote/widget.js (preloaded)"
    `);
  });

  // Setup: the page uses an import map and not the Module Federation runtime. Most options of the
  // matrix have no effect here.
  it('a statically imported remote with experiments.hostProvidesAllShared', async () => {
    const options = {
      shared: chainedShares({}),
      experiments: { hostProvidesAllShared: true },
    };
    const requests = await recordPageLoad({
      entry: 'mf-manifest.json',
      remotes: {
        remote: { ...sharingRemote, federation: { ...sharingRemote.federation, ...options } },
      },
      host: { ...sharingHost('1.1.0', { 'main.js': showStaticWidget }), federation: options },
      result: 'alpha beta gamma',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "6 requests in 6 round trips
      host/index.html
        host/index.js
          remote/Widget.js
            host/gamma.js
              host/beta.js
                host/alpha.js"
    `);
  });

  // Setup: the remote has no server of its own. The dev server of the host serves its files.
  it('a remote that runs in the dev server of the host with experiments.localRemotes', async () => {
    const requests = await recordPageLoad({
      serve: 'devApp',
      remotes: { remote: { ...widget, local: true } },
      host: { files: { 'main.js': showWidget } },
      result: 'widget',
    });

    expect(formatRequests(requests)).toMatchInlineSnapshot(`
      "16 requests in 10 round trips
      host/index.html
        host/client
          host/env.mjs
            host/remoteEntry.js
              host/@module-federation_runtime.js
                host/client
                  host/env.mjs
                    host/widget.js
                      host/main.js
                        host/virtual:mf:__loadRemote__.js
              host/virtual:mf-exposes:__mfe_internal__remote__remoteEntry_js
            host/virtual:mf:__H_A_I__hostAutoInit__H_A_I__.js
              host/virtual:mf-REMOTE_ENTRY_ID:__mfe_internal__host__remoteEntry_js
                host/@module-federation_runtime.js
                host/virtual:mf-exposes:__mfe_internal__host__remoteEntry_js
        host/virtual:mf-html-entry-proxy"
    `);
  });
});
