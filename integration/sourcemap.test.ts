import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { SourceMap } from 'node:module';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { Rollup } from 'vite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { buildFixture, FIXTURES } from './helpers/build';
import { findChunk } from './helpers/matchers';

// Checks only names the bundler keeps unrenamed, so the original text must match exactly.
function expectNamesToMapBack(
  code: string,
  map: NonNullable<Rollup.OutputChunk['map']>,
  names: RegExp
) {
  const sourceMap = new SourceMap({
    ...map,
    sources: map.sources.map((source) => source ?? ''),
    sourceRoot: '',
  });
  let checked = 0;

  code.split('\n').forEach((line, lineIndex) => {
    for (const { 0: name, index } of line.matchAll(names)) {
      const entry = sourceMap.findEntry(lineIndex, index);
      if (!('originalSource' in entry))
        throw new Error(`${name} at ${lineIndex}:${index} has no mapping`);
      const { originalSource, originalLine, originalColumn } = entry;
      const source = map.sourcesContent![map.sources.indexOf(originalSource)]!;

      expect(
        source.split('\n')[originalLine].slice(originalColumn, originalColumn + name.length),
        `${name} at ${lineIndex}:${index}`
      ).toBe(name);
      checked++;
    }
  });

  expect(checked).toBeGreaterThan(0);
}

describe('source maps', () => {
  it('maps remote entry identifiers back to their original columns', async () => {
    const output = await buildFixture({
      mfOptions: {
        exposes: { './exposed': resolve(FIXTURES, 'basic-remote', 'exposed-module.js') },
      },
      viteConfig: { build: { sourcemap: true } },
    });
    const remoteEntry = findChunk(output, 'remoteEntry')!;

    expectNamesToMapBack(
      remoteEntry.code,
      remoteEntry.map!,
      /\b(?:exposeLoadPromises|loadExposedModule)\b/g
    );
  });

  it('maps the written, minified remote entry with a relative base back to its source', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'mf-sourcemap-'));
    onTestFinished(() => rmSync(outDir, { recursive: true, force: true }));
    await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        exposes: { './shared': resolve(FIXTURES, 'shared-remote', 'exposed-module.js') },
        shared: { 'mock-shared-dep': {} },
      },
      viteConfig: {
        base: './',
        build: { sourcemap: true, minify: true, write: true, outDir, emptyOutDir: true },
      },
    });
    const file = join(outDir, 'remoteEntry.js');

    expectNamesToMapBack(
      readFileSync(file, 'utf8'),
      JSON.parse(readFileSync(`${file}.map`, 'utf8')),
      /__mf_remote_dependency_pending|providerInit/g
    );
  });
});
