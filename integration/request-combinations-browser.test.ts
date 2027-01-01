/**
 * Counts the requests and round trips to load a remote for each combination of its entry, the import
 * type and the share strategy.
 *
 * Fewer are an improvement, more make the page slower. requests-browser.test.ts shows the requests
 * themselves. If a change is intended, update the counts with
 * `pnpm vitest run integration/request-combinations-browser.test.ts -u`.
 *
 * Bundlers split chunks differently, so this only runs with Vite 8. Bundled dev splits them
 * differently too, and is not what users download.
 */
import { version } from 'vite';
import { describe, expect, it } from 'vitest';
import { bundledDev } from './helpers/federation';
import { countCombinations, sharingHost, sharingRemote, widget } from './helpers/recordPageLoad';

const isSupported = Number.parseInt(version) >= 8 && !bundledDev;

describe.runIf(isSupported)('number of requests for', { timeout: 90_000 }, () => {
  it('a remote without shares', async () => {
    const counts = await countCombinations(widget, (files) => ({ files }), 'widget');

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 9 requests in 4 round trips
      remoteEntry.js, dynamic, loaded-first: 9 requests in 5 round trips
      remoteEntry.js, static, version-first: 9 requests in 4 round trips
      remoteEntry.js, static, loaded-first: 9 requests in 4 round trips
      mf-manifest.json, dynamic, version-first: 10 requests in 4 round trips
      mf-manifest.json, dynamic, loaded-first: 10 requests in 4 round trips
      mf-manifest.json, static, version-first: 10 requests in 3 round trips
      mf-manifest.json, static, loaded-first: 10 requests in 3 round trips
      remoteEntry.var.js, dynamic, version-first: 10 requests in 6 round trips
      remoteEntry.var.js, dynamic, loaded-first: 10 requests in 6 round trips
      remoteEntry.var.js, static, version-first: 10 requests in 6 round trips
      remoteEntry.var.js, static, loaded-first: 10 requests in 6 round trips"
    `);
  });

  it('a remote that uses newer shares of the host', async () => {
    const counts = await countCombinations(
      sharingRemote,
      (files) => sharingHost('1.1.0', files),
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
      mf-manifest.json, static, loaded-first: 16 requests in 4 round trips
      remoteEntry.var.js, dynamic, version-first: 17 requests in 7 round trips
      remoteEntry.var.js, dynamic, loaded-first: 16 requests in 7 round trips
      remoteEntry.var.js, static, version-first: 17 requests in 7 round trips
      remoteEntry.var.js, static, loaded-first: 16 requests in 7 round trips"
    `);
  });

  it('a remote that uses newer shares of the host in dev', { timeout: 180_000 }, async () => {
    const counts = await countCombinations(
      sharingRemote,
      (files) => sharingHost('1.1.0', files),
      'alpha beta gamma',
      'devApp'
    );

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 32 requests in 22 round trips
      remoteEntry.js, dynamic, loaded-first: 32 requests in 26 round trips
      remoteEntry.js, static, version-first: 32 requests in 22 round trips
      remoteEntry.js, static, loaded-first: 32 requests in 21 round trips
      mf-manifest.json, dynamic, version-first: 33 requests in 27 round trips
      mf-manifest.json, dynamic, loaded-first: 33 requests in 27 round trips
      mf-manifest.json, static, version-first: 33 requests in 27 round trips
      mf-manifest.json, static, loaded-first: 33 requests in 26 round trips
      remoteEntry.var.js, dynamic, version-first: 33 requests in 28 round trips
      remoteEntry.var.js, dynamic, loaded-first: 33 requests in 27 round trips
      remoteEntry.var.js, static, version-first: 33 requests in 28 round trips
      remoteEntry.var.js, static, loaded-first: 33 requests in 27 round trips"
    `);
  });

  it('a remote that provides newer shares than the host', async () => {
    const counts = await countCombinations(
      sharingRemote,
      (files) => sharingHost('0.9.0', files),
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
      mf-manifest.json, static, loaded-first: 16 requests in 4 round trips
      remoteEntry.var.js, dynamic, version-first: 16 requests in 7 round trips
      remoteEntry.var.js, dynamic, loaded-first: 16 requests in 7 round trips
      remoteEntry.var.js, static, version-first: 16 requests in 7 round trips
      remoteEntry.var.js, static, loaded-first: 16 requests in 7 round trips"
    `);
  });
});
