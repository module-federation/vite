/**
 * Makes the configured federation runtime available: every import of `@module-federation/runtime`
 * resolves to `implementation`, and Vite pre-bundles it together with the runtime plugins.
 *
 * `_options` exposes the normalized options to other tools and to the local remotes of a host.
 */
import type { UserConfig } from 'vite';
import {
  hasShared,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { SSR_ONLY_RUNTIME_PLUGINS } from '../utils/ssrCapabilities';
import { getRuntimePluginSpecifier } from '../utils/runtimePluginSpecifier';
import type { VitePlugin } from '../utils/viteTypes';
import type { EntryAlias } from '../utils/entryScan';
import { getRuntimeHelpersImplementation } from '../utils/runtimeHelpers';

function appendResolveAlias(config: UserConfig, alias: EntryAlias): void {
  const resolve = (config.resolve ??= {});
  const existingAlias = resolve.alias;
  if (!existingAlias) {
    resolve.alias = [alias];
    return;
  }
  if (Array.isArray(existingAlias)) {
    existingAlias.push(alias);
    return;
  }
  resolve.alias = [
    ...Object.entries(existingAlias).map(([find, replacement]) => ({ find, replacement })),
    alias,
  ];
}

export default function pluginFederationRuntime(
  options: NormalizedModuleFederationOptions
): VitePlugin & { _options: NormalizedModuleFederationOptions } {
  return {
    name: 'module-federation-vite',
    enforce: 'post',
    // used to expose plugin options: https://github.com/rolldown/rolldown/discussions/2577#discussioncomment-11137593
    _options: options,
    config(config) {
      const needsRuntimeHelpers = hasShared(options);

      if (needsRuntimeHelpers) {
        appendResolveAlias(config, {
          find: /^@module-federation\/runtime\/helpers$/,
          replacement: getRuntimeHelpersImplementation(options.implementation),
        });
      }

      appendResolveAlias(config, {
        find: /^@module-federation\/runtime$/,
        replacement: options.implementation,
      });
      config.build ||= {};
      config.build.commonjsOptions ||= {};
      config.build.commonjsOptions.strictRequires ??= 'auto';
      config.optimizeDeps ||= {};
      config.optimizeDeps.include ||= [];
      config.optimizeDeps.include.push('@module-federation/runtime');
      if (needsRuntimeHelpers) {
        config.optimizeDeps.include.push('@module-federation/runtime/helpers');
      }

      // Add all runtime plugins to optimizeDeps to prevent 504 re-optimization.
      // SSR-only plugins import Node modules — exclude them from browser optimisation.
      options.runtimePlugins.forEach((p) => {
        const pluginPath = getRuntimePluginSpecifier(p);
        if (SSR_ONLY_RUNTIME_PLUGINS.has(pluginPath)) return;
        // Only add bare imports to optimizeDeps
        if (
          pluginPath &&
          !pluginPath.startsWith('.') &&
          !pluginPath.startsWith('/') &&
          !pluginPath.startsWith('\0') &&
          !pluginPath.startsWith('virtual:')
        ) {
          // The type hints plugin is a transitive dependency: the nested form resolves it
          // through this package and still matches the bare runtime import (#1640).
          config.optimizeDeps!.include!.push(
            pluginPath === '@module-federation/dts-plugin/dynamic-remote-type-hints-plugin'
              ? `@module-federation/vite > ${pluginPath}`
              : pluginPath
          );
        }
      });
    },
  };
}
