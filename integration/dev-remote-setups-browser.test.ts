import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { showStaticWidget, widget, type PageApp } from './helpers/recordPageLoad';

it.each<[string, PageApp, string?]>([
  ['no index.html', { remove: ['index.html'] }],
  ['a page without scripts', { files: { 'index.html': '<!doctype html>' } }],
  [
    'a script with a relative path',
    { files: { 'index.html': '<script type="module" src="./main.js"></script>' } },
  ],
  [
    'its entry in a directory',
    { federation: { filename: 'static/remoteEntry.js' } },
    'static/remoteEntry.js',
  ],
  ['a base', { viteConfig: { base: '/app/' } }, 'app/remoteEntry.js'],
  ['a manifest', { federation: { manifest: true } }, 'mf-manifest.json'],
])('a dev server serves a remote with %s', async (_, remoteApp, entry) => {
  const { devApp, open } = await createFederationTest();
  const remote = await devApp({
    ...remoteApp,
    files: { ...widget.files, ...remoteApp.files },
    federation: { name: 'remote', ...widget.federation, ...remoteApp.federation },
  });
  const host = await devApp({
    files: { 'main.js': showStaticWidget },
    federation: { name: 'host' },
    remotes: { remote: { ...remote, entry } },
  });

  const { page, pageErrors, waitFor } = await open(host);
  await waitFor(() => document.body.innerText);

  expect(await page.innerText('body')).toBe('widget');
  expect(pageErrors).toEqual([]);
});
