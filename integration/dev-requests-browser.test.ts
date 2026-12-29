import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { showStaticWidget, showWidget } from './helpers/recordPageLoad';

it.each([
  ['dynamically', showWidget],
  ['statically', showStaticWidget],
])(
  'requests every module once in dev when a host %s imports a remote (#1779)',
  async (_, main) => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      files: { 'main.js': '', 'widget.js': `export const value = 'widget';` },
      federation: { name: 'remote', exposes: { './Widget': './widget.js' } },
    });
    const host = await devApp({
      files: { 'main.js': main },
      federation: { name: 'host' },
      remotes: { remote },
    });

    const modules: string[] = [];
    const { waitFor } = await open(host, (page) => {
      page.on('request', (request) => {
        const { origin, pathname } = new URL(request.url());
        // Vite serves a virtual module with and without this prefix, as two separate modules.
        modules.push(origin + pathname.replace('__x00__', ''));
      });
    });
    await waitFor(() => document.body.innerText === 'widget');

    expect(modules.filter((module, index) => modules.indexOf(module) !== index)).toEqual([]);
  },
  45_000
);
