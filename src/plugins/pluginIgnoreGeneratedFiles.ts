/**
 * Keeps Vite's file watcher away from files that federation writes, such as generated types.
 * Otherwise writing them would reload the page.
 */
import type { UserConfig } from 'vite';
import { shouldIgnoreFile } from './pluginDevRemoteHmr';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import type { VitePlugin } from '../utils/viteTypes';

type ViteWatchOptions = NonNullable<NonNullable<UserConfig['server']>['watch']>;
type ViteWatchConfig = ViteWatchOptions | boolean | null | undefined;

function ignoreFederationGeneratedFiles(
  config: UserConfig,
  options: NormalizedModuleFederationOptions
): void {
  config.server ??= {};
  const watch = config.server.watch as ViteWatchConfig;

  if (watch === false || watch === null) {
    return;
  }

  const watchOptions = watch === true || watch === undefined ? {} : watch;
  config.server.watch = watchOptions;

  const federationIgnore = (file: string) => shouldIgnoreFile(file, options);
  const ignored = watchOptions.ignored;
  if (!ignored) {
    watchOptions.ignored = federationIgnore;
    return;
  }
  if (Array.isArray(ignored)) {
    ignored.push(federationIgnore);
    return;
  }
  watchOptions.ignored = [ignored, federationIgnore];
}

export default function pluginIgnoreGeneratedFiles(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  return {
    name: 'module-federation-ignore-generated-files',
    enforce: 'pre',
    apply: 'serve',
    config(config) {
      ignoreFederationGeneratedFiles(config, options);
    },
  };
}
