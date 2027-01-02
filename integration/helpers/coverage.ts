/**
 * Adds the parts of `src` that run inside the apps of a test to the coverage report of Vitest.
 *
 * Vitest only instruments the modules that its workers import. The SSR entry loader is bundled into
 * the server of an app instead. `instrumentSource()` instruments it there, with the same locations
 * and counters as Vitest. Servers that run in another process return their counters, which
 * `addCoverage()` adds to those of the worker.
 */
import path from 'node:path';
import * as vite from 'vite';

type Count = number | number[];
type FileCoverage = Record<'s' | 'f' | 'b', Record<string, Count>>;
export type Coverage = Record<string, FileCoverage>;

const SOURCE = path.resolve(import.meta.dirname, '../../src') + path.sep;
const COVERAGE = '__VITEST_COVERAGE__';

const getCoverage = (): Coverage | undefined => Reflect.get(globalThis, COVERAGE);

// Vite 5-7 compatibility: these versions compile TypeScript with esbuild.
const compile: typeof vite.transformWithOxc =
  Reflect.get(vite, 'transformWithOxc') ?? Reflect.get(vite, 'transformWithEsbuild');

export function instrumentSource(): vite.Plugin {
  return {
    name: 'instrument-source',
    enforce: 'pre',
    apply: () => getCoverage() !== undefined,
    async transform(source, id) {
      const [file] = id.split('?');
      if (!file.startsWith(SOURCE)) return;

      const { createInstrumenter } = await import('istanbul-lib-instrument');

      const instrumenter = createInstrumenter({
        compact: false,
        coverageGlobalScope: 'globalThis',
        coverageGlobalScopeFunc: false,
        coverageVariable: COVERAGE,
        esModules: true,
        produceSourceMap: true,
      });

      const { code, map } = await compile(source, file);

      return {
        code: instrumenter.instrumentSync(code, file, map as never),
        map: instrumenter.lastSourceMap() as never,
      };
    },
  };
}

const sum = (a: Count, b: Count): Count =>
  Array.isArray(a) ? a.map((count, i) => count + (b as number[])[i]) : a + (b as number);

export function addCoverage(coverage: Coverage | undefined) {
  const total = getCoverage();
  if (!total) return;

  for (const [file, counters] of Object.entries(coverage ?? {})) {
    if (!total[file]) total[file] = counters;
    else
      for (const type of ['s', 'f', 'b'] as const)
        for (const [id, count] of Object.entries(counters[type]))
          total[file][type][id] = sum(total[file][type][id], count);
  }
}
