/**
 * Sets the build-time constants of the federation runtime: the target (`ENV_TARGET`) and the
 * features that are switched off, so that the bundler can remove their code. Server environments
 * get their own values.
 */
import { mfWarn } from '../utils/logger';
import type {
  ModuleFederationOptions,
  NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { hasPackageDependency } from '../utils/packageUtils';
import {
  applyRuntimeCapabilityDefines,
  getRuntimeCapabilityConfigurationWarnings,
  type DefineConfig,
} from '../utils/runtimeCapabilityOptimization';
import { isServerEnvironment } from '../utils/ssrCapabilities';
import type { VitePlugin } from '../utils/viteTypes';

type RuntimeDefineContext = {
  target: NonNullable<ModuleFederationOptions['target']>;
  isAstro: boolean;
  defaultDisableSnapshot?: boolean;
};

function applyBuildTimeRuntimeDefines(
  define: DefineConfig,
  options: NormalizedModuleFederationOptions,
  { target, isAstro, defaultDisableSnapshot }: RuntimeDefineContext
): void {
  const envTargetDefineValue = !options.target && isAstro ? 'undefined' : JSON.stringify(target);

  if (!('ENV_TARGET' in define)) {
    define.ENV_TARGET = envTargetDefineValue;
  }
  applyRuntimeCapabilityDefines(define, options, {
    defaultDisableSnapshot,
    onConflict: mfWarn,
  });

  if (options.target && define.ENV_TARGET !== JSON.stringify(options.target)) {
    mfWarn(
      `ENV_TARGET define (${define.ENV_TARGET}) differs from target option ("${options.target}"). ENV_TARGET will not be overridden.`
    );
  }
}

export default function pluginRuntimeDefines(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  // ENV_TARGET written by config() when the user did not set one. Vite merges the
  // root define into every environment before configEnvironment runs, so server
  // environments inherit it and must not mistake it for a user value (#1401).
  let inheritedEnvTarget: string | undefined;
  const emittedRuntimeCapabilityWarnings = new Set<string>();

  return {
    name: 'module-federation-runtime-defines',
    enforce: 'post',
    config(config) {
      const isAstro = hasPackageDependency('astro');
      // Resolve target: explicit option > SSR detection > 'web'
      // (Environment API server/ssr targets are set in configEnvironment.)
      const resolvedTarget = options.target ?? (config.build?.ssr ? 'node' : 'web');

      if (!config.define) config.define = {};
      const userSetEnvTarget = 'ENV_TARGET' in config.define;
      applyBuildTimeRuntimeDefines(config.define, options, {
        target: resolvedTarget,
        isAstro,
        defaultDisableSnapshot: resolvedTarget === 'node' ? true : undefined,
      });
      inheritedEnvTarget = userSetEnvTarget ? undefined : config.define.ENV_TARGET;

      for (const warning of getRuntimeCapabilityConfigurationWarnings(options)) {
        if (emittedRuntimeCapabilityWarnings.has(warning)) continue;
        emittedRuntimeCapabilityWarnings.add(warning);
        mfWarn(warning);
      }
    },
    configEnvironment(name, config) {
      // Client graphs keep ENV_TARGET from root config(); only server/ssr envs need node.
      if (!isServerEnvironment(name, config)) return;

      const isAstro = hasPackageDependency('astro');
      // Copy define per environment — Vite may reuse the same object across envs.
      config.define = { ...(config.define ?? {}) };
      if (inheritedEnvTarget !== undefined && config.define.ENV_TARGET === inheritedEnvTarget) {
        delete config.define.ENV_TARGET;
      }
      applyBuildTimeRuntimeDefines(config.define, options, {
        target: options.target ?? 'node',
        isAstro,
        defaultDisableSnapshot: true,
      });
    },
  };
}
