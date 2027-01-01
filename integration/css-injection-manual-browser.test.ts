import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

// mf-manifest.json: the MF runtime appends a manifest expose's CSS to document.head itself.
it.each(['remoteEntry.js', 'mf-manifest.json'])(
  'leaves manual expose CSS out of document.head and publishes its URLs; head exposes keep it (%s)',
  async (entryFile) => {
    const { app, builtApp, open } = await createFederationTest();
    const remote = await builtApp({
      files: {
        'index.html': '<!doctype html>',
        'plain.css': '.plain { color: rgb(0, 128, 0); }',
        'plain.js': 'import "./plain.css"; export const plain = true;',
        'widget.css': '.widget { color: rgb(255, 0, 0); }',
        'lazy.css': '.lazy { color: rgb(0, 0, 255); }',
        'lazy.js': 'import "./lazy.css"; export const lazyClass = "lazy";',
        'widget.js': `
          import './widget.css';
          export async function mount(shadowRoot) {
            const { lazyClass } = await import('./lazy.js');
            const urls = window['css__shadowRemote__./Widget'];
            await Promise.all(urls.map((href) => new Promise((resolve, reject) => {
              const link = document.createElement('link');
              link.rel = 'stylesheet';
              link.href = href;
              link.onload = resolve;
              link.onerror = reject;
              shadowRoot.appendChild(link);
            })));
            shadowRoot.append(document.createRange().createContextualFragment(
              '<span class="widget">w</span><span class="' + lazyClass + '">l</span>'
            ));
            return urls;
          }
        `,
      },
      federation: {
        name: 'shadowRemote',
        manifest: true,
        // './Plain' keeps the default 'head'.
        exposes: {
          './Widget': { import: './widget.js', cssInjection: 'manual' },
          './Plain': './plain.js',
        },
      },
    });
    const host = await app({
      files: {
        'index.html': '<div id="host"></div><script type="module" src="/app.js"></script>',
        'app.js': `
          import { createInstance } from '@module-federation/runtime';
          const runtime = createInstance({
            name: 'shadowHost',
            remotes: [{ name: 'shadowRemote', type: 'module', entry: ${JSON.stringify(`${remote.origin}/${entryFile}`)} }],
          });
          window.loadWidget = async () => {
            const { mount } = await runtime.loadRemote('shadowRemote/Widget');
            const shadowRoot = document.querySelector('#host').attachShadow({ mode: 'open' });
            const urls = await mount(shadowRoot);
            const colorOf = (selector) => getComputedStyle(shadowRoot.querySelector(selector)).color;
            return {
              urls,
              headLinks: document.querySelectorAll('link[rel="stylesheet"]').length,
              color: colorOf('.widget'),
              lazyColor: colorOf('.lazy'),
            };
          };
          window.loadPlain = async () => {
            await runtime.loadRemote('shadowRemote/Plain');
            return {
              headLinks: [...document.querySelectorAll('link[rel="stylesheet"]')].map((link) => link.href),
              urls: window['css__shadowRemote__./Plain'],
            };
          };
        `,
      },
      federation: { name: 'shadowHost' },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => 'loadWidget' in window);
    const result = await page.evaluate('window.loadWidget()');

    const cssUrl = expect.stringMatching(
      new RegExp(`^${remote.origin}/assets/.+-[\\w-]{8}\\.css$`)
    );
    expect(result).toEqual({
      headLinks: 0,
      urls: [cssUrl, cssUrl],
      color: 'rgb(255, 0, 0)',
      lazyColor: 'rgb(0, 0, 255)',
    });

    const plain = await page.evaluate('window.loadPlain()');
    expect(plain).toEqual({
      headLinks: [expect.stringMatching(/\/assets\/plain-[\w-]{8}\.css$/)],
      urls: undefined,
    });
  },
  45_000
);
