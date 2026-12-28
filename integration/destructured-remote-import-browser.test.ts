import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

it.each(['version-first', 'loaded-first'] as const)(
  'destructures an awaited import() of a remote (%s)',
  async (shareStrategy) => {
    const { app, open } = await createFederationTest();
    const remote = await app({
      files: { 'index.html': '<!doctype html>', 'widget.js': 'export const value = "widget";' },
      federation: { name: 'remote', exposes: { './Widget': './widget.js' } },
    });
    const host = await app({
      files: {
        'index.html': '<p id="result"></p><script type="module" src="/app.js"></script>',
        'app.js': `
          async function load() {
            const { value } = await import('remote/Widget');
            return value;
          }
          const { value } = await import('remote/Widget');
          document.querySelector('#result').textContent = [value, await load()].join();
        `,
      },
      remotes: { remote },
      federation: { name: 'host', shareStrategy },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('#result')?.textContent);
    expect(await page.locator('#result').textContent()).toBe('widget,widget');
    expect(pageErrors).toEqual([]);
  },
  45_000
);
