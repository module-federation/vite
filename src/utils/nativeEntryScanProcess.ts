import { type EntryScanOptions, scanEntryImports } from './nativeEntryScan';

process.once('message', async (options: EntryScanOptions) => {
  const result = await scanEntryImports(options);

  process.send?.(result, () => process.disconnect?.());
});
