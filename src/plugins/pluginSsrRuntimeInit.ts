/**
 * Register the SSR host before application evaluation, without preloading remotes.
 */
import { version as viteVersion } from 'vite';
import { isGraphBundled } from '../virtualModules/targetEnvironment';
import { findModuleImportSources } from '../utils/htmlEntryUtils';
import { markNotCacheable } from '../utils/persistentCache';
import { insertWithSourcemap } from '../utils/mapCodeToCodeWithSourcemap';
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { isServerContext } from '../utils/remoteConsumerTarget';
import { getSsrCapabilities, isSsrConfig } from '../utils/ssrCapabilities';
import { serializeRuntimeOptions, toSafeJsLiteral } from '../utils/serializeRuntimeOptions';
import { getRuntimePluginSpecifier } from '../utils/runtimePluginSpecifier';
import {
  getHostAutoInitPath,
  getLocalSharedImportMapPath,
  isOwnedHostAutoInitId,
} from '../virtualModules/virtualRemoteEntry';
import {
  getRuntimeInitBootstrapCode,
  getRuntimeInitStatusImportId,
  getSsrRuntimeRemotes,
} from '../virtualModules/virtualRuntimeInitStatus';
import type { HookContext, VitePlugin } from '../utils/viteTypes';
import type { MfCommand } from '../utils/ssrCapabilities';

export default function pluginSsrRuntimeInit(
  options: NormalizedModuleFederationOptions
): VitePlugin[] {
  if (!hasRemotes(options)) return [];
  let command: MfCommand;
  let legacySsr = false;
  let supported = false;
  const server = (ctx: HookContext, ssr?: boolean) =>
    supported && isServerContext(ctx, ssr === true || legacySsr);

  return [
    {
      name: 'module-federation-ssr-runtime-init',
      enforce: 'post',
      applyToEnvironment(environment) {
        return server({ environment });
      },
      config(_config, env) {
        command = env.command;
      },
      configResolved(config) {
        legacySsr = Boolean(config.build.ssr);
        supported = getSsrCapabilities(
          parseInt(viteVersion, 10),
          command,
          true,
          isSsrConfig(config)
        ).enableSsrInitBootstrap;
      },
      resolveId: {
        order: 'pre',
        cache: true,
        handler(id, _importer, resolveOptions) {
          if (server(this, resolveOptions.ssr) && id === options.implementation) {
            // The runtime's singleton is module-local. Keep the implementation's
            // original exports, but give each server application its own module.
            return { id: options.implementation, external: false };
          }
        },
      },
      transform: {
        cache: true,
        handler(code, id, transformOptions) {
          if (!server(this, transformOptions?.ssr)) return;
          if (isOwnedHostAutoInitId(id, options)) {
            const pluginImports = options.runtimePlugins
              .map(
                (plugin, index) =>
                  `import plugin${index} from ${toSafeJsLiteral(getRuntimePluginSpecifier(plugin))};`
              )
              .join('\n');
            const plugins = options.runtimePlugins
              .map(
                (plugin, index) =>
                  `plugin${index}(${Array.isArray(plugin) ? serializeRuntimeOptions(plugin[1]) : ''})`
              )
              .join(',');
            const fallbackRemotes = toSafeJsLiteral(getSsrRuntimeRemotes(options));
            return {
              code: `
            import { init } from ${toSafeJsLiteral(options.implementation)};
            import { usedShared, usedRemotes } from ${toSafeJsLiteral(getLocalSharedImportMapPath(options))};
            ${pluginImports}
            ${getRuntimeInitBootstrapCode(false, getRuntimeInitStatusImportId(options))}
            globalThis[globalKey].ssrInitStarted = true;
            // These remotes are registered before application code, under owner-scoped
            // names aliased to their configured names, and the runtime resolves an id
            // against the first remote whose name or alias matches. Drop the alias once the
            // application registers a remote under that name or alias, so its entry wins.
            const bootstrapRemotes = Array.isArray(usedRemotes) ? usedRemotes : ${fallbackRemotes};
            const bootstrapRemoteNames = new Set(bootstrapRemotes.map((remote) => remote.name));
            const applicationRemotePlugin = {
              name: 'vite-ssr-application-remote-plugin',
              beforeRegisterRemote(args) {
                const { name, alias } = args.remote;
                if (bootstrapRemoteNames.has(name)) return args;
                for (const registered of args.origin.options.remotes) {
                  if (
                    bootstrapRemoteNames.has(registered.name) &&
                    (registered.alias === name || registered.alias === alias)
                  ) {
                    delete registered.alias;
                  }
                }
                return args;
              },
            };
            const runtime = init({
              name: ${toSafeJsLiteral(options.name)},
              remotes: bootstrapRemotes,
              shared: usedShared,
              plugins: [applicationRemotePlugin, ${plugins}],
              shareStrategy: ${toSafeJsLiteral(options.shareStrategy)},
            });
            const hostInitPromise = Promise.resolve(runtime);
            globalThis[globalKey].initResolve(runtime);
            function initHost() { return hostInitPromise; }
            export { initHost, hostInitPromise };
          `,
              map: null,
            };
          }
          const isBundleEntry = isGraphBundled(this, command) && this.getModuleInfo(id)?.isEntry;
          if (isBundleEntry) markNotCacheable(this);
          if (
            !isBundleEntry &&
            !findModuleImportSources(code).includes('@module-federation/runtime')
          )
            return;
          const injection = `import ${toSafeJsLiteral(getHostAutoInitPath(options))};\n`;
          if (code.includes(injection.trim())) return;
          return insertWithSourcemap(code, 0, injection, id);
        },
      },
    },
  ];
}
