import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it('downloads the CSS of a bundleAllCSS remote once when the host preloads it', async () => {
  const { app, open } = await createFederationTest();
  const remote = await app({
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
  const host = await app({
    files: {
      'index.html': '<p id="target"></p><script type="module" src="/app.js"></script>',
      'app.js': `
        import { className } from 'cssRemote/Widget';
        document.querySelector('#target').className = className;
      `,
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

  expect(cssRequests).toHaveLength(1);
}, 45_000);
