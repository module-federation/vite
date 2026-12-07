import { SourceMap } from 'node:module';
import { describe, expect, it } from 'vitest';
import { CodeRewriter, createSourceMap, type SourceMapLike } from '../codeRewriter';

function expectIdentifiersToMapBack(code: string, map: SourceMapLike, fromLine = 0) {
  const sourceMap = new SourceMap({ file: '', sourceRoot: '', ...map });
  const originalLines = map.sourcesContent[0].split('\n');

  code
    .split('\n')
    .slice(fromLine)
    .forEach((line, index) => {
      const lineIndex = fromLine + index;

      for (const { 0: identifier, index: column } of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
        const { originalLine, originalColumn } = sourceMap.findEntry(lineIndex, column) as {
          originalLine: number;
          originalColumn: number;
        };

        expect(
          originalLines[originalLine].slice(originalColumn, originalColumn + identifier.length),
          `${identifier} at ${lineIndex}:${column}`
        ).toBe(identifier);
      }
    });
}

describe('codeRewriter source maps', () => {
  it('maps identifiers in indented code to their own columns', () => {
    const code =
      '\n    const cache = new Map();\n    function load(key) { return cache.get(key); }\n';

    expectIdentifiersToMapBack(code, createSourceMap(code));
  });

  it('maps identifiers after a removed range to their original columns', () => {
    const original = 'import "./remoteEntry.js";const shared = {};export { shared };\n';
    const rewriter = new CodeRewriter(original);
    rewriter.overwrite(0, original.indexOf('const'), '');

    expectIdentifiersToMapBack(rewriter.toString(), rewriter.generateMap());
  });

  it('maps identifiers after inserted lines to their original columns', () => {
    const original = 'load();\n  const shared = {}; export { shared };\n';
    const rewriter = new CodeRewriter(original);
    rewriter.overwrite(0, 'load()'.length, 'await init()\nawait load()');

    expectIdentifiersToMapBack(rewriter.toString(), rewriter.generateMap(), 2);
  });
});
