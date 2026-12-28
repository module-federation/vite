/**
 * Apps for tests that record how a host loads its remotes (see requests.ts).
 *
 * `recordPageLoad()` builds and serves the `remotes`, then the `host`, opens the host and returns the
 * requests of the page. The host loads the remotes through `entry`. A remote can load earlier remotes
 * too: list their names in `uses`. The host's `main()` code finishes the scenario by passing a value
 * to `show()`, which has to equal `result`. Pass a `test` to record several scenarios in one test.
 *
 * `widget` is a remote without shares. `sharingRemote` and `sharingHost()` share packages that import
 * each other: `gamma` imports `beta`, and `beta` imports `alpha`. `chainedShares()` configures all
 * three. Both remotes expose `./Widget`, which `showWidget` and `showStaticWidget` load.
 */
import { expect } from 'vitest';
import { createFederationTest } from './federation';

type AppOptions = Parameters<Awaited<ReturnType<typeof createFederationTest>>['app']>[0];

export type App = Omit<AppOptions, 'federation'> & {
  federation?: Partial<AppOptions['federation']>;
  uses?: string[];
};

interface Scenario {
  entry?: 'remoteEntry.js' | 'mf-manifest.json';
  remotes?: Record<string, App>;
  host: App;
  result: string;
}

export async function recordPageLoad(
  { entry = 'remoteEntry.js', remotes = {}, host, result }: Scenario,
  test = createFederationTest()
) {
  const { app, openAndRecord } = await test;
  const registered: Record<string, { name: string; type: string; entry: string }> = {};

  for (const [name, { uses = [], ...remote }] of Object.entries(remotes)) {
    const { origin } = await app({
      ...remote,
      federation: {
        name,
        manifest: entry === 'mf-manifest.json',
        remotes: Object.fromEntries(uses.map((used) => [used, registered[used]])),
        ...remote.federation,
      },
    });

    registered[name] = { name, type: 'module', entry: `${origin}/${entry}` };
  }

  const served = await app({
    ...host,
    federation: { name: 'host', remotes: registered, ...host.federation },
  });
  const { page, requests, waitFor } = await openAndRecord(served);

  await waitFor(() => '__result' in window);
  expect(await page.evaluate(() => (window as any).__result)).toBe(result);

  return requests;
}

export const main = (code: string) => ({
  'index.html': '<script type="module" src="/main.js"></script>',
  'main.js': `const show = (value) => { window.__result = value; };\n${code}`,
});

export const widget: App = {
  files: { ...main(''), 'widget.js': `export const value = 'widget';` },
  federation: { exposes: { './Widget': './widget.js' } },
};

export const showWidget = `import('remote/Widget').then(({ value }) => show(value));`;
export const showStaticWidget = `import { value } from 'remote/Widget'; show(value);`;

export const chainedShares = (options: object) => ({
  alpha: options,
  beta: options,
  gamma: options,
});

const singletonShares = (version: string) =>
  chainedShares({ version, singleton: true, requiredVersion: '*' });

export const sharingRemote: App = {
  fixture: 'chained-shares-remote',
  federation: { exposes: { './Widget': './exposed-module.js' }, shared: singletonShares('1.0.0') },
};

export const sharingHost = (version: string, code: string): App => ({
  fixture: 'chained-shares-remote',
  files: main(code),
  federation: { shared: singletonShares(version) },
});
