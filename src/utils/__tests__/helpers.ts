/**
 * Setup shared by the unit tests, so that a test only spells out what it is about.
 *
 * - `getDefaultMockOptions()` returns normalized plugin options.
 * - `shareItem()` returns one normalized share. It takes flat options, like the plugin's `shared`
 *   config, and fills in the rest: version `1.0.0`, a `requiredVersion` matching the version
 *   (`*` without one), the `default` scope, and neither `singleton` nor `strictVersion`.
 * - `createSharedConfig()` returns several shares, keyed by package name.
 * - `withNodePath()` runs a callback with a different `NODE_PATH`.
 */
import Module from 'node:module';
import type {
  NormalizedModuleFederationOptions,
  NormalizedShared,
  ShareItem,
} from '../normalizeModuleFederationOptions';

export type ShareItemOptions = Partial<
  Pick<ShareItem, 'version' | 'scope' | 'from'> & ShareItem['shareConfig']
>;

export function getDefaultMockOptions(
  overrides: Partial<NormalizedModuleFederationOptions> = {}
): NormalizedModuleFederationOptions {
  return {
    exposes: {},
    filename: 'remoteEntry.js',
    internalName: '__mfe_internal__test',
    library: {},
    name: 'test',
    remotes: {},
    runtime: {},
    shareScope: 'default',
    shared: {},
    runtimePlugins: [],
    implementation: require.resolve('@module-federation/runtime'),
    manifest: false,
    shareStrategy: 'loaded-first',
    virtualModuleDir: '__mf__virtual',
    hostInitInjectLocation: 'html',
    bundleAllCSS: false,
    moduleParseTimeout: 10,
    experiments: {
      externalRuntime: false,
      provideExternalRuntime: false,
      ssrMode: undefined,
      hostProvidesAllShared: false,
      rolldownNativeScan: false,
    },
    ...overrides,
  };
}

export function shareItem(name: string, options: ShareItemOptions = {}): ShareItem {
  const { version, scope, from, ...shareConfig } = {
    version: '1.0.0',
    scope: 'default',
    from: '',
    ...options,
  };
  return {
    name,
    version,
    scope,
    from,
    shareConfig: {
      singleton: false,
      strictVersion: false,
      requiredVersion: version ? `^${version}` : '*',
      ...shareConfig,
    },
  };
}

export function createSharedConfig(shared: Record<string, ShareItemOptions>): NormalizedShared {
  return Object.fromEntries(
    Object.entries(shared).map(([name, options]) => [name, shareItem(name, options)])
  );
}

// Node reads NODE_PATH into its global lookup paths once, at startup.
function applyNodePath(nodePath: string | undefined) {
  if (nodePath === undefined) delete process.env.NODE_PATH;
  else process.env.NODE_PATH = nodePath;
  (Module as unknown as { _initPaths(): void })._initPaths();
}

export async function withNodePath<T>(nodePath: string, run: () => T | Promise<T>): Promise<T> {
  const previous = process.env.NODE_PATH;
  applyNodePath(nodePath);
  try {
    return await run();
  } finally {
    applyNodePath(previous);
  }
}
