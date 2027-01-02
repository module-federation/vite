/**
 * Records the requests of a built page for combinations of the options that change them.
 *
 * Each row of the table is a page, and its waterfall is in __snapshots__. requests-browser.test.ts
 * explains how to read one, and has the setups that need other code than these pages. See
 * helpers/requestCombinations.ts for how the rows are chosen. If a change is intended, update the
 * snapshots with `pnpm vitest run integration/request-combinations-browser.test.ts -u`.
 *
 * These options do not change the requests, so they have no column: `filename`, `publicPath`,
 * `shareScope`, `strictVersion`, `disableRemote`, `manifest` of the host, and `base`, `assetsDir`,
 * `manifest`, `minify`, `sourcemap` and `target` of Vite.
 *
 * A `version-first` host with `hostInitInjectLocation: 'entry'` has no row with a lazy page, because
 * the static imports of the page are `undefined` in a build.
 *
 * Bundlers split chunks differently, so this only runs with Vite 8.
 */
import { version } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  dimensions,
  findMissing,
  getTitle,
  parseRows,
  recordRow,
} from './helpers/requestCombinations';

const options = {
  ...dimensions,
  runtime: ['default', 'runtimePlugins', 'externalRuntime'],
} as const;

const rows = parseRows(
  options,
  `
  entry              | import    | strategy      | remotes | provider     | shares        | host uses shares | css          | host init | modulePreload | runtime         | chunkImportMap
  remoteEntry.js     | dynamic   | version-first | nested  | newer host   | import: false | yes              | one file     | entry     | yes           | default         | no
  remoteEntry.js     | dynamic   | loaded-first  | one     | incompatible | treeShaking   | yes              | one file     | entry     | not in remote | externalRuntime | yes
  remoteEntry.js     | dynamic   | loaded-first  | two     | newer remote | singleton     | yes              | one file     | entry     | not in remote | externalRuntime | no
  remoteEntry.js     | static    | version-first | nested  | only remote  | treeShaking   | no               | per expose   | html      | yes           | runtimePlugins  | yes
  remoteEntry.js     | static    | loaded-first  | two     | newer host   | eager         | no               | one file     | entry     | not in remote | runtimePlugins  | no
  remoteEntry.js     | static    | loaded-first  | two     | incompatible | import: false | no               | manual       | html      | not in host   | default         | no
  remoteEntry.js     | lazy page | version-first | one     | no shares    | -             | -                | one file     | html      | not in remote | externalRuntime | no
  remoteEntry.js     | lazy page | loaded-first  | nested  | only remote  | not singleton | no               | bundleAllCSS | html      | yes           | externalRuntime | yes
  remoteEntry.js     | lazy page | loaded-first  | nested  | incompatible | eager         | yes              | bundleAllCSS | entry     | yes           | externalRuntime | no
  mf-manifest.json   | dynamic   | version-first | two     | incompatible | not singleton | yes              | one file     | html      | not in remote | runtimePlugins  | yes
  mf-manifest.json   | dynamic   | loaded-first  | two     | only remote  | eager         | no               | per expose   | html      | not in remote | default         | yes
  mf-manifest.json   | static    | version-first | one     | newer remote | not singleton | yes              | per expose   | entry     | yes           | externalRuntime | yes
  mf-manifest.json   | static    | loaded-first  | two     | newer host   | singleton     | no               | bundleAllCSS | html      | not in remote | externalRuntime | yes
  mf-manifest.json   | static    | loaded-first  | nested  | no shares    | -             | -                | manual       | entry     | not in host   | runtimePlugins  | yes
  mf-manifest.json   | lazy page | version-first | nested  | newer remote | import: false | no               | bundleAllCSS | html      | not in host   | runtimePlugins  | yes
  mf-manifest.json   | lazy page | loaded-first  | two     | newer remote | treeShaking   | yes              | manual       | entry     | not in remote | default         | no
  remoteEntry.var.js | dynamic   | version-first | one     | newer remote | eager         | yes              | manual       | html      | not in host   | externalRuntime | yes
  remoteEntry.var.js | dynamic   | loaded-first  | two     | no shares    | -             | -                | bundleAllCSS | entry     | yes           | default         | yes
  remoteEntry.var.js | static    | version-first | one     | newer host   | import: false | no               | per expose   | html      | not in remote | externalRuntime | no
  remoteEntry.var.js | static    | version-first | nested  | newer host   | singleton     | yes              | manual       | entry     | yes           | runtimePlugins  | yes
  remoteEntry.var.js | static    | loaded-first  | one     | only remote  | singleton     | no               | one file     | entry     | not in host   | default         | no
  remoteEntry.var.js | lazy page | version-first | one     | newer host   | treeShaking   | yes              | bundleAllCSS | html      | not in host   | externalRuntime | yes
  remoteEntry.var.js | lazy page | version-first | nested  | newer host   | not singleton | yes              | per expose   | html      | not in host   | externalRuntime | no
  remoteEntry.var.js | lazy page | loaded-first  | one     | incompatible | singleton     | no               | per expose   | html      | not in host   | runtimePlugins  | yes
  remoteEntry.var.js | lazy page | loaded-first  | one     | incompatible | not singleton | no               | per expose   | entry     | not in host   | runtimePlugins  | no
  remoteEntry.var.js | lazy page | loaded-first  | two     | no shares    | -             | -                | per expose   | html      | yes           | externalRuntime | yes
  remoteEntry.var.js | lazy page | loaded-first  | nested  | only remote  | not singleton | no               | manual       | entry     | not in remote | default         | no
  `
);

it('the rows contain every pair of values', () => {
  expect(findMissing(options, rows)).toEqual([]);
});

describe.runIf(Number.parseInt(version) >= 8)('requests of a build with', () => {
  it.each(rows.map((row) => [getTitle(row), row] as const))('%s', async (_, row) => {
    expect(await recordRow(row, 'app')).toMatchSnapshot();
  });
});
