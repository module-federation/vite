/**
 * Records the requests of a host that loads its remotes (see requests.ts).
 *
 * `recordPageLoad()` takes apps with the options of `app()` (see federation.ts). It builds and serves
 * the `remotes`, then the `host`, and opens the host. When the page shows the text `result`, it
 * returns the requests of the page. `entry` is the file through which remotes are loaded. A remote
 * can load earlier remotes too: list their names in `uses`. Pass a `test` to
 * record several page loads in one browser.
 *
 * `widget` is a remote without shares. `sharingRemote` and `sharingHost()` share packages that import
 * each other: `gamma` imports `beta`, and `beta` imports `alpha`. `chainedShares()` configures all
 * three. Both remotes expose `./Widget`, which `showWidget` and `showStaticWidget` load.
 */
import { expect } from 'vitest';
import { createFederationTest } from './federation';
import type { Files } from './workspace';

type AppOptions = Parameters<Awaited<ReturnType<typeof createFederationTest>>['app']>[0];

export type PageApp = Omit<AppOptions, 'federation' | 'remotes'> & {
  federation?: Partial<AppOptions['federation']>;
};

interface PageLoad {
  entry?: 'remoteEntry.js' | 'mf-manifest.json';
  remotes?: Record<string, PageApp & { uses?: string[] }>;
  host: PageApp;
  result: string;
}

export async function recordPageLoad(
  { entry = 'remoteEntry.js', remotes = {}, host, result }: PageLoad,
  test = createFederationTest()
) {
  const { app, openAndRecord } = await test;
  const served: NonNullable<AppOptions['remotes']> = {};

  for (const [name, { uses = [], ...remote }] of Object.entries(remotes)) {
    const { origin } = await app({
      ...remote,
      federation: { name, manifest: entry === 'mf-manifest.json', ...remote.federation },
      remotes: Object.fromEntries(uses.map((used) => [used, served[used]])),
    });

    served[name] = { origin, entry };
  }

  const { page, requests, waitFor } = await openAndRecord(
    await app({ ...host, federation: { name: 'host', ...host.federation }, remotes: served })
  );

  await waitFor(() => document.body.innerText);
  expect(await page.innerText('body')).toBe(result);

  return requests;
}

export const widget: PageApp = {
  files: { 'main.js': '', 'widget.js': `export const value = 'widget';` },
  federation: { exposes: { './Widget': './widget.js' } },
};

export const showWidget = `import('remote/Widget')
  .then(({ value }) => document.body.textContent = value);`;

export const showStaticWidget = `import { value } from 'remote/Widget';
  document.body.textContent = value;`;

export const chainedShares = (options: object) => ({
  alpha: options,
  beta: options,
  gamma: options,
});

const singletonShares = (version: string) =>
  chainedShares({ version, singleton: true, requiredVersion: '*' });

export const sharingRemote: PageApp = {
  fixture: 'chained-shares-remote',
  federation: { exposes: { './Widget': './exposed-module.js' }, shared: singletonShares('1.0.0') },
};

export const sharingHost = (version: string, files: Files): PageApp => ({
  fixture: 'chained-shares-remote',
  files: { 'index.html': '<script type="module" src="/main.js"></script>', ...files },
  federation: { shared: singletonShares(version) },
});
