import { SourceMap } from 'node:module';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { buildFixture, FIXTURES } from './helpers/build';
import { findChunk } from './helpers/matchers';

describe('remote entry source map', () => {
  it('maps remote entry identifiers back to their original columns', async () => {
    const output = await buildFixture({
      mfOptions: {
        exposes: { './exposed': resolve(FIXTURES, 'basic-remote', 'exposed-module.js') },
      },
      viteConfig: { build: { sourcemap: true } },
    });
    const remoteEntry = findChunk(output, 'remoteEntry')!;
    const map = remoteEntry.map!;
    const sourceMap = new SourceMap({ ...map, sourceRoot: '' });
    let checked = 0;

    remoteEntry.code.split('\n').forEach((line, lineIndex) => {
      // Names the bundler keeps unrenamed, so the original text must match exactly.
      for (const { 0: identifier, index } of line.matchAll(
        /\b(?:exposeLoadPromises|loadExposedModule)\b/g
      )) {
        const { originalSource, originalLine, originalColumn } = sourceMap.findEntry(
          lineIndex,
          index
        ) as { originalSource: string; originalLine: number; originalColumn: number };
        const source = map.sourcesContent![map.sources.indexOf(originalSource)]!;

        expect(
          source
            .split('\n')
            [originalLine].slice(originalColumn, originalColumn + identifier.length),
          `${identifier} at ${lineIndex}:${index}`
        ).toBe(identifier);
        checked++;
      }
    });

    expect(checked).toBeGreaterThan(0);
  });
});
