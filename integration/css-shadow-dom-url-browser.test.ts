import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

interface TestWindow extends Window {
  loadWidget(): Promise<{ urls: string[]; headLinks: number; color: string; lazyColor: string }>;
}

// README "CSS inside Shadow DOM": `?url` CSS of a remote built with `base: './'`.
it('lets an exposed module attach its ?url CSS to a ShadowRoot instead of document.head', async () => {
  const { app, open } = await createFederationTest();
  const remote = await app({
    files: {
      'index.html': '<!doctype html>',
      'widget.css': '.widget { color: rgb(255, 0, 0); }',
      'lazy.css': '.lazy { color: rgb(0, 0, 255); }',
      'lazy.js': 'export { default as lazyHref } from "./lazy.css?url";',
      'widget.js': `
          import widgetHref from './widget.css?url';
          export async function mount(shadowRoot) {
            const { lazyHref } = await import('./lazy.js');
            const urls = [widgetHref, lazyHref];
            await Promise.all(urls.map((href) => new Promise((resolve, reject) => {
              const link = document.createElement('link');
              link.rel = 'stylesheet';
              link.href = href;
              link.onload = resolve;
              link.onerror = reject;
              shadowRoot.appendChild(link);
            })));
            shadowRoot.append(document.createRange().createContextualFragment(
              '<span class="widget">w</span><span class="lazy">l</span>'
            ));
            return urls;
          }
        `,
    },
    viteConfig: { base: './' },
    federation: {
      name: 'shadowRemote',
      exposes: { './Widget': './widget.js' },
    },
  });
  const host = await app({
    files: {
      'index.html': '<div id="host"></div><script type="module" src="/app.js"></script>',
      'app.js': `
          import { createInstance } from '@module-federation/runtime';
          const runtime = createInstance({
            name: 'shadowHost',
            remotes: [{ name: 'shadowRemote', type: 'module', entry: ${JSON.stringify(`${remote.origin}/remoteEntry.js`)} }],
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
        `,
    },
    nodeModules: 'node_modules',
    federation: { name: 'shadowHost' },
  });

  const { page, waitFor } = await open(host);
  await waitFor(() => 'loadWidget' in window);
  const result = await page.evaluate(() => (window as TestWindow).loadWidget());

  expect(result.headLinks).toBe(0);
  expect(result.urls).toEqual([
    expect.stringMatching(new RegExp(`^${remote.origin}/assets/widget-[\\w-]{8}\\.css$`)),
    expect.stringMatching(new RegExp(`^${remote.origin}/assets/lazy-[\\w-]{8}\\.css$`)),
  ]);
  expect(result.color).toBe('rgb(255, 0, 0)');
  expect(result.lazyColor).toBe('rgb(0, 0, 255)');
}, 45_000);
