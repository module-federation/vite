/**
 * Restores the file name patterns of the user config (`entryFileNames` and similar).
 *
 * Vite 8 overwrites them when it builds several environments with `buildApp`.
 */
import type { Rolldown, ViteBuilder } from 'vite';
import type { Vite8OutputOptions, VitePlugin } from '../utils/viteTypes';

type OutputNameOptions = Pick<
  Vite8OutputOptions,
  'entryFileNames' | 'chunkFileNames' | 'assetFileNames'
>;
type EnvironmentWithRolldownOptions = ViteBuilder['environments'][string] & {
  getRolldownOptions?: () => Rolldown.RolldownOptions | Promise<Rolldown.RolldownOptions>;
};

export default function pluginRestoreOutputNames(): VitePlugin {
  let desiredRolldownOutput: OutputNameOptions[] | undefined;
  const snapshotRolldownOutput = (output: Vite8OutputOptions): OutputNameOptions => ({
    entryFileNames: output.entryFileNames,
    chunkFileNames: output.chunkFileNames,
    assetFileNames: output.assetFileNames,
  });

  return {
    name: 'module-federation-restore-output-names',
    enforce: 'pre',
    apply: 'build',
    config(config) {
      desiredRolldownOutput = [config.build?.rolldownOptions?.output ?? {}]
        .flat()
        .map(snapshotRolldownOutput);
    },
    async buildApp(builder) {
      const desiredOutput = desiredRolldownOutput;
      if (!desiredOutput) return;

      const applyRolldownOutput = (
        output: Vite8OutputOptions | undefined,
        restoredOutput: OutputNameOptions | undefined
      ) => {
        if (!output || !restoredOutput) return;
        if (restoredOutput.entryFileNames !== undefined) {
          output.entryFileNames = restoredOutput.entryFileNames;
        }
        if (restoredOutput.chunkFileNames !== undefined) {
          output.chunkFileNames = restoredOutput.chunkFileNames;
        }
        if (restoredOutput.assetFileNames !== undefined) {
          output.assetFileNames = restoredOutput.assetFileNames;
        }
      };

      const environments: EnvironmentWithRolldownOptions[] = Object.values(builder.environments);
      for (const environment of environments) {
        const getRolldownOptions = environment.getRolldownOptions;
        if (typeof getRolldownOptions !== 'function') continue;

        environment.getRolldownOptions = async () => {
          const rolldownOptions = await getRolldownOptions.call(environment);
          if (Array.isArray(rolldownOptions.output)) {
            rolldownOptions.output.forEach((output, index) => {
              applyRolldownOutput(output, desiredOutput[index]);
            });
          } else {
            rolldownOptions.output ||= {};
            applyRolldownOutput(rolldownOptions.output, desiredOutput[0]);
          }
          return rolldownOptions;
        };
      }
    },
  };
}
