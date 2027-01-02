/**
 * Records the requests of a page in dev for combinations of the options that change them.
 *
 * Each row of the table is a page, and its waterfall is in __snapshots__. requests-browser.test.ts
 * explains how to read one, and has the setups that need other code than these pages. See
 * helpers/requestCombinations.ts for how the rows are chosen. If a change is intended, update the
 * snapshots with `pnpm vitest run integration/request-combinations-dev-browser.test.ts -u`.
 *
 * Only builds have chunks and preloads, so the options for those have no column here. In dev,
 * `import: false` and `treeShaking` do not change the requests either. `externalRuntime` does, but
 * Vite reloads the page once when it finds the runtime, which has no single waterfall.
 *
 * A `version-first` host with shares only has rows with a static import: depending on the timing, the
 * dev server preloads the remotes of a dynamic import or a lazy page before the entry, or not.
 *
 * Like the other request tests, this only runs with Vite 8.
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

const { css, modulePreload, chunkImportMap, ...devDimensions } = dimensions;

const options = {
  ...devDimensions,
  shares: ['singleton', 'not singleton', 'eager', '-'],
  runtime: ['default', 'runtimePlugins', 'dts'],
} as const;

const rows = parseRows(
  options,
  `
  entry              | import    | strategy      | remotes | provider     | shares        | host uses shares | host init | runtime
  remoteEntry.js     | dynamic   | version-first | two     | only remote  | eager         | no               | html      | runtimePlugins
  remoteEntry.js     | dynamic   | loaded-first  | nested  | newer remote | not singleton | yes              | html      | default
  remoteEntry.js     | static    | version-first | one     | incompatible | singleton     | yes              | html      | default
  remoteEntry.js     | static    | loaded-first  | two     | incompatible | not singleton | no               | entry     | dts
  remoteEntry.js     | lazy page | version-first | nested  | no shares    | -             | -                | entry     | default
  remoteEntry.js     | lazy page | loaded-first  | two     | newer host   | eager         | no               | entry     | default
  mf-manifest.json   | dynamic   | version-first | one     | no shares    | -             | -                | entry     | dts
  mf-manifest.json   | dynamic   | loaded-first  | two     | newer remote | singleton     | yes              | entry     | default
  mf-manifest.json   | static    | version-first | two     | newer host   | singleton     | no               | entry     | runtimePlugins
  mf-manifest.json   | static    | loaded-first  | one     | only remote  | not singleton | no               | entry     | runtimePlugins
  mf-manifest.json   | lazy page | version-first | one     | only remote  | not singleton | no               | entry     | dts
  mf-manifest.json   | lazy page | loaded-first  | one     | newer host   | eager         | yes              | html      | runtimePlugins
  mf-manifest.json   | lazy page | loaded-first  | nested  | incompatible | eager         | yes              | entry     | runtimePlugins
  remoteEntry.var.js | dynamic   | version-first | nested  | only remote  | singleton     | no               | html      | default
  remoteEntry.var.js | dynamic   | loaded-first  | nested  | newer host   | not singleton | yes              | html      | dts
  remoteEntry.var.js | dynamic   | loaded-first  | nested  | incompatible | eager         | no               | entry     | dts
  remoteEntry.var.js | static    | version-first | nested  | newer remote | eager         | yes              | entry     | runtimePlugins
  remoteEntry.var.js | static    | loaded-first  | two     | no shares    | -             | -                | html      | runtimePlugins
  remoteEntry.var.js | lazy page | version-first | one     | no shares    | -             | -                | html      | dts
  remoteEntry.var.js | lazy page | loaded-first  | one     | newer remote | singleton     | no               | html      | dts
  `
);

it('the rows contain every pair of values', () => {
  expect(findMissing(options, rows)).toEqual([]);
});

describe.runIf(Number.parseInt(version) >= 8)('requests in dev with', () => {
  it.each(rows.map((row) => [getTitle(row), row] as const))('%s', async (_, row) => {
    expect(await recordRow(row, 'devApp')).toMatchSnapshot();
  });
});
