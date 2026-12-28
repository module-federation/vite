/**
 * Counts the requests and round trips to load a remote for each combination of its entry, the import
 * type and the share strategy.
 *
 * Fewer are an improvement, more make the page slower. requests-browser.test.ts shows the requests
 * themselves. If a change is intended, update the counts with
 * `pnpm vitest run integration/request-combinations-browser.test.ts -u`.
 *
 * Bundlers split chunks differently, so this only runs with Vite 8.
 */
import { version } from 'vite';
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { countRequests } from './helpers/requests';
import {
  main,
  recordPageLoad,
  sharingHost,
  sharingRemote,
  showStaticWidget,
  showWidget,
  widget,
  type App,
} from './helpers/recordPageLoad';

const entries = ['remoteEntry.js', 'mf-manifest.json'] as const;
const imports = { dynamic: showWidget, static: showStaticWidget };
const strategies = ['version-first', 'loaded-first'] as const;

async function countAll(remote: App, createHost: (code: string) => App, result: string) {
  const test = createFederationTest();
  const lines: string[] = [];

  for (const entry of entries) {
    for (const [importType, code] of Object.entries(imports)) {
      for (const shareStrategy of strategies) {
        const withStrategy = (app: App): App => ({
          ...app,
          federation: { ...app.federation, shareStrategy },
        });

        const remotes = { remote: withStrategy(remote) };
        const host = withStrategy(createHost(code));
        const requests = await recordPageLoad({ entry, remotes, host, result }, test);

        lines.push(`${entry}, ${importType}, ${shareStrategy}: ${countRequests(requests)}`);
      }
    }
  }

  return lines.join('\n');
}

describe.runIf(Number.parseInt(version) >= 8)('number of requests for', { timeout: 90_000 }, () => {
  it('a remote without shares', async () => {
    const counts = await countAll(widget, (code) => ({ files: main(code) }), 'widget');

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 10 requests in 4 round trips
      remoteEntry.js, dynamic, loaded-first: 10 requests in 5 round trips
      remoteEntry.js, static, version-first: 10 requests in 4 round trips
      remoteEntry.js, static, loaded-first: 10 requests in 4 round trips
      mf-manifest.json, dynamic, version-first: 11 requests in 4 round trips
      mf-manifest.json, dynamic, loaded-first: 11 requests in 4 round trips
      mf-manifest.json, static, version-first: 11 requests in 3 round trips
      mf-manifest.json, static, loaded-first: 11 requests in 3 round trips"
    `);
  });

  it('a remote that uses newer shares of the host', async () => {
    const counts = await countAll(
      sharingRemote,
      (code) => sharingHost('1.1.0', code),
      'alpha beta gamma'
    );

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 16 requests in 5 round trips
      remoteEntry.js, dynamic, loaded-first: 15 requests in 6 round trips
      remoteEntry.js, static, version-first: 16 requests in 5 round trips
      remoteEntry.js, static, loaded-first: 15 requests in 5 round trips
      mf-manifest.json, dynamic, version-first: 17 requests in 5 round trips
      mf-manifest.json, dynamic, loaded-first: 16 requests in 5 round trips
      mf-manifest.json, static, version-first: 17 requests in 4 round trips
      mf-manifest.json, static, loaded-first: 16 requests in 4 round trips"
    `);
  });

  it('a remote that provides newer shares than the host', async () => {
    const counts = await countAll(
      sharingRemote,
      (code) => sharingHost('0.9.0', code),
      'alpha beta gamma'
    );

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 15 requests in 5 round trips
      remoteEntry.js, dynamic, loaded-first: 15 requests in 6 round trips
      remoteEntry.js, static, version-first: 15 requests in 5 round trips
      remoteEntry.js, static, loaded-first: 15 requests in 5 round trips
      mf-manifest.json, dynamic, version-first: 16 requests in 5 round trips
      mf-manifest.json, dynamic, loaded-first: 16 requests in 5 round trips
      mf-manifest.json, static, version-first: 16 requests in 4 round trips
      mf-manifest.json, static, loaded-first: 16 requests in 4 round trips"
    `);
  });
});
