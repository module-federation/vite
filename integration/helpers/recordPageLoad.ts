/**
 * Records the requests that a host page sends to load its remotes, as a waterfall: which response makes
 * the page request which file.
 *
 * `recordPageLoad()` takes apps with the options of `app()` (see federation.ts). It builds and serves
 * the `remotes`, then the `host`, and opens the host. When the page shows the text `result`, it
 * returns the requests of the page. `serve: 'devApp'` starts dev servers instead of building the apps.
 * `entry` is the file through which remotes are loaded, as a script if it ends with `.var.js`. A remote
 * can load earlier remotes too: list their names in `uses`. A `local` remote runs inside the dev server
 * of the host, through `experiments.localRemotes`. Pass a `test` to record several page loads
 * in one browser. A response with an error status fails the test.
 *
 * All requests are held until the page is idle, and then their responses are delivered one by one.
 * What the page requests after a response is listed as requested `after` it, and is part of the next
 * `round` trip. A file that waits for several responses comes after the last of them. The result is the
 * same on slow and fast machines. It matches a first visit over HTTP/2: the cache is empty, and there
 * is no limit of six connections per server as with HTTP/1.1.
 *
 * `file` is the name without its hash and the generated prefix of virtual modules. `preloaded` tells
 * whether the page has a preload link for the request. `preloadedLate` tells whether the page only adds
 * one after the file has loaded. Chrome ignores such a link, but WebKit downloads the file again.
 * `unused` tells whether a script was downloaded but never ran. `formatRequests()` turns the requests
 * into a tree for a snapshot, and `countRequests()` into the first line of it.
 *
 * `widget` is a remote without shares. `sharingRemote` and `sharingHost()` share packages that import
 * each other: `gamma` imports `beta`, and `beta` imports `alpha`. `chainedShares()` configures all
 * three. Both remotes expose `./Widget`, which `showWidget` and `showStaticWidget` load.
 */
import type { Page, Route } from '@playwright/test';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import { createFederationTest } from './federation';
import type { Files } from './workspace';

type AppOptions = Parameters<Awaited<ReturnType<typeof createFederationTest>>['app']>[0];

export type PageApp = Omit<AppOptions, 'federation' | 'remotes'> & {
  federation?: Partial<AppOptions['federation']>;
};

declare global {
  interface Window {
    preloads: string[];
  }
}

interface PageLoad {
  serve?: 'app' | 'devApp';
  entry?: string;
  remotes?: Record<string, PageApp & { uses?: string[]; local?: boolean }>;
  host: PageApp;
  result: string;
}

interface RecordedRequest {
  app: string;
  url: string;
  path: string;
  file: string;
  type: string;
  status: number;
  preloaded: boolean;
  preloadedLate: boolean;
  unused: boolean;
  after?: RecordedRequest;
  round: number;
}

const getFile = (pathname: string) =>
  (path.posix.basename(pathname) || 'index.html')
    .replace(/-[\w-]{8}(?=\.(js|css)$)/, '')
    .replace(/__x00__|_?virtual_mf-?|_*mfe_internal__.*?__mf_owner__\d+/g, '');

const getName = ({ app, file }: RecordedRequest) => `${app}/${file}`;

// Files of different remotes can have the same name without the generated prefix.
const byName = (a: RecordedRequest, b: RecordedRequest) =>
  getName(a).localeCompare(getName(b)) || a.path.localeCompare(b.path);

// Links are recorded when they are added, because the runtime removes its own once they have loaded.
function recordPreloads() {
  window.preloads = [];

  new MutationObserver((records) => {
    for (const node of records.flatMap(({ addedNodes }) => [...addedNodes]))
      if (node instanceof HTMLLinkElement && /^(module)?preload$/.test(node.rel))
        window.preloads.push(node.href);
  }).observe(document, { childList: true, subtree: true });
}

async function getPreloadsWhenIdle() {
  await new Promise((resolve) => requestIdleCallback(resolve, { timeout: 1000 }));

  return window.preloads;
}

async function recordRequests(page: Page, appNames: Map<string, string>) {
  const requests: RecordedRequest[] = [];
  const held = new Map<RecordedRequest, () => Promise<void>>();
  const sentUrls = new Set<string>();
  let delivered: RecordedRequest | undefined;
  let delivering: Promise<void> | undefined;

  const isRecorded = (url: string) => requests.some((request) => request.url === url);

  async function waitUntilIdle() {
    let preloads;
    let previous;

    do {
      previous = requests.length;
      await delay(20);
      preloads = await page.evaluate(getPreloadsWhenIdle);
    } while (requests.length > previous || ![...sentUrls].every(isRecorded));

    return preloads;
  }

  async function deliverHeldResponses() {
    let preloads = await waitUntilIdle();

    while (held.size > 0) {
      const round = [...held.keys()].sort(byName);

      for (const request of round) request.preloaded = preloads.includes(request.url);

      for (const request of round) {
        const known = preloads.length;

        delivered = request;
        await held.get(request)!();
        held.delete(request);
        preloads = await waitUntilIdle();

        const added = preloads.slice(known);
        for (const loaded of requests)
          if (!loaded.preloaded && !held.has(loaded) && added.includes(loaded.url))
            loaded.preloadedLate = true;
      }
    }

    delivering = undefined;
  }

  async function hold(route: Route) {
    const url = route.request().url();
    const { origin, pathname } = new URL(url);
    const after = delivered;
    const response = await route.fetch();

    const request: RecordedRequest = {
      app: appNames.get(origin) ?? origin,
      url,
      path: pathname,
      file: getFile(pathname),
      type: route.request().resourceType(),
      status: response.status(),
      preloaded: false,
      preloadedLate: false,
      unused: false,
      after,
      round: after ? after.round + 1 : 1,
    };
    requests.push(request);

    if (request.type === 'document') {
      delivered = request;
      await route.fulfill({ response });
    } else {
      held.set(request, async () => {
        await route.fulfill({ response });
        await (await route.request().response())?.finished();
      });
      delivering ??= deliverHeldResponses();
    }
  }

  // On a slow machine, a request reaches `hold()` only after the page is idle again. Chrome tells
  // earlier that the page has sent it. The request for the favicon never reaches `hold()`.
  const devtools = await page.context().newCDPSession(page);
  devtools.on('Network.requestWillBeSent', ({ request: { url } }) => {
    if (!url.endsWith('/favicon.ico')) sentUrls.add(url);
  });
  await devtools.send('Network.enable');

  await page.addInitScript(recordPreloads);
  await page.route('**/*', hold);

  return {
    requests,
    async settled() {
      await waitUntilIdle();
      await delivering;
    },
  };
}

export async function recordPageLoad(
  { serve = 'app', entry = 'remoteEntry.js', remotes = {}, host, result }: PageLoad,
  test = createFederationTest()
) {
  const { open, localRemote, [serve]: start } = await test;
  const type = entry.endsWith('.var.js') ? 'var' : 'module';
  const served: NonNullable<AppOptions['remotes']> = {};
  const appNames = new Map<string, string>();
  const localRemotes: Record<string, string> = {};

  for (const [name, { uses = [], local = false, ...remote }] of Object.entries(remotes)) {
    const options: AppOptions = {
      ...remote,
      federation: {
        name,
        manifest: entry.endsWith('mf-manifest.json'),
        varFilename: type === 'var' ? entry : undefined,
        ...remote.federation,
      },
      remotes: Object.fromEntries(uses.map((used) => [used, served[used]])),
    };

    if (local) {
      const { root } = await localRemote(options);
      localRemotes[name] = root;
      served[name] = { origin: 'http://localhost', entry, type };
      continue;
    }

    const { origin } = await start(options);
    served[name] = { origin, entry, type };
    appNames.set(origin, name);
  }

  const servedHost = await start({
    ...host,
    federation: {
      name: 'host',
      ...host.federation,
      experiments: { localRemotes, ...host.federation?.experiments },
    },
    remotes: served,
  });
  appNames.set(servedHost.origin, 'host');

  let recorder!: Awaited<ReturnType<typeof recordRequests>>;
  const { page, waitFor } = await open(servedHost, async (page) => {
    await page.coverage.startJSCoverage();
    recorder = await recordRequests(page, appNames);
  });

  await waitFor(() => document.body.innerText);
  expect(await page.innerText('body')).toBe(result);
  await recorder.settled();

  const { requests } = recorder;
  const failed = requests.filter(({ status }) => status >= 400);
  expect(failed.map(({ status, url }) => `${status} ${url}`)).toEqual([]);

  const executed = new Set((await page.coverage.stopJSCoverage()).map(({ url }) => url));
  for (const request of requests)
    request.unused = request.type === 'script' && !executed.has(request.url);

  return requests;
}

const countRequests = (requests: RecordedRequest[]) =>
  `${requests.length} requests in ${requests.at(-1)?.round} round trips`;

export function formatRequests(requests: RecordedRequest[]) {
  const formatAfter = (parent?: RecordedRequest): string[] =>
    requests
      .filter(({ after }) => after === parent)
      .sort(byName)
      .flatMap((request) => {
        const preloaded = request.preloaded ? ' (preloaded)' : '';
        const preloadedLate = request.preloadedLate ? ' (preloaded after loading)' : '';
        const unused = request.unused ? ' (never used)' : '';
        const indent = '  '.repeat(request.round - 1);

        return [
          indent + getName(request) + preloaded + preloadedLate + unused,
          ...formatAfter(request),
        ];
      });

  return [countRequests(requests), ...formatAfter()].join('\n');
}

export const widget: PageApp = {
  files: { 'main.js': '', 'widget.js': `export const value = 'widget';` },
  federation: { exposes: { './Widget': './widget.js' } },
};

export const showWidget = `import('remote/Widget')
  .then(({ value }) => document.body.textContent = value);`;

export const showStaticWidget = `import { value } from 'remote/Widget';
  document.body.textContent = value;`;

const entries = ['remoteEntry.js', 'mf-manifest.json', 'remoteEntry.var.js'];
const imports = { dynamic: showWidget, static: showStaticWidget };
const strategies = ['version-first', 'loaded-first'] as const;

export async function countCombinations(
  remote: PageApp,
  createHost: (files: Files) => PageApp,
  result: string,
  serve?: 'devApp'
) {
  const test = createFederationTest();
  const lines: string[] = [];

  for (const entry of entries) {
    for (const [importType, code] of Object.entries(imports)) {
      for (const shareStrategy of strategies) {
        const withStrategy = (app: PageApp): PageApp => ({
          ...app,
          federation: { ...app.federation, shareStrategy },
        });

        const remotes = { remote: withStrategy(remote) };
        const host = withStrategy(createHost({ 'main.js': code }));
        const requests = await recordPageLoad({ serve, entry, remotes, host, result }, test);

        lines.push(`${entry}, ${importType}, ${shareStrategy}: ${countRequests(requests)}`);
      }
    }
  }

  return lines.join('\n');
}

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
