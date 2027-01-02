/**
 * Counts the requests and round trips of a page in bundled dev.
 *
 * The matrix (helpers/requestCombinations.ts) does not run in bundled dev. Bundled dev makes other
 * chunks than a build, and users do not download them. Thus, these tests record only the counts for
 * each combination of the entry, the import and the share strategy. One inline snapshot has one
 * line for each combination, so that you can compare the combinations.
 */
import { describe, expect, it } from 'vitest';
import { countCombinations, sharingHost, sharingRemote, widget } from './helpers/recordPageLoad';

describe('number of requests in bundled dev for', { timeout: 90_000 }, () => {
  it('a remote without shares', async () => {
    const counts = await countCombinations(widget, (files) => ({ files }), 'widget');

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 15 requests in 6 round trips
      remoteEntry.js, dynamic, loaded-first: 15 requests in 7 round trips
      remoteEntry.js, static, version-first: 15 requests in 6 round trips
      remoteEntry.js, static, loaded-first: 15 requests in 6 round trips
      mf-manifest.json, dynamic, version-first: 16 requests in 7 round trips
      mf-manifest.json, dynamic, loaded-first: 16 requests in 7 round trips
      mf-manifest.json, static, version-first: 16 requests in 6 round trips
      mf-manifest.json, static, loaded-first: 16 requests in 6 round trips
      remoteEntry.var.js, dynamic, version-first: 16 requests in 8 round trips
      remoteEntry.var.js, dynamic, loaded-first: 16 requests in 8 round trips
      remoteEntry.var.js, static, version-first: 16 requests in 8 round trips
      remoteEntry.var.js, static, loaded-first: 16 requests in 8 round trips"
    `);
  });

  it('a remote that uses newer shares of the host', async () => {
    const counts = await countCombinations(
      sharingRemote,
      (files) => sharingHost('1.1.0', files),
      'alpha beta gamma'
    );

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 21 requests in 7 round trips
      remoteEntry.js, dynamic, loaded-first: 20 requests in 8 round trips
      remoteEntry.js, static, version-first: 21 requests in 7 round trips
      remoteEntry.js, static, loaded-first: 20 requests in 7 round trips
      mf-manifest.json, dynamic, version-first: 22 requests in 8 round trips
      mf-manifest.json, dynamic, loaded-first: 21 requests in 8 round trips
      mf-manifest.json, static, version-first: 22 requests in 7 round trips
      mf-manifest.json, static, loaded-first: 21 requests in 7 round trips
      remoteEntry.var.js, dynamic, version-first: 22 requests in 9 round trips
      remoteEntry.var.js, dynamic, loaded-first: 21 requests in 9 round trips
      remoteEntry.var.js, static, version-first: 22 requests in 9 round trips
      remoteEntry.var.js, static, loaded-first: 21 requests in 9 round trips"
    `);
  });

  it('a remote that provides newer shares than the host', async () => {
    const counts = await countCombinations(
      sharingRemote,
      (files) => sharingHost('0.9.0', files),
      'alpha beta gamma'
    );

    expect(counts).toMatchInlineSnapshot(`
      "remoteEntry.js, dynamic, version-first: 20 requests in 7 round trips
      remoteEntry.js, dynamic, loaded-first: 20 requests in 8 round trips
      remoteEntry.js, static, version-first: 20 requests in 7 round trips
      remoteEntry.js, static, loaded-first: 20 requests in 7 round trips
      mf-manifest.json, dynamic, version-first: 21 requests in 8 round trips
      mf-manifest.json, dynamic, loaded-first: 21 requests in 8 round trips
      mf-manifest.json, static, version-first: 21 requests in 7 round trips
      mf-manifest.json, static, loaded-first: 21 requests in 7 round trips
      remoteEntry.var.js, dynamic, version-first: 21 requests in 9 round trips
      remoteEntry.var.js, dynamic, loaded-first: 21 requests in 9 round trips
      remoteEntry.var.js, static, version-first: 21 requests in 9 round trips
      remoteEntry.var.js, static, loaded-first: 21 requests in 9 round trips"
    `);
  });
});
