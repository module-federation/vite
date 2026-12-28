import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it('opens a dev remote that has a base without failed requests', async () => {
  const { devApp, open } = await createFederationTest();
  const { origin } = await devApp({
    files: {
      'index.html': '<script type="module" src="/app.js"></script>',
      'node_modules/share-lib/package.json':
        '{"name":"share-lib","version":"1.0.0","type":"module","main":"index.js"}',
      'node_modules/share-lib/index.js': 'export const value = "shared";',
      'widget.js': 'export { value } from "share-lib";',
      'app.js': 'import { value } from "./widget.js"; window.value = value;',
    },
    federation: {
      name: 'baseRemote',
      exposes: { './Widget': './widget.js' },
      shared: { 'share-lib': { singleton: true } },
    },
    viteConfig: { base: '/sub/' },
  });

  const failed: string[] = [];
  const { waitFor } = await open({ origin: `${origin}/sub/` }, (page) => {
    page.on('response', (response) => {
      if (response.status() >= 400) failed.push(response.url());
    });
  });
  await waitFor(() => (window as { value?: string }).value === 'shared');

  expect(failed).toEqual([]);
}, 45_000);
