import type { Rollup } from 'vite';

export const isRollupChunk = (
  output: Rollup.RollupOutput['output'][number]
): output is Rollup.OutputChunk => output.type === 'chunk';

export const isRollupAsset = (
  output: Rollup.RollupOutput['output'][number]
): output is Rollup.OutputAsset => output.type === 'asset';
