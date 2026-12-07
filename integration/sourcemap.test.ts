import { SourceMap, type SourceMapPayload } from 'node:module';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { buildFixture, FIXTURES } from './helpers/build';
import { findChunk } from './helpers/matchers';

// Checks only names the bundler keeps unrenamed, so the original text must match exactly.
function expectNamesToMapBack(code: string, map: SourceMapPayload, names: RegExp) {
  const sourceMap = new SourceMap({ ...map, sourceRoot: '' });
  let checked = 0;

  code.split('\n').forEach((line, lineIndex) => {
    for (const { 0: name, index } of line.matchAll(names)) {
      const { originalSource, originalLine, originalColumn } = sourceMap.findEntry(
        lineIndex,
        index
      ) as { originalSource?: string; originalLine: number; originalColumn: number };
      expect(originalSource, `${name} at ${lineIndex}:${index} has no mapping`).toBeDefined();
      const source = map.sourcesContent![map.sources.indexOf(originalSource!)]!;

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
      remoteEntry.map as SourceMapPayload,
      /\b(?:exposeLoadPromises|loadExposedModule)\b/g
    );
  });
});
