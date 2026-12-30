/**
 * Adds the runtime plugin that lets a server load remotes (`ssrEntryLoader`).
 *
 * It resolves the shared packages from the project, so that remotes use the same copies as the
 * host.
 */
import { createRequire } from 'module';
import * as path from 'node:path';
import { pathToFileURL } from 'url';
import { version as viteVersion } from 'vite';
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { resolveImportPath } from '../utils/packageUtils';
import {
  getSsrCapabilities,
  isSsrConfig,
  SSR_ENTRY_LOADER_SPECIFIER,
} from '../utils/ssrCapabilities';
import { getRuntimePluginSpecifier } from '../utils/runtimePluginSpecifier';
import { removeTrailingSlash } from '../utils/pathNormalization';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginSsrEntryLoader(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  return {
    name: 'module-federation-ssr-entry-loader',
    enforce: 'pre',
    configResolved(config) {
      const viteMajor = parseInt(viteVersion, 10);
      const ssrCapabilities = getSsrCapabilities(
        viteMajor,
        config.command,
        hasRemotes(options),
        isSsrConfig(config)
      );
      if (!ssrCapabilities.injectSsrEntryLoader) return;

      const alreadyInjected = options.runtimePlugins.some(
        (p) => getRuntimePluginSpecifier(p) === SSR_ENTRY_LOADER_SPECIFIER
      );
      if (alreadyInjected) return;

      const projectRequire = createRequire(pathToFileURL(path.join(config.root, 'package.json')));
      const sharedKeys = Object.keys(options.shared);
      const commonSharedPkgs = [
        'react',
        'react-dom',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react/compiler-runtime',
        '@module-federation/runtime',
        '@module-federation/runtime-core',
        '@module-federation/sdk',
      ];
      const resolvedShared: Record<string, string> = {};
      for (const pkg of [...commonSharedPkgs, ...sharedKeys]) {
        // A trailing slash declares a wildcard shared package. Resolve its
        // package root here; concrete subpaths are resolved by the SSR loader
        // when the remote requests them.
        const resolutionSpecifier = removeTrailingSlash(pkg);
        try {
          resolvedShared[pkg] = projectRequire.resolve(resolutionSpecifier);
        } catch {
          try {
            resolvedShared[pkg] = resolveImportPath(resolutionSpecifier);
          } catch {
            // Not installed at either location — ssrEntryLoader falls back to
            // runtime resolution from the host app.
          }
        }
      }

      // Only inject when the built subpath export exists. Integration tests
      // run against src/ before a build, so the lib/ export won't be present.
      // Users can still inject manually via runtimePlugins in that case.
      const ssrEntryLoaderSpecifier = SSR_ENTRY_LOADER_SPECIFIER;
      try {
        resolveImportPath(ssrEntryLoaderSpecifier);
        options.runtimePlugins.push([
          ssrEntryLoaderSpecifier,
          {
            resolvedShared,
            // Build-time paths go stale once the server output moves.
            ...(config.command === 'build' && { rebaseSharedAtRuntime: true }),
            ...options.ssrEntryLoader,
          },
        ]);
      } catch {
        // lib/ not built yet — skip silently
      }
    },
  };
}
