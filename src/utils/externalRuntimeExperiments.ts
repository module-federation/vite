/**
 * Adds the runtime plugin that `experiments.provideExternalRuntime` needs.
 */
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { normalizePathForImport } from './buildPaths';
import type { NormalizedModuleFederationOptions } from './normalizeModuleFederationOptions';
import { resolveImportPath } from './packageUtils';
import { getRuntimePluginSpecifier, type RuntimePluginEntry } from './runtimePluginSpecifier';

const INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN =
  '@module-federation/vite/injectExternalRuntimeCorePlugin';

function isInjectExternalRuntimeCorePlugin(specifier: string): boolean {
  return (
    specifier === INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN ||
    specifier.includes('injectExternalRuntimeCorePlugin') ||
    // Still recognize the official package if a consumer adds it manually.
    specifier.includes('inject-external-runtime-core-plugin')
  );
}

function hasInjectExternalRuntimeCorePlugin(runtimePlugins: RuntimePluginEntry[]): boolean {
  return runtimePlugins.some((plugin) =>
    isInjectExternalRuntimeCorePlugin(getRuntimePluginSpecifier(plugin))
  );
}

function resolveInjectExternalRuntimeCorePlugin(): string {
  try {
    return normalizePathForImport(resolveImportPath(INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN));
  } catch {
    // Dev/test before `lib/` exists: resolve the source/companion file beside this module.
    for (const rel of [
      './utils/injectExternalRuntimeCorePlugin.js',
      './injectExternalRuntimeCorePlugin.ts',
    ]) {
      const candidate = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(candidate)) return normalizePathForImport(candidate);
    }
    return INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN;
  }
}

export function applyExternalRuntimeExperiments(options: NormalizedModuleFederationOptions): void {
  const { experiments } = options;
  if (experiments.provideExternalRuntime) {
    if (!hasInjectExternalRuntimeCorePlugin(options.runtimePlugins)) {
      options.runtimePlugins = options.runtimePlugins.concat(
        resolveInjectExternalRuntimeCorePlugin()
      );
    }
  }
}
