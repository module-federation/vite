import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';

const AsyncFunction = async function () {}.constructor as FunctionConstructor;

const {
  hasPackageDependencyMock,
  isPackageExportAvailableMock,
  isPackageInstalledMock,
  normalizedSharedMock,
  normalizedRemotesMock,
  usedRemotesMapMock,
  writeSyncSpy,
  optionsMock,
  normalizedOptionsMock,
} = vi.hoisted(() => {
  const normalizedSharedMock = vi.fn(() => ({}));
  const normalizedRemotesMock = vi.fn(() => ({}));
  const optionsMock = {
    shareStrategy: 'version-first' as 'version-first' | 'loaded-first',
    injectTreeShakingUsedExports: undefined as boolean | undefined,
    treeSharedImportFalse: false,
    treeSharedProvider: true,
  };
  return {
    hasPackageDependencyMock: vi.fn<(pkg: string) => boolean>(() => false),
    isPackageExportAvailableMock: vi.fn<(specifier: string) => boolean>(() => true),
    isPackageInstalledMock: vi.fn<(specifier: string) => boolean>(() => true),
    normalizedSharedMock,
    normalizedRemotesMock,
    usedRemotesMapMock: vi.fn(() => ({})),
    writeSyncSpy: vi.fn(),
    optionsMock,
    // Per-instance state is keyed by the options object, so every call must return the same one.
    normalizedOptionsMock: {
      internalName: '__mfe_internal__host',
      name: 'host',
      filename: 'remoteEntry.js',
      get remotes() {
        return normalizedRemotesMock();
      },
      get shared() {
        return normalizedSharedMock();
      },
      shareScope: 'default',
      runtimePlugins: [],
      get shareStrategy() {
        return optionsMock.shareStrategy;
      },
      get injectTreeShakingUsedExports() {
        return optionsMock.injectTreeShakingUsedExports;
      },
    } as unknown as NormalizedModuleFederationOptions,
  };
});

/** hostInit with the share batches it reads from the local shared import map baked in. */
function hostInitWithBatches(
  mod: typeof import('../virtualRemoteEntry'),
  command: 'serve' | 'build'
) {
  const batches = mod
    .generateLocalSharedImportMap(normalizedOptionsMock)
    .match(/const shareBatches = (.*);/)![1];
  return mod
    .generateHostAutoInitCode('"virtual:remoteEntry"', command, normalizedOptionsMock)
    .replace('[...shareBatches]', batches);
}

function getLastCallFirstArg<T>(mockFn: { mock: { calls: T[][] } }): T | undefined {
  const calls = mockFn.mock.calls;
  return calls.length > 0 ? calls[calls.length - 1][0] : undefined;
}

type SharedProviderSelector = (
  versions: Record<string, unknown> | undefined,
  pkg: string,
  share: {
    scope?: string | string[];
    from?: string;
    shareConfig: {
      singleton?: boolean;
      requiredVersion?: string | false;
      strictVersion?: boolean;
    };
  },
  strategy: 'version-first' | 'loaded-first'
) => unknown;

async function getSharedProviderSelector() {
  const [mod, { share: runtimeShare }] = await Promise.all([
    import('../virtualRemoteEntry'),
    import('@module-federation/runtime/helpers'),
  ]);

  return new Function(
    'runtimeShare',
    `${mod.sharedProviderSelectionHelperCode}; return __mfSelectSharedProvider;`
  )(runtimeShare) as SharedProviderSelector;
}

async function getSharedProviderEntryResolver() {
  const mod = await import('../virtualRemoteEntry');

  return new Function(
    `${mod.sharedProviderSelectionHelperCode}; return __mfFindSharedProviderEntry;`
  )() as (
    versions: Record<string, unknown> | undefined,
    provider: unknown
  ) => { version: string; provider: unknown; registered: boolean } | undefined;
}

async function getExternalSharedProviderSelector() {
  const [mod, { share: runtimeShare }] = await Promise.all([
    import('../virtualRemoteEntry'),
    import('@module-federation/runtime/helpers'),
  ]);

  return new Function(
    'runtimeShare',
    `${mod.sharedProviderSelectionHelperCode}\n${mod.externalSharedProviderSelectionHelperCode}; return __mfSelectExternalSharedProvider;`
  )(runtimeShare) as (
    versions: Record<string, unknown> | undefined,
    pkg: string,
    localShare: Parameters<SharedProviderSelector>[2] & {
      version: string;
      loaded?: boolean | number;
      lib?: () => unknown;
      loading?: Promise<unknown>;
      get?: () => unknown;
    },
    strategy: 'version-first' | 'loaded-first'
  ) => unknown;
}

async function getScopeRootProviderResolver() {
  const mod = await import('../virtualRemoteEntry');

  return new Function(
    `${mod.externalSharedProviderSelectionHelperCode}; return __mfGetScopeRootProvider;`
  )() as (
    instances: unknown[],
    scopeRoot: unknown,
    shared: unknown,
    scopeName: string,
    pkg: string,
    version: string,
    provider: unknown,
    passedProvider: unknown,
    strategy: 'version-first' | 'loaded-first'
  ) => unknown;
}

async function getExternalSharedProviderResolver() {
  const mod = await import('../virtualRemoteEntry');

  return new Function(
    `${mod.externalSharedProviderSelectionHelperCode}; return __mfResolveExternalSharedProvider;`
  )() as (
    instances: unknown[],
    scopeRoot: unknown,
    shared: unknown,
    scopeName: string,
    pkg: string,
    providerEntry: { version: string; provider: unknown; registered: boolean },
    selectedExternalProvider: unknown,
    passedProvider: unknown,
    strategy: 'version-first' | 'loaded-first'
  ) => { provider: unknown; scopeRootProvider: unknown } | undefined;
}

type RuntimeBridgeProvider = {
  from: string;
  version?: string;
  scope?: string | string[];
  get?: () => Promise<() => unknown> | (() => unknown);
  lib?: () => unknown;
  loaded?: boolean;
  loading?: Promise<() => unknown>;
  strategy?: string;
};

type RuntimeResolveShareArgs = {
  shareInfo?: Record<string, unknown>;
  shareScopeMap?: Record<string, Record<string, Record<string, RuntimeBridgeProvider>>>;
  resolver: (...args: unknown[]) => {
    shared: RuntimeBridgeProvider;
    useTreesShaking?: boolean;
  };
};

async function getRuntimeBridgeLoader(
  initRes: {
    loadShare: (pkg: string, options: unknown) => Promise<unknown>;
  },
  resolveShare?: (args: RuntimeResolveShareArgs) => RuntimeResolveShareArgs | undefined
) {
  const mod = await import('../virtualRemoteEntry');
  const code = mod.generateRemoteEntry(
    {
      internalName: '__mfe_internal__remote',
      name: 'remote',
      filename: 'remoteEntry.js',
      exposes: {},
      remotes: {},
      shared: {},
      runtimePlugins: [],
      shareScope: 'default',
      shareStrategy: 'version-first',
    } as any,
    'virtual:exposes',
    'serve'
  );
  const lifecycleStateCode = code.slice(
    code.indexOf('const __mfRuntimeShareLoadIdKey ='),
    code.indexOf('const initRes = runtimeInit({')
  );
  const lifecyclePluginCode = code.slice(
    code.indexOf('function __mfSharePinLifecyclePlugin()'),
    code.indexOf('const runtimeResolveShareHook =')
  );
  const runtimeBridgeCode = code.slice(
    code.indexOf('const __mfRuntimeProviderOrigins ='),
    code.indexOf('const bridgedProviders =')
  );
  const helperCode = `${lifecycleStateCode}\n${lifecyclePluginCode}\n${runtimeBridgeCode}`;

  let recordSelection = (
    _provider: RuntimeBridgeProvider,
    _shareInfo?: Record<string, unknown>,
    _shareScopeMap?: RuntimeResolveShareArgs['shareScopeMap']
  ) => {};
  let runtimeResolveShareListener = (args: RuntimeResolveShareArgs) => args;
  const runtimeResolveShareHook = {
    on(listener: (args: RuntimeResolveShareArgs) => RuntimeResolveShareArgs) {
      runtimeResolveShareListener = listener;
    },
  };
  const helpers = new Function(
    'initRes',
    'runtimeResolveShareHook',
    `${helperCode}; return {
      loadPinnedShare: __mfLoadPinnedRuntimeShare,
      pinLifecyclePlugin: __mfSharePinLifecyclePlugin()
    };`
  )(initRes, runtimeResolveShareHook) as {
    loadPinnedShare: (
      pkg: string,
      shareConfig: Record<string, unknown>,
      versionMap: Record<string, RuntimeBridgeProvider>,
      version: string,
      currentProvider: RuntimeBridgeProvider | undefined,
      provider: RuntimeBridgeProvider,
      providerRegistered?: boolean
    ) => Promise<
      | {
          provider: RuntimeBridgeProvider;
          selection: {
            provider: RuntimeBridgeProvider;
            version: string;
            from: string;
            registered: boolean;
          };
          resolved: unknown;
        }
      | undefined
    >;
    pinLifecyclePlugin: {
      resolveShare: (args: RuntimeResolveShareArgs) => RuntimeResolveShareArgs;
    };
  };
  recordSelection = (provider, shareInfo, shareScopeMap) => {
    let args: RuntimeResolveShareArgs = {
      shareInfo,
      shareScopeMap,
      resolver: () => ({ shared: provider }),
    };
    args = helpers.pinLifecyclePlugin.resolveShare(args) || args;
    args = resolveShare?.(args) || args;
    args = runtimeResolveShareListener(args) || args;
    args.resolver();
  };
  const loadPinnedShare = helpers.loadPinnedShare as typeof helpers.loadPinnedShare & {
    recordSelection(
      provider: RuntimeBridgeProvider,
      shareInfo?: Record<string, unknown>,
      shareScopeMap?: RuntimeResolveShareArgs['shareScopeMap']
    ): void;
  };
  loadPinnedShare.recordSelection = (provider, shareInfo, shareScopeMap) =>
    recordSelection(provider, shareInfo, shareScopeMap);
  return loadPinnedShare;
}

function createRuntimeShareLoader(versionMap: Record<string, RuntimeBridgeProvider>) {
  return async (
    _pkg: string,
    options: { customShareInfo?: { shareConfig?: { requiredVersion?: string } } }
  ) => {
    const version = options.customShareInfo?.shareConfig?.requiredVersion;
    if (!version) return false;
    const provider = versionMap[version];
    if (provider.lib) return provider.lib;
    if (provider.loading && !provider.loaded) {
      const factory = await provider.loading;
      provider.lib ??= factory;
      provider.loaded = true;
      return factory;
    }
    if (!provider.get) return false;
    const loading = Promise.resolve(provider.get());
    provider.loading = loading;
    const factory = await loading;
    provider.lib = factory;
    provider.loaded = true;
    return factory;
  };
}

// Local shares (import is a project file) by key, for the getNormalizeShareItem mock.
const localShareFilesMock: Record<string, string | undefined> = {};

// remoteEntry defines __mfRejectInit outside init(); var tolerates both snippets in one scope.
const rejectInitStub = 'var __mfRejectInit = (err) => { throw err; };\n';

function getRuntimeSeedCode(code: string) {
  const start = code.indexOf('const __mfSeedOrder =');
  const endMarker = 'await __mfSeedLocalShared(__mfImmediateSeedKeys).catch(__mfRejectInit);';
  const end = code.indexOf(endMarker, start);
  if (start === -1 || end === -1) throw new Error('runtime seed code not found');
  // The seed code flags the Runtime provider of a seeded share; stub the Runtime instance.
  return `const initRes = { options: { shared: {} } };\n${rejectInitStub}${code.slice(start, end + endMarker.length)}`;
}

function getPreloadModulesCode(code: string) {
  const start = code.indexOf('const __mfExposePreloads =');
  const end = code.indexOf('const initTokens =', start);

  if (start === -1 || end === -1) throw new Error('preload code not found');

  return code.slice(start, end);
}

function getRuntimeDeferredResolutionCode(code: string) {
  const start = code.indexOf('const __mfReadyDeferredSeedKeys = [];');
  const endMarker = 'await __mfSeedLocalShared(__mfReadyDeferredSeedKeys).catch(__mfRejectInit);';
  const end = code.indexOf(endMarker, start);
  if (start === -1 || end === -1) throw new Error('runtime deferred resolution code not found');
  return `${rejectInitStub}${code.slice(start, end + endMarker.length)}`;
}

vi.mock('../../utils/VirtualModule', () => {
  return {
    MF_OWNER_INFIX: '__mf_owner__',
    default: class MockVirtualModule {
      name: string;

      constructor(name: string) {
        this.name = name;
      }

      getImportId() {
        return `virtual:${this.name}`;
      }

      writeSync = writeSyncSpy;
    },
  };
});

vi.mock('../../utils/packageUtils', () => {
  return {
    getSharedCacheDescriptor: (
      pkg: string,
      shareItem: {
        version?: string;
        scope?: string | string[];
        shareConfig: { singleton?: boolean };
      }
    ) => {
      const normalizedScope = Array.isArray(shareItem.scope) ? shareItem.scope[0] : shareItem.scope;
      const scope = normalizedScope || 'default';
      const id =
        shareItem.shareConfig.singleton || !shareItem.version ? pkg : `${pkg}@${shareItem.version}`;
      return {
        canonical: `${scope}:${id}`,
        ...(scope === 'default' ? { aliases: [id] } : {}),
      };
    },
    sharedCacheHelperCode: `const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
            const normalizedScope = Array.isArray(scope) ? scope[0] : scope;
            const scopeName = normalizedScope || "default";
            const id = singleton || !version ? pkg : pkg + "@" + version;
            const descriptor = { canonical: scopeName + ":" + id };
            if (scopeName === "default") descriptor.aliases = [id];
            return descriptor;
          };
          const __mfReadSharedCache = (cache, descriptor) => {
            const value = cache[descriptor.canonical];
            if (value !== undefined) return value;
            const aliases = descriptor.aliases || [];
            for (const alias of aliases) {
              if (!Object.prototype.hasOwnProperty.call(cache, alias)) continue;
              const aliasValue = cache[alias];
              if (aliasValue !== undefined) {
                cache[descriptor.canonical] = aliasValue;
                return aliasValue;
              }
            }
            return undefined;
          };
          const __mfSharedCacheListenersKey = Symbol.for("module-federation.shared-cache-listeners");
          const __mfGetSharedCacheListeners = (cache) => {
            let listeners = cache[__mfSharedCacheListenersKey];
            if (listeners === undefined) {
              listeners = Object.create(null);
              Object.defineProperty(cache, __mfSharedCacheListenersKey, {
                value: listeners,
                enumerable: false,
                configurable: false,
                writable: false
              });
            }
            return listeners;
          };
          const __mfSubscribeSharedCache = (cache, descriptor, listener) => {
            const listeners = __mfGetSharedCacheListeners(cache);
            (listeners[descriptor.canonical] ||= new Set()).add(listener);
          };
          const __mfSharedCacheOwnersKey = Symbol.for("module-federation.shared-cache-owners");
          const __mfGetSharedCacheOwners = (cache) => {
            let owners = cache[__mfSharedCacheOwnersKey];
            if (owners === undefined) {
              owners = Object.create(null);
              Object.defineProperty(cache, __mfSharedCacheOwnersKey, {
                value: owners,
                enumerable: false,
                configurable: false,
                writable: false
              });
            }
            return owners;
          };
          const __mfReadSharedCacheOwner = (cache, descriptor) =>
            cache[__mfSharedCacheOwnersKey]?.[descriptor.canonical];
          const __mfWriteSharedCache = (cache, descriptor, value, owner) => {
            cache[descriptor.canonical] = value;
            const aliases = descriptor.aliases || [];
            for (const alias of aliases) {
              Object.defineProperty(cache, alias, {
                value,
                enumerable: true,
                configurable: true,
                writable: true
              });
            }
            const owners = cache[__mfSharedCacheOwnersKey];
            if (owner === undefined) {
              if (owners) delete owners[descriptor.canonical];
            } else {
              __mfGetSharedCacheOwners(cache)[descriptor.canonical] = owner;
            }
            const listeners = cache[__mfSharedCacheListenersKey]?.[descriptor.canonical];
            if (listeners) {
              for (const listener of listeners) listener(value);
            }
            return value;
          };`,
    hasPackageDependency: hasPackageDependencyMock,
    isPackageExportAvailable: isPackageExportAvailableMock,
    isPackageInstalled: isPackageInstalledMock,
    getPackageDetectionCwd: () => process.cwd(),
    packageNameEncode: (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_'),
    getPackageName: (packageString: string) => {
      const match = packageString.match(/^(?:@[^/]+\/)?[^/]+/);
      return match ? match[0] : packageString;
    },
    getInstalledPackageJson: (pkg: string) => {
      if (pkg === '@repro/aaa-host-only') {
        return {
          path: '/repo/packages/aaa-host-only/package.json',
          dir: '/repo/packages/aaa-host-only',
          packageJson: {
            name: '@repro/aaa-host-only',
            dependencies: { '@repro/zzz-consumer': 'workspace:*' },
          },
        };
      }
      if (pkg === '@repro/zzz-consumer') {
        return {
          path: '/repo/packages/zzz-consumer/package.json',
          dir: '/repo/packages/zzz-consumer',
          packageJson: {
            name: '@repro/zzz-consumer',
            dependencies: { '@repro/aaa-host-only': 'workspace:*' },
          },
        };
      }
      if (pkg === '@repro/react-consumer') {
        return {
          path: '/repo/packages/react-consumer/package.json',
          dir: '/repo/packages/react-consumer',
          packageJson: {
            name: '@repro/react-consumer',
            dependencies: {
              react: '^19.0.0',
            },
          },
        };
      }
      if (pkg === '@repro/aaa-optional-peer') {
        return {
          path: '/repo/packages/aaa-optional-peer/package.json',
          dir: '/repo/packages/aaa-optional-peer',
          packageJson: {
            name: '@repro/aaa-optional-peer',
            peerDependenciesMeta: { '@repro/zzz-dom': { optional: true } },
          },
        };
      }
      if (pkg === '@repro/core') {
        return {
          path: '/repo/packages/core/package.json',
          dir: '/repo/packages/core',
          packageJson: {
            name: '@repro/core',
            dependencies: {
              '@repro/shared-lib': 'workspace:*',
            },
          },
        };
      }
      if (pkg === '@repro/shared-lib') {
        return {
          path: '/repo/packages/shared-lib/package.json',
          dir: '/repo/packages/shared-lib',
          packageJson: {
            name: '@repro/shared-lib',
          },
        };
      }
    },
  };
});

vi.mock('../../utils/normalizeModuleFederationOptions', () => {
  return {
    isExplicitSharedKey: (key: string) => key in normalizedSharedMock(),
    hasRemotes: (options: { remotes?: object }) => Object.keys(options?.remotes ?? {}).length > 0,
    hasShared: (options: { shared?: object }) => Object.keys(options?.shared ?? {}).length > 0,
    isRemoteContainer: (options: { exposes?: object }) =>
      Object.keys(options?.exposes ?? {}).length > 0,
    getNormalizeShareItem: (pkg: string) =>
      pkg === 'excluded-dep'
        ? undefined
        : {
            name: pkg,
            from: '',
            version: '19.2.4',
            scope: 'default',
            shareConfig: {
              import:
                pkg === 'host-only'
                  ? false
                  : pkg === 'custom-import'
                    ? '/abs/custom-import.js'
                    : pkg === 'tree-shared' && optionsMock.treeSharedImportFalse
                      ? false
                      : localShareFilesMock[pkg],
              singleton: pkg !== 'non-singleton',
              requiredVersion: pkg === 'unconstrained' ? false : '^19.2.4',
              strictVersion: false,
              eager: pkg === 'eager-shared',
              ...(pkg === 'tree-shared' || pkg === 'unknown-tree-shared'
                ? { treeShaking: { mode: 'runtime-infer', usedExports: ['Button'] } }
                : {}),
            },
          },
  };
});

vi.mock('../virtualRemotes', () => {
  return {
    getUsedRemotesMap: usedRemotesMapMock,
  };
});

vi.mock('../virtualShared_preBuild', async (importOriginal) => {
  const { resolveConfiguredImportPath, resolveRelativeModule } =
    await importOriginal<typeof import('../virtualShared_preBuild')>();
  return {
    resolveConfiguredImportPath,
    resolveRelativeModule,
    getPreBuildLibImportId: (pkg: string) => `virtual:prebuild:${pkg}`,
    getLoadShareModulePath: (pkg: string) => `virtual:loadShare:${pkg}`,
    getTreeShakingSharedProviderImportId: (pkg: string) => `virtual:tree-provider:${pkg}`,
    getSharedNamedExports: (pkg: string) =>
      pkg === 'named-singleton'
        ? ['namedExport']
        : pkg === 'unknown-exports-singleton' || pkg === 'unknown-tree-shared'
          ? undefined
          : [],
    hasTreeShakingSharedProvider: (pkg: string) =>
      pkg === 'tree-shared' && optionsMock.treeSharedProvider,
    getConcreteSharedImportSource: (
      _pkg: string,
      shareItem?: { shareConfig?: { import?: string | false } }
    ) =>
      typeof shareItem?.shareConfig?.import === 'string' ? shareItem.shareConfig.import : undefined,
    getLocalProviderImportPath: (pkg: string) =>
      pkg === 'transitive-no-override'
        ? '/workspace/packages/transitive-no-override/dist/index.js'
        : undefined,
    getProjectResolvedImportPath: (pkg: string) =>
      pkg === 'wildcard-pkg/button'
        ? '/repo/node_modules/wildcard-pkg/dist/button.js'
        : `/workspace/node_modules/${pkg}/index.js`,
    getSharedImportSource: (
      pkg: string,
      shareItem?: { shareConfig?: { import?: string | false } }
    ) =>
      typeof shareItem?.shareConfig?.import === 'string'
        ? shareItem.shareConfig.import
        : pkg === 'transitive-no-override'
          ? '/workspace/packages/transitive-no-override/dist/index.js'
          : `virtual:prebuild:${pkg}`,
  };
});

describe('virtualRemoteEntry', () => {
  beforeEach(async () => {
    hasPackageDependencyMock.mockReset();
    isPackageExportAvailableMock.mockReset();
    isPackageExportAvailableMock.mockReturnValue(true);
    isPackageInstalledMock.mockReset();
    isPackageInstalledMock.mockReturnValue(true);
    normalizedSharedMock.mockReset();
    normalizedSharedMock.mockReturnValue({});
    normalizedRemotesMock.mockReset();
    normalizedRemotesMock.mockReturnValue({});
    usedRemotesMapMock.mockReset();
    usedRemotesMapMock.mockReturnValue({});
    writeSyncSpy.mockClear();
    optionsMock.shareStrategy = 'version-first';
    optionsMock.injectTreeShakingUsedExports = undefined;
    optionsMock.treeSharedImportFalse = false;
    optionsMock.treeSharedProvider = true;
    vi.resetModules();
  });

  it('hands a loaded share back synchronously from get() once it has loaded', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const reactModule = { createElement: () => null };
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react")', 'Promise.resolve({ default: reactModule })')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );
    const generated = new Function('reactModule', code)(reactModule);
    const share = generated.usedShared.react;

    // First call: nothing loaded yet, the runtime awaits a promise as before.
    const first = share.get();
    expect(first).toBeInstanceOf(Promise);
    const factory = await first;
    expect(factory().createElement).toBe(reactModule.createElement);

    // Second call: a webpack remote built with eager: true needs the factory synchronously.
    const second = share.get();
    expect(second).not.toBeInstanceOf(Promise);
    expect(second).toBe(factory);
    expect(share.loaded).toBe(true);
    expect(share.lib).toBe(factory);
  });

  it('hands every get() caller the same pending promise while the share is loading', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const reactModule = { createElement: () => null };
    const counter = { count: 0 };
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace(
        'import("virtual:prebuild:react")',
        '(imports.count++, Promise.resolve({ default: reactModule }))'
      )
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );
    const generated = new Function('reactModule', 'imports', code)(reactModule, counter);
    const share = generated.usedShared.react;

    // Two calls before the first resolves: one import, one promise, one factory.
    const first = share.get();
    const second = share.get();
    expect(second).toBe(first);
    expect(share.loading).toBe(first);
    const factory = await first;
    expect(await second).toBe(factory);
    expect(counter.count).toBe(1);
    expect(share.loading).toBeUndefined();
    expect(share.lib).toBe(factory);
    expect(share.get()).toBe(factory);
  });

  it('retries the import after a failed load instead of pinning the rejection', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const reactModule = { createElement: () => null };
    const imports = {
      calls: 0,
      next() {
        this.calls += 1;
        return this.calls === 1
          ? Promise.reject(new Error('network'))
          : Promise.resolve({ default: reactModule });
      },
    };
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react")', 'imports.next()')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );
    const generated = new Function('reactModule', 'imports', code)(reactModule, imports);
    const share = generated.usedShared.react;

    await expect(share.get()).rejects.toThrow('network');
    expect(share.loading).toBeUndefined();
    expect(share.loaded).toBe(false);
    expect(share.lib).toBeUndefined();

    const factory = await share.get();
    expect(factory().createElement).toBe(reactModule.createElement);
    expect(share.loaded).toBe(true);
    expect(imports.calls).toBe(2);
  });

  it('partitions used shares by normalized plugin options', async () => {
    const mod = await import('../virtualRemoteEntry');
    const optionsA = { internalName: 'shared-name' } as never;
    const optionsB = { internalName: 'shared-name' } as never;

    mod.addUsedShares('share-a', optionsA);
    mod.addUsedShares('share-b', optionsB);

    expect([...mod.getUsedShares(optionsA)]).toEqual(['share-a']);
    expect([...mod.getUsedShares(optionsB)]).toEqual(['share-b']);
  });

  for (const testCase of [
    {
      name: 'keeps react as a direct import in localSharedImportMap when vinext is enabled',
      pkg: 'react',
      hasVinext: true,
      hasAstro: false,
      expectedImport: 'let pkg = await import("react");',
      expectedExportShape: '? (res?.default ?? res)',
      unexpectedImport: 'virtual:shared-provider:react',
    },
    {
      name: 'keeps react as a direct import in localSharedImportMap when astro is enabled',
      pkg: 'react',
      hasVinext: false,
      hasAstro: true,
      expectedImport: 'let pkg = await import("react");',
      expectedExportShape: '? (res?.default ?? res)',
      unexpectedImport: 'virtual:shared-provider:react',
    },
    {
      name: 'uses shared provider for react in localSharedImportMap when vinext is disabled',
      pkg: 'react',
      hasVinext: false,
      hasAstro: false,
      expectedImport: 'let pkg = await import("virtual:prebuild:react");',
      expectedExportShape: ': __mfNormalizeRuntimeShare({...res})',
      unexpectedImport: 'let pkg = await import("react");',
    },
    {
      name: 'uses prebuild import for non-react modules in localSharedImportMap',
      pkg: 'vue',
      hasVinext: true,
      hasAstro: false,
      expectedImport: 'let pkg = await import("virtual:prebuild:vue");',
      expectedExportShape: ': __mfNormalizeRuntimeShare({...res})',
      unexpectedImport: 'let pkg = await import("vue");',
    },
  ]) {
    it(testCase.name, async () => {
      hasPackageDependencyMock.mockImplementation((pkg: string) => {
        if (pkg === 'vinext') return testCase.hasVinext;
        if (pkg === 'astro') return testCase.hasAstro;
        return false;
      });

      const mod = await import('../virtualRemoteEntry');

      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares(testCase.pkg, normalizedOptionsMock);

      const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

      expect(code).toContain(testCase.expectedImport);
      expect(code).toContain(testCase.expectedExportShape);
      expect(code).not.toContain(testCase.unexpectedImport);
    });
  }

  it('unwraps default-only CJS namespaces in local shared getters', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const reactModule = {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { S: 'dispatcher' },
    };
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react")', 'Promise.resolve({ default: reactModule })')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );
    const generated = new Function('reactModule', code)(reactModule);
    const factory = await generated.usedShared.react.get();

    expect(factory()).toBe(reactModule);
    expect(factory().__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.S).toBe(
      'dispatcher'
    );
  });

  it('keeps a default-only class instance wrapped so its prototype survives (#1362)', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('cls-pkg', normalizedOptionsMock);

    class Greeter {
      name = 'greeter';
      hello() {
        return `hello from ${this.name}`;
      }
    }
    const greeter = new Greeter();
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:cls-pkg")', 'Promise.resolve({ default: greeter })')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );
    const generated = new Function('greeter', code)(greeter);
    const factory = await generated.usedShared['cls-pkg'].get();

    expect(factory().default).toBe(greeter);
    expect({ ...factory() }.default.hello()).toBe('hello from greeter');
  });

  it('reuses a cached singleton family before importing its local fallback', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    const hostRenderer = { marker: 'host-react-dom', createRoot: () => undefined };
    const previousCache = (globalThis as any).__mf_module_cache__;
    (globalThis as any).__mf_module_cache__ = {
      share: {
        'default:react': { version: '19.2.8' },
        'default:react-dom': hostRenderer,
      },
      remote: {},
    };
    let localLoads = 0;
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react-dom/client")', 'loadLocal()')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );

    try {
      const generated = new Function('loadLocal', code)(async () => {
        localLoads++;
        return { marker: 'local-react-dom-client' };
      });
      const factory = await generated.usedShared['react-dom/client'].get();

      expect(factory()).toBe(hostRenderer);
      expect(localLoads).toBe(0);
    } finally {
      if (previousCache === undefined) delete (globalThis as any).__mf_module_cache__;
      else (globalThis as any).__mf_module_cache__ = previousCache;
    }
  });

  it('wraps a cached React 18 react-dom root as react-dom/client, like react-dom/client.js', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    // React 18's react-dom root warns from createRoot unless usingClientEntryPoint is set
    const internals = { usingClientEntryPoint: false };
    const seen: boolean[] = [];
    const hostRenderer = {
      __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: internals,
      createRoot: (container: unknown) => {
        seen.push(internals.usingClientEntryPoint);
        return { container };
      },
      hydrateRoot: () => seen.push(internals.usingClientEntryPoint),
    };
    const previousCache = (globalThis as any).__mf_module_cache__;
    (globalThis as any).__mf_module_cache__ = {
      share: {
        'default:react': { version: '19.2.8' },
        'default:react-dom': hostRenderer,
      },
      remote: {},
    };
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react-dom/client")', 'loadLocal()')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );

    try {
      const generated = new Function('loadLocal', code)(async () => {
        throw new Error('local fallback loaded');
      });
      const client = (await generated.usedShared['react-dom/client'].get())();

      expect(client.createRoot('root')).toEqual({ container: 'root' });
      client.default.hydrateRoot();
      expect(seen).toEqual([true, true]);
      expect(internals.usingClientEntryPoint).toBe(false);
    } finally {
      if (previousCache === undefined) delete (globalThis as any).__mf_module_cache__;
      else (globalThis as any).__mf_module_cache__ = previousCache;
    }
  });

  it('does not reuse a cached React DOM family from an older React than the local one', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    // A host seeds its react-dom/client before version-first negotiation upgrades
    // react to this remote's newer copy; that renderer binds the older React.
    const previousCache = (globalThis as any).__mf_module_cache__;
    (globalThis as any).__mf_module_cache__ = {
      share: {
        'default:react': { version: '99.0.0' },
        'default:react-dom/client': { version: '0.0.1', createRoot: () => undefined },
      },
      remote: {},
    };
    let localLoads = 0;
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react-dom/client")', 'loadLocal()')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );

    try {
      const generated = new Function('loadLocal', code)(async () => {
        localLoads++;
        return { marker: 'local-react-dom-client' };
      });
      const factory = await generated.usedShared['react-dom/client'].get();

      expect(factory()).toEqual({ marker: 'local-react-dom-client' });
      expect(localLoads).toBe(1);
    } finally {
      if (previousCache === undefined) delete (globalThis as any).__mf_module_cache__;
      else (globalThis as any).__mf_module_cache__ = previousCache;
    }
  });

  it('does not use cached react-dom as react-dom/client', async () => {
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    const previousCache = (globalThis as any).__mf_module_cache__;
    (globalThis as any).__mf_module_cache__ = {
      share: {
        'default:react': { version: '19.2.8' },
        'default:react-dom': { marker: 'host-react-dom' },
      },
      remote: {},
    };
    let localLoads = 0;
    const code = mod
      .generateLocalSharedImportMap(normalizedOptionsMock)
      .replace(
        'import {loadShare} from "@module-federation/runtime";',
        'const loadShare = () => {};'
      )
      .replace('import("virtual:prebuild:react-dom/client")', 'loadLocal()')
      .replace(
        /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
        'return { usedShared, usedRemotes }'
      );

    try {
      const generated = new Function('loadLocal', code)(async () => {
        localLoads++;
        return { marker: 'local-react-dom-client' };
      });
      const factory = await generated.usedShared['react-dom/client'].get();

      expect(factory()).toEqual({ marker: 'local-react-dom-client' });
      expect(localLoads).toBe(1);
    } finally {
      if (previousCache === undefined) delete (globalThis as any).__mf_module_cache__;
      else (globalThis as any).__mf_module_cache__ = previousCache;
    }
  });

  it('materializes direct React for vinext RSC hosts', async () => {
    hasPackageDependencyMock.mockImplementation((pkg: string) => pkg === 'vinext');
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);
    mod.addUsedShares('react/jsx-runtime', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    expect(code).toMatch(/"react": \{[\s\S]*?materialize: true,/);
    expect(code).toMatch(/"react\/jsx-runtime": \{[\s\S]*?materialize: true,/);

    const serverInit = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );
    const clientInit = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock,
      ['browser']
    );
    const workerInit = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock,
      ['worker', 'browser']
    );
    expect(serverInit).toContain('const localFactory = await share.get()');
    expect(clientInit).not.toContain('const localFactory = await share.get()');
    expect(workerInit).toContain('const localFactory = await share.get()');
  });

  it('uses configured share import path in localSharedImportMap', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('custom-import', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('let pkg = await import("/abs/custom-import.js");');
    expect(code).not.toContain('virtual:prebuild:custom-import');
  });

  it('skips a used share with no config instead of leaving an empty import map entry (#1428)', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('host-only', normalizedOptionsMock);
    // Dev auto-excludes a shared sub-dependency after the scan recorded it
    mod.addUsedShares('excluded-dep', normalizedOptionsMock);
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    expect(code).not.toContain('"excluded-dep":');
    expect(
      () =>
        new Function(
          code
            .replace(
              'import {loadShare} from "@module-federation/runtime";',
              'const loadShare = () => {};'
            )
            .replace(/export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/, '')
        )
    ).not.toThrow();
  });

  it('builds a consume-only entry through one helper with the shape the literal had', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('host-only', normalizedOptionsMock);
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    // One helper call per consume-only key; the literal stays for shares with a local module
    expect(code).toContain('"host-only": __mfConsumeOnly("host-only", "19.2.4", "default", ');
    expect(code).toContain('"host-only": __mfHostOnly("host-only")');
    expect(code).toMatch(/"react": \{[\s\S]*?get \(\) \{/);

    const generated = new Function(
      code
        .replace(
          'import {loadShare} from "@module-federation/runtime";',
          'const loadShare = () => {};'
        )
        .replace(
          /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
          'return { usedShared, usedRemotes }'
        )
    )();
    const share = generated.usedShared['host-only'];
    expect(share).toMatchObject({
      name: 'host-only',
      version: '19.2.4',
      scope: ['default'],
      loaded: false,
      eager: false,
      from: 'host',
      canLiveRebind: true,
      shareConfig: {
        singleton: true,
        requiredVersion: '^19.2.4',
        strictVersion: false,
        eager: false,
        import: false,
      },
    });
    expect(typeof share.materialize).toBe('boolean');
    await expect(share.get()).rejects.toThrow("Shared module 'host-only' must be provided by host");
  });

  it('marks a consume-only entry lazy only once the lazy share list replaces its placeholder', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('host-only', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    expect(code).toContain(`const __mfLazyShares = "${mod.LAZY_CONSUME_ONLY_SHARES_PLACEHOLDER}";`);

    const evaluate = (source: string) =>
      new Function(
        source
          .replace(
            'import {loadShare} from "@module-federation/runtime";',
            'const loadShare = () => {};'
          )
          .replace(
            /export \{\s*usedShared,\s*usedRemotes,\s*shareBatches\s*\}/,
            'return { usedShared, usedRemotes }'
          )
      )();

    // An unreplaced placeholder (dev, host builds, no dynamic-only consumer) keeps today's shape
    const untouched = evaluate(code).usedShared['host-only'];
    expect(untouched.lazy).toBe(false);
    expect(untouched.materialize).toBe(true);

    const lazy = evaluate(
      code.replace(`"${mod.LAZY_CONSUME_ONLY_SHARES_PLACEHOLDER}"`, '["host-only"]')
    ).usedShared['host-only'];
    expect(lazy.lazy).toBe(true);
    expect(lazy.materialize).toBe(false);
  });

  it('bridges lazy consume-only shares on demand instead of during init()', async () => {
    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__remote',
      name: 'remote',
      filename: 'remoteEntry.js',
      remotes: {},
      shared: { react: { shareConfig: {} } },
      runtimePlugins: [],
      shareScope: 'default',
      shareStrategy: 'version-first',
    } as any;

    const code = mod.generateRemoteEntry(options, 'virtual:exposes', 'build');

    // init() seeds a consume-only share unless it is lazy
    expect(code).toContain(
      '(usedShared[pkg].shareConfig?.import === false && !usedShared[pkg].lazy)'
    );
    // the dynamic import that needs it calls this before evaluating its chunk
    expect(code).toContain('__mfResolveState.loadLazyShares = async (names) => {');
    expect(code).toContain(
      'if (!share || !share.lazy || !__mfIsRuntimeOnlySharePending(pkg)) return;'
    );
    expect(code.indexOf('__mfResolveState.loadLazyShares')).toBeLessThan(
      code.indexOf('initResolve(initRes)')
    );
    // a standalone container still seeds it at hostInit: there is no import() to bridge behind
    expect(mod.generateHostAutoInitCode(options, 'build', normalizedOptionsMock)).toContain(
      'if (!share || (share.materialize === false && !share.lazy)) return;'
    );

    expect(mod.generateRemoteEntry(options, 'virtual:exposes', 'serve')).not.toContain(
      'loadLazyShares'
    );
  });

  it("keeps a parent provider over this container's consume-only stub while registering shares", async () => {
    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__remote',
      name: 'remote',
      filename: 'remoteEntry.js',
      remotes: {},
      shared: { react: { shareConfig: {} } },
      runtimePlugins: [],
      shareScope: 'default',
      shareStrategy: 'version-first',
    } as any;

    const code = mod.generateRemoteEntry(options, 'virtual:exposes', 'build');

    const hook = code.indexOf('if (!initRes.__mfKeepAdoptedProviders) {');
    expect(hook).toBeGreaterThan(-1);
    expect(hook).toBeLessThan(code.indexOf('initRes.initializeSharing('));
    expect(code).toContain('const versions = initRes.shareScopeMap?.[args.scope]?.[args.pkgName];');
    // hostInit reuses the same hook on the same instance
    expect(mod.generateHostAutoInitCode(options, 'build', normalizedOptionsMock)).toContain(
      'if (!runtime.__mfKeepAdoptedProviders) {'
    );
  });

  it('lets a provider take the slot of an unloaded consume-only stub registered before it', async () => {
    const mod = await import('../virtualRemoteEntry');
    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__provider',
        name: 'provider',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    const start = code.indexOf('if (!initRes.__mfKeepAdoptedProviders) {');
    let end = code.indexOf('{', start);
    for (let depth = 0; ; end++) {
      if (code[end] === '{') depth++;
      else if (code[end] === '}' && --depth === 0) break;
    }
    let afterRegisterShare: ((args: Record<string, unknown>) => void) | undefined;
    const versions: Record<string, unknown> = {};
    const initRes = {
      shareScopeMap: { default: { react: versions } },
      sharedHandler: {
        hooks: {
          lifecycle: { afterRegisterShare: { on: (fn: any) => (afterRegisterShare = fn) } },
        },
      },
    };
    new Function('initRes', code.slice(start, end + 1))(initRes);

    // A loaded-first parent's stub is never replaced by the Runtime, so a webpack consumer
    // reading the scope would take its own copy instead of the provider.
    const stub = { version: '18.3.1', from: 'host', shareConfig: { import: false } };
    const provider = { version: '18.3.1', from: 'provider', get: () => {} };
    versions['18.3.1'] = stub;
    afterRegisterShare!({
      scope: 'default',
      pkgName: 'react',
      shared: provider,
      registeredShared: stub,
    });
    expect(versions['18.3.1']).toBe(provider);

    // A loaded stub already handed something out: leave it.
    const loadedStub = { ...stub, loaded: true };
    versions['18.3.1'] = loadedStub;
    afterRegisterShare!({
      scope: 'default',
      pkgName: 'react',
      shared: provider,
      registeredShared: loadedStub,
    });
    expect(versions['18.3.1']).toBe(loadedStub);
  });

  it('resolves a share away from a consume-only stub when the Runtime settles on one', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    // The resolveShare instrumentation swaps a stub for the provider this container selects
    const resolver = code.slice(
      code.indexOf('const instrumentedResolver = (...resolverArgs) => {'),
      code.indexOf('args.resolver = instrumentedResolver;')
    );
    expect(resolver).toContain('resolved?.shared?.shareConfig?.import === false');
    expect(resolver).toContain(
      "__mfSelectSharedProvider(\n            args.shareScopeMap?.[args.scope]?.[args.pkgName],\n            args.pkgName,\n            usedShared[args.pkgName],\n            'version-first'\n          )"
    );
    expect(resolver).toContain(
      'if (provider && provider.shareConfig?.import !== false) {\n            resolved = { shared: provider, useTreesShaking: resolved.useTreesShaking };'
    );
  });

  it('omits the consume-only helpers when no share is consume-only', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    expect(code).not.toContain('__mfHostOnly');
    expect(code).not.toContain('__mfConsumeOnly');
  });

  it('marks only export-complete shared proxies as rebindable', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    for (const pkg of [
      'host-only',
      'non-singleton',
      'named-singleton',
      'default-only-singleton',
      'unknown-exports-singleton',
    ]) {
      mod.addUsedShares(pkg, normalizedOptionsMock);
    }

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    const canLiveRebind = (pkg: string) =>
      code.match(
        new RegExp(`${JSON.stringify(pkg)}: \\{[\\s\\S]*?canLiveRebind: (true|false),`)
      )?.[1];

    // A consume-only entry is built by the helper, which fixes canLiveRebind to true
    expect(code).toContain('"host-only": __mfConsumeOnly("host-only"');
    expect(canLiveRebind('non-singleton')).toBe('true');
    expect(canLiveRebind('named-singleton')).toBe('true');
    expect(canLiveRebind('default-only-singleton')).toBe('true');
    expect(canLiveRebind('unknown-exports-singleton')).toBe('false');
  });

  it('disables runtime tree selection when export coverage is unknown', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('unknown-tree-shared', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('"unknown-tree-shared": {');
    expect(code).toContain('canLiveRebind: false');
    expect(code).not.toContain('treeShaking: {');
    expect(code).not.toContain('virtual:tree-provider:unknown-tree-shared');
  });

  it('statically imports eager shared providers and emits eager runtime metadata', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('eager-shared', normalizedOptionsMock);
    mod.addUsedShares('vue', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('import * as __mfEagerShare_0 from "virtual:prebuild:eager-shared";');
    expect(code).toContain('let pkg = __mfEagerShare_0;');
    expect(code).toContain('let pkg = await import("virtual:prebuild:vue");');
    expect(code).toContain('eager: true');
    expect(code).toMatch(/loaded: false,\s+materialize: true,\s+eager: true,\s+from: "host"/);
  });

  it('expands eager react/ prefix into concrete shared modules, never the prefix string', async () => {
    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__react_prefix',
      name: 'react-prefix-host',
      filename: 'remoteEntry.js',
      shared: {
        'react/': {
          name: 'react/',
          from: '',
          version: '19.2.4',
          scope: 'default',
          shareConfig: {
            singleton: true,
            eager: true,
            import: false,
            requiredVersion: '^19.2.4',
            strictVersion: false,
          },
        },
      },
      shareScope: 'default',
      runtimePlugins: [],
      shareStrategy: 'version-first',
    } as any;

    mod.addUsedShares('react/jsx-runtime', options);
    mod.addUsedShares('react/jsx-dev-runtime', options);

    const code = mod.generateLocalSharedImportMap(options);

    expect(code).toMatch(/"react": \{[\s\S]*?materialize: true,/);
    expect(code).toMatch(/"react\/jsx-runtime": \{[\s\S]*?materialize: true,/);
    expect(code).toMatch(/"react\/jsx-dev-runtime": \{[\s\S]*?materialize: true,/);
    expect(code).not.toMatch(/"react\/": \{/);
  });

  it('drops the prefix base from an `pkg/` share when its package root is not importable', async () => {
    // e.g. a design system published with `"exports": { "./": "./dist/" }` and no `"."` entry:
    // bare `import * as x from "@scope/design-system"` would fail to resolve.
    isPackageExportAvailableMock.mockImplementation(
      (specifier: string) => specifier !== '@scope/design-system'
    );

    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__unimportable_base',
      name: 'unimportable-base-host',
      filename: 'remoteEntry.js',
      shared: {
        '@scope/design-system/': {
          name: '@scope/design-system/',
          from: '',
          version: '1.0.0',
          scope: 'default',
          shareConfig: {},
        },
      },
      shareScope: 'default',
      runtimePlugins: [],
      shareStrategy: 'version-first',
    } as any;

    mod.addUsedShares('@scope/design-system/button', options);

    const code = mod.generateLocalSharedImportMap(options);

    expect(code).toMatch(/"@scope\/design-system\/button": \{[\s\S]*?materialize: true,/);
    expect(code).not.toMatch(/"@scope\/design-system": \{/);
    expect(code).not.toMatch(/"@scope\/design-system\/": \{/);
  });

  it('drops the prefix base from an `pkg/` share when its package is not installed', async () => {
    // An `exports`-less package cannot be rejected by `isPackageExportAvailable` alone, so an
    // uninstalled base must be gated separately before it is emitted as an eager import.
    isPackageInstalledMock.mockImplementation(
      (specifier: string) => specifier !== '@scope/missing'
    );

    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__missing_base',
      name: 'missing-base-host',
      filename: 'remoteEntry.js',
      shared: {
        '@scope/missing/': {
          name: '@scope/missing/',
          from: '',
          version: '1.0.0',
          scope: 'default',
          shareConfig: {},
        },
      },
      shareScope: 'default',
      runtimePlugins: [],
      shareStrategy: 'version-first',
    } as any;

    mod.addUsedShares('@scope/missing/button', options);

    const code = mod.generateLocalSharedImportMap(options);

    expect(code).toMatch(/"@scope\/missing\/button": \{[\s\S]*?materialize: true,/);
    expect(code).not.toMatch(/"@scope\/missing": \{/);
    expect(isPackageExportAvailableMock).not.toHaveBeenCalledWith('@scope/missing');
  });

  it('registers configured shares without materializing unused providers', async () => {
    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__lazy',
      name: 'lazy',
      shared: normalizedSharedMock(),
    } as any;
    mod.addConfiguredShare('vue', options);
    mod.addConfiguredShare('react', options);
    mod.addUsedShares('react', options);

    const code = mod.generateLocalSharedImportMap(options);
    expect(code).toMatch(/"vue": \{[\s\S]*?materialize: false,/);
    expect(code).toMatch(/"react": \{[\s\S]*?materialize: true,/);
  });

  it('keeps the full getter and emits a separate runtime-infer provider getter', async () => {
    const { setTreeShakingBuildMode } = await import('../../utils/treeShaking');
    const federationOptions = normalizedOptionsMock;
    setTreeShakingBuildMode(true, federationOptions);
    try {
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('tree-shared', normalizedOptionsMock);

      const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

      expect(code).toContain('let pkg = await import("virtual:prebuild:tree-shared");');
      expect(code).toContain('usedExports: ["Button"]');
      expect(code).toContain(
        'const container = await import("virtual:tree-provider:tree-shared");'
      );
      expect(code).toContain('return container.get();');
      expect(code).not.toContain('cacheKey:');
    } finally {
      setTreeShakingBuildMode(false, federationOptions);
    }
  });

  it('falls back to the complete provider when runtime export injection is disabled', async () => {
    optionsMock.injectTreeShakingUsedExports = false;
    const { setTreeShakingBuildMode } = await import('../../utils/treeShaking');
    const federationOptions = normalizedOptionsMock;
    setTreeShakingBuildMode(true, federationOptions);
    try {
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('tree-shared', normalizedOptionsMock);

      const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

      expect(code).toContain('status: 0');
      expect(code).not.toContain('virtual:tree-provider:tree-shared');
      expect(code).toContain('let pkg = await import("virtual:prebuild:tree-shared");');
    } finally {
      setTreeShakingBuildMode(false, federationOptions);
    }
  });

  it('lets import:false runtime-infer consumers select a compatible host provider', async () => {
    const { setTreeShakingBuildMode } = await import('../../utils/treeShaking');
    const federationOptions = normalizedOptionsMock;
    setTreeShakingBuildMode(true, federationOptions);
    optionsMock.treeSharedImportFalse = true;
    optionsMock.treeSharedProvider = false;
    try {
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('tree-shared', normalizedOptionsMock);

      const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

      expect(code).toContain('import: false');
      expect(code).toContain('status: 1');
      expect(code).not.toContain('virtual:tree-provider:tree-shared');
    } finally {
      setTreeShakingBuildMode(false, federationOptions);
    }
  });

  it('rejects runtime-infer providers whose export coverage is incomplete', async () => {
    const { treeShakingResolveShareBodyCode } = await import('../virtualRemoteEntry');
    const applyResolveShare = new Function('args', treeShakingResolveShareBodyCode) as (
      args: any
    ) => any;
    const selected = {
      get: vi.fn(),
      treeShaking: { usedExports: ['Button'], get: vi.fn() },
    };
    const local: any = {
      get: vi.fn(),
      treeShaking: {
        mode: 'runtime-infer',
        usedExports: ['Button', 'Input'],
        providedExports: ['Button', 'Input'],
        get: vi.fn(),
      },
    };
    const args = applyResolveShare({
      shareInfo: local,
      resolver: () => ({ shared: selected, useTreesShaking: true }),
    });

    expect(args.resolver()).toEqual({ shared: local, useTreesShaking: true });

    delete local.treeShaking.get;
    expect(args.resolver()).toEqual({ shared: selected, useTreesShaking: false });
  });

  it('keeps a runtime-infer provider whose export coverage satisfies the consumer', async () => {
    const { treeShakingResolveShareBodyCode } = await import('../virtualRemoteEntry');
    const applyResolveShare = new Function('args', treeShakingResolveShareBodyCode) as (
      args: any
    ) => any;
    const selected = {
      treeShaking: { usedExports: ['Button', 'Input', 'Select'], get: vi.fn() },
    };
    const originalResult = { shared: selected, useTreesShaking: true };
    const args = applyResolveShare({
      shareInfo: {
        treeShaking: {
          mode: 'runtime-infer',
          usedExports: ['Button', 'Input'],
        },
      },
      resolver: () => originalResult,
    });

    expect(args.resolver()).toBe(originalResult);
  });

  it('does not wrap the resolver for a non-tree-shaking consumer', async () => {
    const { treeShakingResolveShareBodyCode } = await import('../virtualRemoteEntry');
    const applyResolveShare = new Function('args', treeShakingResolveShareBodyCode) as (
      args: any
    ) => any;
    const resolver = vi.fn(() => ({ shared: {}, useTreesShaking: false }));

    const args = applyResolveShare({ shareInfo: {}, resolver });

    expect(args.resolver).toBe(resolver);
  });

  it('orders React before shared packages that evaluate React APIs', async () => {
    const share = (name: string) => ({
      name,
      version: '19.2.4',
      scope: 'default',
      shareConfig: { singleton: true, strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/react-consumer': share('@repro/react-consumer'),
      react: share('react'),
    });

    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/react-consumer', normalizedOptionsMock);
    mod.addUsedShares('react', normalizedOptionsMock);

    const localMap = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    const hostInit = hostInitWithBatches(mod, 'serve');

    expect(localMap.indexOf('"react":')).toBeLessThan(localMap.indexOf('"@repro/react-consumer":'));
    expect(hostInit).toContain(
      'const __mfHostInitShareBatches = [["react"],["@repro/react-consumer"]]'
    );
  });

  it('lists still-unseeded share wrappers for the build bootstrap outside hostInit', async () => {
    const share = (name: string, importFalse = false) => ({
      name,
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        ...(importFalse ? { import: false as const } : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      react: share('react'),
      '@repro/host-only': share('@repro/host-only', true),
      '@repro/react-consumer': share('@repro/react-consumer'),
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);
    mod.addUsedShares('@repro/host-only', normalizedOptionsMock);
    mod.addUsedShares('@repro/react-consumer', normalizedOptionsMock);

    const buildCode = mod.generatePendingSharesCode('build', normalizedOptionsMock);
    // Wrappers of shares with a local fallback are listed; an import:false share has nothing to seed.
    expect(buildCode).toContain(
      'const __mfPendingShareImports = [["react", () => import("virtual:loadShare:react")], ["@repro/react-consumer", () => import("virtual:loadShare:@repro/react-consumer")]];'
    );
    expect(buildCode).toContain('export async function preloadPendingShares()');
    expect(buildCode).toContain(
      'if (__mfReadSharedCache(__mfModuleCache.share, cacheDescriptor) !== undefined) return;'
    );

    const serveCode = mod.generatePendingSharesCode('serve', normalizedOptionsMock);
    expect(serveCode).toContain('const __mfPendingShareImports = [];');

    // hostInit itself stays free of wrapper references (remote-entry isolation).
    const hostInit = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );
    expect(hostInit).not.toContain('__loadShare__');
    expect(hostInit).not.toContain('preloadPendingShares');
  });

  it('lists concrete pending wrappers configured through a shared wildcard', async () => {
    normalizedSharedMock.mockReturnValue({
      'react/': {
        name: 'react/',
        version: '19.2.4',
        scope: 'default',
        shareConfig: { singleton: true, strictVersion: false },
      },
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react/jsx-runtime', normalizedOptionsMock);

    const buildCode = mod.generatePendingSharesCode('build', normalizedOptionsMock);

    expect(buildCode).toContain(
      'const __mfPendingShareImports = [["react/jsx-runtime", () => import("virtual:loadShare:react/jsx-runtime")]];'
    );
  });

  it('preloads react-dom/client when the shared key collapsed from react-dom/', async () => {
    const share = (name: string, importFalse = false) => ({
      name,
      version: '19.2.4',
      scope: 'default',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        ...(importFalse ? { import: false as const } : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      'react-dom': share('react-dom'),
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom', normalizedOptionsMock);
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    const buildCode = mod.generatePendingSharesCode('build', normalizedOptionsMock);

    expect(buildCode).toContain(
      '["react-dom/client", () => import("virtual:loadShare:react-dom/client")]'
    );
  });

  it('preloads an entry-injected remote react-dom/client before the subpath is materialized', async () => {
    const share = (name: string) => ({
      name,
      version: '19.2.4',
      scope: 'default',
      shareConfig: { singleton: true, strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      react: share('react'),
      'react-dom': share('react-dom'),
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const remoteOptions = {
      name: 'remote',
      exposes: { './App': './src/App.jsx' },
      hostInitInjectLocation: 'entry' as const,
      shared: normalizedSharedMock(),
    };
    const buildCode = mod.generatePendingSharesCode('build', remoteOptions as any);

    expect(buildCode).toContain(
      '["react-dom/client", () => import("virtual:loadShare:react-dom/client")]'
    );
    expect(buildCode).toContain('const __mfRendererShare = "react-dom/client";');
    expect(buildCode).toContain('const __mfRendererParent = "react-dom";');
    expect(buildCode).toContain('pkg !== __mfRendererShare');
    expect(mod.generatePendingSharesCode('serve', remoteOptions as any)).toContain(
      'const __mfPendingShareImports = [];'
    );

    const hostOptions = {
      name: 'host',
      remotes: { remote: { type: 'module', name: 'remote', entry: '/remoteEntry.js' } },
      hostInitInjectLocation: 'entry' as const,
      shared: normalizedSharedMock(),
    };
    const hostCode = mod.generatePendingSharesCode('build', hostOptions as any);
    const hostImports = hostCode.slice(
      hostCode.indexOf('const __mfPendingShareImports'),
      hostCode.indexOf('export async function preloadPendingShares')
    );
    expect(hostImports).not.toContain('react-dom/client');
  });

  it('does not preload react-dom/client from an import:false react-dom share', async () => {
    normalizedSharedMock.mockReturnValue({
      'react-dom': {
        name: 'react-dom',
        version: '19.2.4',
        scope: 'default',
        shareConfig: { singleton: true, strictVersion: false, import: false },
      },
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    const buildCode = mod.generatePendingSharesCode('build', {
      name: 'remote',
      exposes: { './App': './src/App.jsx' },
      hostInitInjectLocation: 'entry',
      shared: normalizedSharedMock(),
    } as any);

    const imports = buildCode.slice(
      buildCode.indexOf('const __mfPendingShareImports'),
      buildCode.indexOf('export async function preloadPendingShares')
    );
    expect(imports).toContain('const __mfPendingShareImports = [];');
  });

  it('does not preload an implicit subpath from a bare shared package', async () => {
    normalizedSharedMock.mockReturnValue({
      lit: {
        name: 'lit',
        version: '3.0.0',
        scope: 'default',
        shareConfig: { singleton: true, strictVersion: false },
      },
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('lit/decorators.js', normalizedOptionsMock);

    const buildCode = mod.generatePendingSharesCode('build', normalizedOptionsMock);

    expect(buildCode).toContain('const __mfPendingShareImports = [];');
    expect(buildCode).not.toContain('virtual:loadShare:lit/decorators.js');
  });

  it('leaves eager shares out of the build bootstrap: they are already static imports', async () => {
    const share = (name: string, eager = false) => ({
      name,
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        ...(eager ? { eager: true } : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      react: share('react'),
      'eager-shared': share('eager-shared', true),
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);
    mod.addUsedShares('eager-shared', normalizedOptionsMock);

    const localMap = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    const buildCode = mod.generatePendingSharesCode('build', normalizedOptionsMock);

    // The import map already imports the eager share statically, so it is evaluated before the entry
    // either way; seeding it as well would only make it a dynamic entry, and so a chunk of its own.
    expect(localMap).toContain('from "virtual:prebuild:eager-shared";');
    expect(buildCode).toContain(
      'const __mfPendingShareImports = [["react", () => import("virtual:loadShare:react")]];'
    );
    expect(buildCode).not.toContain('virtual:loadShare:eager-shared');
  });

  it("keeps a sibling host's cached singleton and negotiates one host at a time", async () => {
    normalizedSharedMock.mockReturnValue({
      react: {
        name: 'react',
        version: '19.2.0',
        scope: 'default',
        shareConfig: { singleton: true, strictVersion: false },
      },
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const hostInit = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );

    // Hosts on one page share the module cache: a later host must not swap the
    // singleton another host's react-dom is already bound to.
    expect(hostInit).toContain(
      'if ((runtime.options?.remotes || []).some((remote) => remote.name === owner)) return false;'
    );
    expect(hostInit).toContain('__mfPinnedShareOwners.add(owner);');
    expect(hostInit.indexOf('if (__mfKeepsCachedSingleton()) return;')).toBeLessThan(
      hostInit.indexOf('await runtime.loadShare(pkg')
    );
    // Also after a load: the sibling may have seeded it in the meantime.
    expect(hostInit).toMatch(
      /if \(factory === false\) return;\s*if \(__mfKeepsCachedSingleton\(\)\) return;/
    );
    expect(hostInit.indexOf('await __mfPreviousHostShareInit;')).toBeLessThan(
      hostInit.indexOf('for (const __mfHostInitShareBatch of __mfHostInitShareBatches)')
    );
    expect(hostInit).toContain('__mfReleaseHostShareInit();');
  });

  it('keeps the owner of a provider another container initialized first', async () => {
    const mod = await import('../virtualRemoteEntry');
    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    // The provider-init map is page-wide, so the awaited module may be another
    // container's; it already seeded the cache under its own name. Keep that owner,
    // but still flag this container's provider eager for the same-version tie (#1333).
    const seed = code.slice(code.indexOf('const resolved = await __mfInitializeProviderOnce('));
    const keepOwner = seed.indexOf(
      'if (__mfReadSharedCache(__mfModuleCache.share, cacheDescriptor) !== undefined) return;'
    );
    expect(keepOwner).toBeGreaterThan(seed.indexOf('provider.eager = true;'));
    expect(keepOwner).toBeLessThan(
      seed.indexOf(
        '__mfWriteSharedCache(__mfModuleCache.share, cacheDescriptor, exportModule, mfName);'
      )
    );
  });

  it('orders React package roots before their subpath shares', async () => {
    const share = (name: string) => ({
      name,
      version: '18.3.1',
      scope: 'default',
      shareConfig: { singleton: true, strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      'react/jsx-runtime': share('react/jsx-runtime'),
      react: share('react'),
      'react-dom/client': share('react-dom/client'),
      'react-dom': share('react-dom'),
    });

    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react/jsx-runtime', normalizedOptionsMock);
    mod.addUsedShares('react', normalizedOptionsMock);
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);
    mod.addUsedShares('react-dom', normalizedOptionsMock);

    const hostInit = hostInitWithBatches(mod, 'serve');
    const batchesMarker = 'const __mfHostInitShareBatches = ';
    const batchesStart = hostInit.indexOf(batchesMarker);
    const batchesLineEnd = hostInit.indexOf('\n', batchesStart);
    const batchesSource =
      batchesStart === -1 || batchesLineEnd === -1
        ? '[]'
        : hostInit.slice(batchesStart + batchesMarker.length, batchesLineEnd).trim();
    const batches = JSON.parse(
      batchesSource.endsWith(';') ? batchesSource.slice(0, -1) : batchesSource
    ) as string[][];
    const order = batches.flat();

    expect(order.indexOf('react')).toBeLessThan(order.indexOf('react/jsx-runtime'));
    expect(order.indexOf('react-dom')).toBeLessThan(order.indexOf('react-dom/client'));
    // react and react-dom have no dependency relationship, so they batch together.
    expect(batches[0]).toEqual(expect.arrayContaining(['react', 'react-dom']));
  });

  it('materializes local shares after the packages they may import and after the local shares they import', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const root = mkdtempSync(path.join(tmpdir(), 'mf-local-shares-'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(
      path.join(root, 'src', 'slice.ts'),
      "import { createSlice } from '@reduxjs/toolkit';\nexport const counter = createSlice({ name: 'counter', initialState: 0, reducers: {} });\n"
    );
    writeFileSync(
      path.join(root, 'src', 'store.ts'),
      "import { configureStore } from '@reduxjs/toolkit';\nimport { counter } from 'app/slice';\nexport default configureStore({ reducer: counter.reducer });\n"
    );
    localShareFilesMock['app/slice'] = path.join(root, 'src', 'slice.ts');
    localShareFilesMock['app/store'] = path.join(root, 'src', 'store.ts');
    const share = (name: string) => ({
      name,
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      'app/store': share('app/store'),
      'app/slice': share('app/slice'),
      redux: share('redux'),
      '@reduxjs/toolkit': share('@reduxjs/toolkit'),
    });

    try {
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('app/store', normalizedOptionsMock);
      mod.addUsedShares('app/slice', normalizedOptionsMock);
      mod.addUsedShares('redux', normalizedOptionsMock);
      mod.addUsedShares('@reduxjs/toolkit', normalizedOptionsMock);

      const hostInit = hostInitWithBatches(mod, 'serve');
      const batchesMarker = 'const __mfHostInitShareBatches = ';
      const batchesStart = hostInit.indexOf(batchesMarker);
      expect(batchesStart).not.toBe(-1);
      const batchesLineEnd = hostInit.indexOf('\n', batchesStart);
      const batchesSource = hostInit
        .slice(batchesStart + batchesMarker.length, batchesLineEnd)
        .trim();
      const batches = JSON.parse(
        batchesSource.endsWith(';') ? batchesSource.slice(0, -1) : batchesSource
      ) as string[][];

      // The project files have no package.json: every package share comes first, then the
      // slice, then the store that imports it (see #1507).
      expect(batches).toEqual([
        expect.arrayContaining(['redux', '@reduxjs/toolkit']),
        ['app/slice'],
        ['app/store'],
      ]);
      expect(batches[0]).toHaveLength(2);
    } finally {
      delete localShareFilesMock['app/slice'];
      delete localShareFilesMock['app/store'];
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('materializes the local shares a materialized local share imports', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const root = mkdtempSync(path.join(tmpdir(), 'mf-local-shares-'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src', 'slice.ts'), 'export const counter = 1;\n');
    writeFileSync(
      path.join(root, 'src', 'store.ts'),
      "import { counter } from 'app/slice';\nexport default counter;\n"
    );
    localShareFilesMock['app/slice'] = path.join(root, 'src', 'slice.ts');
    localShareFilesMock['app/store'] = path.join(root, 'src', 'store.ts');
    const share = (name: string) => ({
      name,
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      'app/store': share('app/store'),
      'app/slice': share('app/slice'),
    });

    try {
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      // Only the store has been seen imported by the dev scanner; the slice is imported by the store's source.
      mod.addUsedShares('app/store', normalizedOptionsMock);
      mod.addConfiguredShare('app/slice', normalizedOptionsMock);

      const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);
      // The flags come before the nested `get()` of each entry, so stay inside the entry.
      expect(code).toMatch(/"app\/store": \{[^{}]*materialize: true,/);
      expect(code).toMatch(/"app\/slice": \{[^{}]*materialize: true,/);
    } finally {
      delete localShareFilesMock['app/slice'];
      delete localShareFilesMock['app/store'];
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses auto-detected workspace import path in localSharedImportMap', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('transitive-no-override', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain(
      'let pkg = await import("/workspace/packages/transitive-no-override/dist/index.js");'
    );
    expect(code).not.toContain('virtual:prebuild:transitive-no-override');
  });

  it('uses public name in generated shared records', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('from: "host"');
    expect(code).not.toContain('from: "__mfe_internal__host"');
  });

  it('emits requiredVersion: false in generated shared records', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('unconstrained', normalizedOptionsMock);

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('requiredVersion: false');
  });

  it('writes host auto init before init', async () => {
    hasPackageDependencyMock.mockImplementation((pkg: string) => {
      return pkg === 'vinext';
    });

    const mod = await import('../virtualRemoteEntry');

    mod.writeHostAutoInit('virtual:test-remote-entry', 'build', normalizedOptionsMock);

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = getLastCallFirstArg<string>(writeSyncSpy);

    expect(generatedCode).toContain(
      'const remoteEntry = await import("virtual:test-remote-entry");'
    );
    expect(generatedCode).toContain('await remoteEntry.init();');
    expect(generatedCode).not.toContain('.then(remoteEntry.init)');
    expect(generatedCode).not.toContain('.catch(remoteEntry.init)');
  });

  it('keeps shares registered on the runtime before initShareScopeMap', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toContain('const __mfKeepRegisteredShares = (scopeName, scope) => {');
    expect(code).toContain('Object.entries(initRes.shareScopeMap?.[scopeName] || {})');
    expect(code).toContain('if (!provider || provider.get === usedShared[pkg]?.get) continue;');
    expect(code).toContain('if (target[version] === undefined) target[version] = provider;');
    expect(code).toContain(
      'const __mfGetRuntimeShareScope = (scopeName, hostScope) => {\n      __mfKeepRegisteredShares(scopeName, hostScope);'
    );
    expect(code.indexOf('const initRes = runtimeInit({')).toBeLessThan(
      code.indexOf(
        "initRes.initShareScopeMap(\n      'default',\n      __mfGetRuntimeShareScope('default', shared)"
      )
    );
  });

  it('skips host init loadShare for import:false shares without a foreign provider', async () => {
    normalizedSharedMock.mockReturnValue({
      'host-only': {
        name: 'host-only',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { import: false, singleton: true, requiredVersion: '*', strictVersion: false },
      },
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('host-only', normalizedOptionsMock);

    const hostInit = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );

    expect(hostInit).toContain('if (share.shareConfig?.import === false) {');
    expect(hostInit).toContain('__mfHasUsableProvider(');
    expect(hostInit).toContain('__mfSelectSharedProvider(');
    expect(hostInit).toContain('([, provider]) => provider?.shareConfig?.import !== false');
    expect(hostInit.indexOf('if (share.shareConfig?.import === false) {')).toBeLessThan(
      hostInit.indexOf('await runtime.loadShare(pkg, {')
    );
  });

  describe('import:false shares provided by sibling federation instances', () => {
    const consumeOnly = {
      name: 'shared-lib',
      from: 'consumer',
      version: '1.0.0',
      scope: ['default'],
      shareConfig: { singleton: true, requiredVersion: '*', strictVersion: false, import: false },
      get: async () => {
        throw new Error('must be provided by host');
      },
    };
    const siblingProvider = {
      version: '1.0.0',
      scope: ['default'],
      from: 'standaloneProvider',
      shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
      get: async () => () => ({ hello: 'from sibling' }),
    };
    const nonSingletonConsumeOnly = {
      ...consumeOnly,
      shareConfig: {
        ...consumeOnly.shareConfig,
        singleton: false,
        requiredVersion: '^1.0.0',
      },
    };
    let originalFederation: unknown;
    let originalInstances: unknown;
    beforeEach(() => {
      originalFederation = (globalThis as any).__FEDERATION__;
      originalInstances = originalFederation && (originalFederation as any).__INSTANCES__;
    });
    afterEach(() => {
      if (originalFederation === undefined) delete (globalThis as any).__FEDERATION__;
      else (originalFederation as any).__INSTANCES__ = originalInstances;
    });

    async function runHostInit(
      ownScope: Record<string, unknown>,
      instances: unknown[],
      loadShare: ReturnType<typeof vi.fn>,
      share = consumeOnly
    ) {
      normalizedSharedMock.mockReturnValue({ 'shared-lib': share });
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('shared-lib', normalizedOptionsMock);
      const code = hostInitWithBatches(mod, 'build');
      const batchesMarker = 'const __mfHostInitShareBatches = ';
      const batchesStart = code.indexOf(batchesMarker);
      expect(batchesStart).not.toBe(-1);
      const loopCode = code.slice(batchesStart, code.indexOf('return runtime;', batchesStart));

      const runtime = {
        shareScopeMap: { default: { 'shared-lib': ownScope } },
        loadShare,
      };
      ((globalThis as any).__FEDERATION__ ||= {}).__INSTANCES__ = [...instances, runtime];
      const cache: Record<string, unknown> = {};
      await new AsyncFunction(
        'usedShared',
        'runtime',
        '__mfModuleCache',
        '__mfGetSharedCacheDescriptor',
        '__mfReadSharedCache',
        '__mfReadSharedCacheOwner',
        '__mfWriteSharedCache',
        '__mfNormalizeRuntimeShare',
        'runtimeShare',
        loopCode
      )(
        { 'shared-lib': share },
        runtime,
        { share: cache },
        (pkg: string) => ({ canonical: `default:${pkg}` }),
        (store: Record<string, unknown>, d: { canonical: string }) => store[d.canonical],
        () => undefined,
        (store: Record<string, unknown>, d: { canonical: string }, value: unknown) => {
          store[d.canonical] = value;
        },
        (m: unknown) => m,
        (await import('@module-federation/runtime/helpers')).share
      );
      return { runtime, cache };
    }

    it('adopts the provider of an already initialized sibling instance and loads it', async () => {
      const loadShare = vi.fn(async (pkg: string) => {
        const provider = Object.values(
          (globalThis as any).__FEDERATION__.__INSTANCES__.at(-1).shareScopeMap.default[pkg]
        ).find((p: any) => p.shareConfig.import !== false) as typeof siblingProvider;
        return provider.get();
      });
      const sibling = {
        options: { name: 'standaloneProvider' },
        shareScopeMap: { default: { 'shared-lib': { '1.0.0': siblingProvider } } },
      };

      const { runtime, cache } = await runHostInit({ '1.0.0': consumeOnly }, [sibling], loadShare);

      expect(loadShare).toHaveBeenCalledWith('shared-lib', expect.anything());
      expect(runtime.shareScopeMap.default['shared-lib']['1.0.0']).toBe(siblingProvider);
      expect(cache['default:shared-lib']).toEqual({ hello: 'from sibling' });
    });

    it('adopts a compatible sibling provider when an incompatible local provider exists', async () => {
      const loadShare = vi.fn(async () => siblingProvider.get());
      const incompatibleLocalProvider = {
        ...siblingProvider,
        version: '2.0.0',
        from: 'runtime-plugin',
      };
      const sibling = {
        options: { name: 'standaloneProvider' },
        shareScopeMap: { default: { 'shared-lib': { '1.0.0': siblingProvider } } },
      };

      const { runtime, cache } = await runHostInit(
        { '1.0.0': nonSingletonConsumeOnly, '2.0.0': incompatibleLocalProvider },
        [sibling],
        loadShare,
        nonSingletonConsumeOnly
      );

      expect(loadShare).toHaveBeenCalledWith('shared-lib', expect.anything());
      expect(runtime.shareScopeMap.default['shared-lib']['1.0.0']).toBe(siblingProvider);
      expect(runtime.shareScopeMap.default['shared-lib']['2.0.0']).toBe(incompatibleLocalProvider);
      expect(cache['default:shared-lib']).toEqual({ hello: 'from sibling' });
    });

    it('does not cache a failed import:false share load', async () => {
      const loadShare = vi.fn(async () => false);
      const compatibleLocalProvider = {
        ...siblingProvider,
        from: 'runtime-plugin',
      };

      const { cache } = await runHostInit(
        { '1.0.0': compatibleLocalProvider },
        [],
        loadShare,
        nonSingletonConsumeOnly
      );

      expect(loadShare).toHaveBeenCalledTimes(1);
      expect(cache).toEqual({});
    });

    it('keeps the adopted provider when loadShare re-registers the own stub over it (#1311)', async () => {
      const ownStub = { ...consumeOnly };
      const sibling = {
        options: { name: 'StandaloneProvider' },
        shareScopeMap: { default: { 'shared-lib': { '1.0.0': siblingProvider } } },
      };
      let afterRegisterShare: ((args: Record<string, unknown>) => void) | undefined;
      let runtimeRef: any;
      const loadShare = vi.fn(async (pkg: string) => {
        // runtime-core initializeSharing(): the unloaded provider loses the
        // same-version slot because 'consumer' > 'StandaloneProvider'.
        const versions = runtimeRef.shareScopeMap.default[pkg];
        const previousShared = versions['1.0.0'];
        versions['1.0.0'] = ownStub;
        afterRegisterShare?.({
          pkgName: pkg,
          scope: 'default',
          shared: ownStub,
          previousShared,
          registeredShared: versions['1.0.0'],
        });
        const provider = Object.values(versions).find(
          (p: any) => p.shareConfig.import !== false
        ) as typeof siblingProvider | undefined;
        if (!provider) throw new Error('must be provided by host');
        return provider.get();
      });
      const sharedHandler = {
        hooks: {
          lifecycle: {
            afterRegisterShare: {
              on: (fn: typeof afterRegisterShare) => {
                afterRegisterShare = fn;
              },
            },
          },
        },
      };

      normalizedSharedMock.mockReturnValue({ 'shared-lib': consumeOnly });
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('shared-lib', normalizedOptionsMock);
      const code = hostInitWithBatches(mod, 'build');
      const batchesMarker = 'const __mfHostInitShareBatches = ';
      const batchesStart = code.indexOf(batchesMarker);
      const loopCode = code.slice(batchesStart, code.indexOf('return runtime;', batchesStart));
      const { share: runtimeShare } = await import('@module-federation/runtime/helpers');
      runtimeRef = {
        shareScopeMap: { default: { 'shared-lib': { '1.0.0': ownStub } } },
        loadShare,
        sharedHandler,
      };
      ((globalThis as any).__FEDERATION__ ||= {}).__INSTANCES__ = [sibling, runtimeRef];
      const cache: Record<string, unknown> = {};
      await new AsyncFunction(
        'usedShared',
        'runtime',
        '__mfModuleCache',
        '__mfGetSharedCacheDescriptor',
        '__mfReadSharedCache',
        '__mfReadSharedCacheOwner',
        '__mfWriteSharedCache',
        '__mfNormalizeRuntimeShare',
        'runtimeShare',
        loopCode
      )(
        { 'shared-lib': consumeOnly },
        runtimeRef,
        { share: cache },
        (pkg: string) => ({ canonical: `default:${pkg}` }),
        (store: Record<string, unknown>, d: { canonical: string }) => store[d.canonical],
        () => undefined,
        (store: Record<string, unknown>, d: { canonical: string }, value: unknown) => {
          store[d.canonical] = value;
        },
        (m: unknown) => m,
        runtimeShare
      );

      expect(afterRegisterShare).toBeDefined();
      expect(runtimeRef.shareScopeMap.default['shared-lib']['1.0.0']).toBe(siblingProvider);
      expect(cache['default:shared-lib']).toEqual({ hello: 'from sibling' });
    });

    it('still skips loadShare when no instance provides the share', async () => {
      const loadShare = vi.fn();
      const siblingWithOwnStub = {
        options: { name: 'other' },
        shareScopeMap: {
          default: { 'shared-lib': { '0.0.0': { ...consumeOnly, from: 'other' } } },
        },
      };

      const { runtime, cache } = await runHostInit(
        { '1.0.0': consumeOnly },
        [siblingWithOwnStub],
        loadShare
      );

      expect(loadShare).not.toHaveBeenCalled();
      expect(Object.keys(runtime.shareScopeMap.default['shared-lib'])).toEqual(['1.0.0']);
      expect(cache).toEqual({});
    });

    it('keeps a provider already registered in its own scope over sibling providers', async () => {
      const ownProvider = {
        ...siblingProvider,
        version: '2.0.0',
        from: 'runtime-plugin',
        get: async () => () => ({ hello: 'from registerShared' }),
      };
      const loadShare = vi.fn(async () => ownProvider.get());
      const sibling = {
        options: { name: 'standaloneProvider' },
        shareScopeMap: { default: { 'shared-lib': { '2.0.0': siblingProvider } } },
      };

      const { runtime, cache } = await runHostInit(
        { '1.0.0': consumeOnly, '2.0.0': ownProvider },
        [sibling],
        loadShare
      );

      expect(loadShare).toHaveBeenCalledTimes(1);
      expect(runtime.shareScopeMap.default['shared-lib']['2.0.0']).toBe(ownProvider);
      expect(cache['default:shared-lib']).toEqual({ hello: 'from registerShared' });
    });
  });

  it('initializes all configured provider share scopes in remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: ['default', 'scope1'],
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toContain('const shareScopeNames = Array.isArray(["default","scope1"])');
    expect(code).toContain(
      'async function init(shared = {}, initScope = [], remoteEntryInitOptions = {})'
    );
    expect(code).toContain(
      'remoteEntryInitOptions.shareScopeMap?.[scopeName] ?? (true ? (shared?.[scopeName] || {}) : shared)'
    );
    expect(code).toContain('const getShareScopeName = (pkg, share) =>');
    expect(code).toContain('return [...new Set([...configuredScopes, ...shareScopeNames])]');
    expect(code).toContain('getShareScope(getShareScopeName(pkg, usedShare))');
    expect(code).toContain('for (const shareScopeName of shareScopeNames)');
    expect(code).toContain(
      'initRes.initShareScopeMap(\n        shareScopeName,\n        __mfGetRuntimeShareScope(shareScopeName, scopeShare)\n      );'
    );
    expect(code).toContain('initRes.initializeSharing(shareScopeName');
  });

  it('mirrors resolved manifest snapshots under the real container name', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'loaded-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    const pluginCode = code.slice(
      code.indexOf('function __mfRealNameSnapshotPlugin()'),
      code.indexOf('const runtimeResolveShareHook =')
    );
    const plugin = new Function(`${pluginCode}; return __mfRealNameSnapshotPlugin();`)() as {
      afterLoadSnapshot: (args: { remoteSnapshot: Record<string, string> }) => unknown;
    };

    const manifestUrl = 'https://cdn.invalid/provider/mf-manifest.json';
    const moduleInfo: Record<string, unknown> = {
      [`__mfe_internal__host__mf_owner__1__alias:${manifestUrl}`]: {},
      // The provider's own entry, which shadows a real-name lookup.
      provider: { version: manifestUrl, remoteEntry: '' },
    };
    const federationGlobal = globalThis as { __FEDERATION__?: unknown };
    const hadFederationGlobal = '__FEDERATION__' in federationGlobal;
    const previous = federationGlobal.__FEDERATION__;
    federationGlobal.__FEDERATION__ = { moduleInfo };

    try {
      const remoteSnapshot = {
        globalName: 'provider',
        version: manifestUrl,
        remoteEntry: 'remoteEntry.js',
      };
      plugin.afterLoadSnapshot({ remoteSnapshot });
      expect(moduleInfo[`provider:${manifestUrl}`]).toBe(remoteSnapshot);

      plugin.afterLoadSnapshot({
        remoteSnapshot: { globalName: 'other', version: manifestUrl, remoteEntry: '' },
      });
      expect(`other:${manifestUrl}` in moduleInfo).toBe(false);

      plugin.afterLoadSnapshot({ remoteSnapshot: { ...remoteSnapshot } });
      expect(moduleInfo[`provider:${manifestUrl}`]).toBe(remoteSnapshot);
    } finally {
      if (hadFederationGlobal) {
        federationGlobal.__FEDERATION__ = previous;
      } else {
        delete federationGlobal.__FEDERATION__;
      }
    }
  });

  it('inlines a dedicated build-only initResolve bootstrap into remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toContain('const __mfResolveGlobalKey =');
    expect(code).toContain('const initResolve = __mfResolveState.initResolve;');
    expect(code).not.toContain('import { initResolve } from');
  });

  it('includes __VUE_HMR_RUNTIME__ shim in remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    // Shim must guard against existing runtime
    expect(code).toContain("if (typeof __VUE_HMR_RUNTIME__ === 'undefined')");
    // Shim must provide all three methods Vue's HMR expects
    expect(code).toContain(
      'globalThis.__VUE_HMR_RUNTIME__ = { createRecord() {}, rerender() {}, reload() {} }'
    );
    // Shim must appear before any imports so it's defined when component code executes
    const shimIndex = code.indexOf('__VUE_HMR_RUNTIME__');
    const importIndex = code.indexOf('import {init as runtimeInit');
    expect(shimIndex).toBeLessThan(importIndex);
  });

  it('retries transient shared init module loading failures in serve remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain('const shouldRetrySharedInitError = true &&');
    expect(code).toContain("message.includes('Importing a module script failed')");
    expect(code).toContain("message.includes('Outdated Optimize Dep')");
    expect(code).toContain('attempt >= 19');
    expect(code).toContain('await waitSharedInitRetry(250)');
  });

  it('does not retry shared init module loading failures in build remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toContain('const shouldRetrySharedInitError = false &&');
  });

  it('retries only the local import map, not initializeSharing, in serve remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    for (const shareScope of ['default', ['default', 'scope1']]) {
      const code = mod.generateRemoteEntry(
        {
          internalName: '__mfe_internal__host',
          name: 'host',
          filename: 'remoteEntry.js',
          remotes: {},
          shared: {},
          runtimePlugins: [],
          shareScope,
          shareStrategy: 'version-first',
        } as any,
        'virtual:exposes',
        'serve'
      );

      // Retrying initializeSharing() re-fetched an offline remote's manifest 20 times.
      expect(code.match(/(?<!function )retrySharedInit\(/g)).toHaveLength(1);
      expect(code).toContain('localSharedImportMapPromise = retrySharedInit(() => import(');
    }
  });

  it('clears the cached shared init promise in a rethrowing catch handler so a later call retries', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain('.catch((e) => { localSharedImportMapPromise = undefined; throw e; })');
  });

  it('loads local shared state lazily and bundles the exposes map into remoteEntry', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: { react: { shareConfig: {} } },
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toMatch(
      /localSharedImportMapPromise = retrySharedInit\(\(\) => import\("virtual:mf-localSharedImportMap:__mfe_internal__host__mf_owner__\d+"\)\)/
    );
    // The exposes map holds only dynamic imports, so a static import adds no
    // payload to the entry and saves consumers a serial request (#1292).
    expect(code).toContain('import __mfExposesMap from "virtual:exposes"');
    expect(code).not.toContain('import("virtual:exposes")');
    expect(code).toContain('const {usedShared, usedRemotes} = await getLocalSharedImportMap()');
    expect(code).toContain('const __mfGetPendingExternalSharedProvider =');
    expect(code).toContain('const exposesMap = await getExposesMap()');
    expect(code).toContain('const mfName = "host"');
    expect(code).toContain('await Promise.all(__mfModuleCache.pendingShareLoads)');
    expect(code).toContain('share.shareConfig?.import !== false');
    expect(code).toContain('const versionMap = shared?.[pkg]');
    expect(code.indexOf('share.shareConfig?.import !== false')).toBeLessThan(
      code.indexOf('initResolve(initRes)')
    );
    expect(code).toContain('const factory = await initRes.loadShare(pkg');
    expect(code).not.toContain('import exposesMap from');
    expect(code).not.toContain('import {usedShared, usedRemotes} from');
  });

  it('finishes init() before the sharing code when nothing is shared', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    const initializeSharing = code.indexOf('initRes.initializeSharing(');
    const finishInit = code.indexOf('initResolve(initRes)');
    const sharingCode = code.indexOf('const runtimeResolveShareHook');

    expect(initializeSharing).toBeGreaterThan(-1);
    expect(finishInit).toBeGreaterThan(initializeSharing);
    expect(sharingCode).toBeGreaterThan(finishInit);
  });

  it('loads the local shared map dynamically when a local eager share is configured', async () => {
    const mod = await import('../virtualRemoteEntry');
    const eagerShare = {
      name: 'eager-shared',
      version: '1.0.0',
      scope: 'default',
      from: '',
      shareConfig: { eager: true, import: undefined },
    };

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        remotes: {},
        shared: { 'eager-shared': eagerShare },
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toMatch(
      /retrySharedInit\(\(\) => import\("virtual:mf-localSharedImportMap:__mfe_internal__host__mf_owner__\d+"\)\)/
    );
    expect(code).not.toContain('__mfLocalSharedImportMap');
  });

  it('patches server-calc providers from Snapshot and coverage-caches runtime selections', async () => {
    const treeShare = {
      name: 'tree-shared',
      from: '',
      version: '19.2.4',
      scope: 'default',
      shareConfig: {
        singleton: false,
        requiredVersion: '^19.2.4',
        strictVersion: false,
        treeShaking: { mode: 'server-calc', usedExports: ['Button'] },
      },
    };
    normalizedSharedMock.mockReturnValue({ 'tree-shared': treeShare });
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    expect(code).toContain('getRemoteEntry');
    expect(code).toContain('global as runtimeGlobal');
    expect(code).toContain('name: "vite-tree-shaking-snapshot-plugin"');
    expect(code).toContain('secondarySharedTreeShakingEntry: entry');
    expect(code).toContain('treeShaking.mode !== "server-calc"');
    expect(code).toContain('if (status === 2 && (!entry || !name)) continue;');
    expect(code).toContain('type: fallbackType || "global"');
    expect(code).toContain('await shareEntry.init(origin);');
    expect(code).toContain('if (typeof fullFallbackGet === "function") return fullFallbackGet();');
    expect(code).toContain('__mfWriteTreeShakingSharedCache(');
    expect(code).toContain('treeShaking.providedExports');
    expect(code).toContain('if (!treeShaking) return;');
    expect(code).not.toContain('treeShaking.providedExports.length === 0) continue;');
    expect(code).toContain('const hasPartialProvider =');
    expect(code).toContain(
      'const providedExports = treeShaking.providedExports ?? treeShaking.usedExports ?? [];'
    );
    expect(code).not.toContain('treeShaking.providedExports.length > 0');
    expect(code).toContain('if (share.treeShaking || share.shareConfig?.import === false)');
    const materializedBridgeCall = code.indexOf(
      'await __mfBridgeMaterializedProvider(pkg, usedShare, initialShared[pkg]);'
    );
    const materializedPreSeedLoop = code.lastIndexOf(
      'for (const batch of __mfMaterializedShareBatches)',
      materializedBridgeCall
    );
    expect(code.slice(materializedPreSeedLoop, materializedBridgeCall)).toContain(
      'if (!usedShare || usedShare.materialize === false || usedShare.treeShaking) return;'
    );
    const aliasCacheLoop = code.indexOf(
      'for (const [pkg, share] of Object.entries(usedShared))',
      materializedBridgeCall
    );
    expect(code.slice(aliasCacheLoop, code.indexOf('const __mfSeedOrder ='))).toContain(
      'if (share.treeShaking) continue;'
    );
    expect(code).toContain(
      'plugins: [__mfSharePinLifecyclePlugin(), __mfRealNameSnapshotPlugin(), __mfTreeShakingSnapshotPlugin(),'
    );
  });

  it('coverage-caches runtime-infer partials even when provider coverage is empty', async () => {
    const treeShare = {
      name: 'tree-shared',
      from: '',
      version: '19.2.4',
      scope: 'default',
      shareConfig: {
        singleton: false,
        import: false,
        requiredVersion: '^19.2.4',
        strictVersion: false,
        treeShaking: { mode: 'runtime-infer', usedExports: [] },
      },
    };
    normalizedSharedMock.mockReturnValue({ 'tree-shared': treeShare });
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    const treeResolutionStart = code.indexOf('// Resolve tree-enabled shares through the Runtime');
    const treeResolutionEnd = code.indexOf(
      'const __mfResolveImportFalseShared =',
      treeResolutionStart
    );
    const treeResolutionCode = code.slice(treeResolutionStart, treeResolutionEnd);
    const genericWrite = vi.fn();
    const treeWrite = vi.fn();
    const selectionWrite = vi.fn();
    const partial = { Button: 'partial' };

    await new Function(
      'initRes',
      'usedShared',
      '__mfModuleCache',
      '__mfGetSharedCacheDescriptor',
      '__mfWriteSharedCache',
      '__mfWriteTreeShakingSharedCache',
      '__mfWriteTreeShakingSharedSelection',
      'mfName',
      `return (async () => {
        ${treeResolutionCode}
        await __mfResolveTreeShakingShared('tree-shared', usedShared['tree-shared']);
      })();`
    )(
      { loadShare: async () => () => partial },
      {
        'tree-shared': {
          ...treeShare,
          scope: ['default'],
          treeShaking: {
            mode: 'runtime-infer',
            status: 1,
            usedExports: [],
            providedExports: [],
          },
        },
      },
      { share: {} },
      () => ({ canonical: 'default:tree-shared@19.2.4' }),
      genericWrite,
      treeWrite,
      selectionWrite,
      'remote'
    );

    expect(genericWrite).not.toHaveBeenCalled();
    expect(treeWrite).toHaveBeenCalledWith(
      {},
      { canonical: 'default:tree-shared@19.2.4' },
      [],
      partial
    );
    expect(selectionWrite).toHaveBeenCalledWith(
      {},
      { canonical: 'default:tree-shared@19.2.4' },
      'remote',
      partial
    );
    const importFalseFallback = code.slice(treeResolutionEnd, code.indexOf('initResolve(initRes)'));
    expect(importFalseFallback).toContain('if (share.treeShaking) {');
    expect(importFalseFallback).toContain('__mfWriteTreeShakingSharedCache(');
    expect(importFalseFallback).toContain('__mfWriteTreeShakingSharedSelection(');
  });

  it('includes remote aliases in version-first remoteEntry initialization', async () => {
    normalizedRemotesMock.mockReturnValue({
      catalog: {
        entryGlobalName: 'catalog',
        name: 'catalogContainer',
        type: 'module',
        entry: 'http://localhost:4174/remoteEntry.js',
      },
    });
    usedRemotesMapMock.mockReturnValue({ catalog: new Set(['catalog/Button']) });
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('"alias":"catalog"');
    expect(code).toMatch(/"name":"[^"]+__mf_owner__\d+__catalog"/);
  });

  it('includes version-first remotes registered without imported modules', async () => {
    normalizedRemotesMock.mockReturnValue({
      catalog: {
        entryGlobalName: 'catalog',
        name: 'catalogContainer',
        type: 'module',
        entry: 'http://localhost:4174/remoteEntry.js',
      },
    });
    usedRemotesMapMock.mockReturnValue({ catalog: new Set() });
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateLocalSharedImportMap(normalizedOptionsMock);

    expect(code).toContain('"alias":"catalog"');
    expect(code).toMatch(/"name":"[^"]+__mf_owner__\d+__catalog"/);
  });

  it('does not eagerly preload remotes during host auto init', async () => {
    usedRemotesMapMock.mockReturnValue({
      remote: new Set(['remote', 'remote/remote-app']),
    });
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );

    expect(code).not.toContain('runtime.loadRemote(');
  });

  it.each(['version-first', 'loaded-first'] as const)(
    'keeps a scoped %s build init when host auto init re-enters a dual-role container',
    async (shareStrategy) => {
      const mod = await import('../virtualRemoteEntry');
      const code = mod.generateRemoteEntry(
        {
          internalName: '__mfe_internal__mid',
          name: 'mid',
          filename: 'remoteEntry.js',
          exposes: { './probe': './probe.js' },
          remotes: {
            leaf: {
              name: 'leaf',
              entry: 'http://localhost:4173/remoteEntry.js',
              type: 'module',
            },
          },
          shared: {},
          runtimePlugins: [],
          shareScope: 'default',
          shareStrategy,
        } as any,
        'virtual:exposes',
        'build'
      );

      expect(code).toContain('if (shared === undefined && __mfInitPromise)');
      expect(code).toContain('export { __mfGuardedInit as init, getExposes as get }');
      const guardStart = code.indexOf('let __mfInitPromise;');
      const guardEnd = code.indexOf('export { __mfGuardedInit', guardStart);
      const guardCode = code.slice(guardStart, guardEnd);
      expect(guardCode).toContain('init(shared, initScope, remoteEntryInitOptions)');
      const scopedInit = Promise.resolve({ shareScopeMap: { default: {} } });
      const init = vi.fn(() => scopedInit);
      const guardedInit = new Function('init', `${guardCode}; return __mfGuardedInit;`)(init);
      const initScope: unknown[] = [];
      const remoteEntryInitOptions = { shareScopeMap: { default: {} } };

      expect(guardedInit({ react: {} }, initScope, remoteEntryInitOptions)).toBe(scopedInit);
      expect(guardedInit()).toBe(scopedInit);
      expect(init).toHaveBeenCalledOnce();
      expect(init).toHaveBeenCalledWith({ react: {} }, initScope, remoteEntryInitOptions);
      expect(guardCode).not.toContain('await ');
    }
  );

  it('keeps the cached build init when a circular re-entrant init is skipped', async () => {
    const mod = await import('../virtualRemoteEntry');
    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remoteA',
        name: 'remoteA',
        filename: 'index.js',
        exposes: { './x': './x.js' },
        remotes: {
          remoteB: {
            name: 'remoteB',
            entry: 'http://localhost:5102/index.js',
            type: 'module',
          },
        },
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );

    const guardStart = code.indexOf('let __mfInitPromise;');
    const guardEnd = code.indexOf('export { __mfGuardedInit', guardStart);
    const guardCode = code.slice(guardStart, guardEnd);
    const initRes = { shareScopeMap: { default: {} } };
    // second call re-enters through a remote cycle and is skipped by init's circular guard
    const init = vi.fn().mockResolvedValueOnce(initRes).mockResolvedValueOnce(undefined);
    const guardedInit = new Function('init', `${guardCode}; return __mfGuardedInit;`)(init);
    const shared = { react: {} };

    await expect(guardedInit(shared, [], {})).resolves.toBe(initRes);
    await expect(guardedInit(shared, ['remoteA'], {})).resolves.toBeUndefined();
    await expect(guardedInit()).resolves.toBe(initRes);
    expect(init).toHaveBeenCalledTimes(2);
  });

  it('does not preload generated subpath shares from a root shared package', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('lit/decorators.js', normalizedOptionsMock);

    const code = hostInitWithBatches(mod, 'build');

    expect(code).toContain('const __mfHostInitShareBatches');
    expect(code).toContain('"lit/decorators.js"');
  });

  it('loads the finalized local shared map for host auto init preloads', async () => {
    normalizedSharedMock.mockReturnValue({
      '@repro/core': {
        name: '@repro/core',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '^1.0.0',
          strictVersion: false,
        },
      },
      '@repro/shared-lib': {
        name: '@repro/shared-lib',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '^1.0.0',
          strictVersion: false,
        },
      },
      '@repro/shared-lib/media': {
        name: '@repro/shared-lib/media',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '^1.0.0',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/core', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib/media', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );

    expect(code).toContain(
      'const {usedShared, shareBatches} = await remoteEntry.getLocalSharedImportMap()'
    );
    // The map is generated after the build has resolved every share, hostInit before (#1630).
    expect(code).toContain('const __mfHostInitShareBatches = [...shareBatches];');
    expect(mod.generateLocalSharedImportMap(normalizedOptionsMock)).toContain(
      'const shareBatches = [["@repro/shared-lib/media"],["@repro/shared-lib"],["@repro/core"]];'
    );
    expect(code).toContain('for (const __mfHostInitShareBatch of __mfHostInitShareBatches)');
  });

  it('preloads independent shared packages in parallel during host auto init', async () => {
    const share = (name: string) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      'pkg-a': share('pkg-a'),
      'pkg-b': share('pkg-b'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('pkg-a', normalizedOptionsMock);
    mod.addUsedShares('pkg-b', normalizedOptionsMock);

    const code = hostInitWithBatches(mod, 'build');

    const batchesMarker = 'const __mfHostInitShareBatches = ';
    const batchesStart = code.indexOf(batchesMarker);
    expect(batchesStart).not.toBe(-1);
    const loopEnd = code.indexOf('return runtime;', batchesStart);
    const loopCode = code.slice(batchesStart, loopEnd);

    // pkg-a and pkg-b have no dependency relationship, so they must sit in
    // the same batch and load concurrently instead of one after another.
    expect(loopCode).toContain('await Promise.all(');

    const order: string[] = [];
    const resolvers: Record<string, (factory: () => unknown) => void> = {};
    const runtime = {
      loadShare: (pkg: string) => {
        order.push(`start:${pkg}`);
        return new Promise((resolve) => {
          resolvers[pkg] = resolve;
        }).then((factory) => {
          order.push(`end:${pkg}`);
          return factory;
        });
      },
    };

    const run = new AsyncFunction(
      'usedShared',
      'runtime',
      '__mfModuleCache',
      '__mfGetSharedCacheDescriptor',
      '__mfReadSharedCache',
      '__mfReadSharedCacheOwner',
      '__mfWriteSharedCache',
      '__mfNormalizeRuntimeShare',
      loopCode
    );

    const donePromise = run(
      { 'pkg-a': share('pkg-a'), 'pkg-b': share('pkg-b') },
      runtime,
      { share: {} },
      (pkg: string) => ({ canonical: pkg }),
      () => undefined,
      () => undefined,
      () => {},
      (m: unknown) => m
    );

    // Let both loadShare calls start before resolving either.
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['start:pkg-a', 'start:pkg-b']);

    resolvers['pkg-a'](() => ({}));
    resolvers['pkg-b'](() => ({}));
    await donePromise;

    expect(order).toEqual(['start:pkg-a', 'start:pkg-b', 'end:pkg-a', 'end:pkg-b']);
  });

  it('seeds package subpath shares and shared dependencies before their consumers', async () => {
    const shareItem = (name: string) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/core': shareItem('@repro/core'),
      '@repro/shared-lib': shareItem('@repro/shared-lib'),
      '@repro/shared-lib/media': shareItem('@repro/shared-lib/media'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/core', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib/media', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    const seedOrderMatch = code.match(/const __mfSeedOrder = (\[[^\]]*\]);/);
    expect(seedOrderMatch).not.toBeNull();
    const seedOrder = JSON.parse(seedOrderMatch![1]) as string[];

    // A package's modules can consume its own shared subpath exports through
    // self-referencing bare specifiers at module-evaluation time, so the
    // subpath must be cached before the package root is evaluated.
    expect(seedOrder.indexOf('@repro/shared-lib/media')).toBeLessThan(
      seedOrder.indexOf('@repro/shared-lib')
    );
    // Shared dependencies seed before their consumers (@repro/core depends
    // on @repro/shared-lib).
    expect(seedOrder.indexOf('@repro/shared-lib')).toBeLessThan(seedOrder.indexOf('@repro/core'));
    expect(code).toContain('const __mfSeedKeys = __mfSeedOrder.filter');
    expect(code).toContain('for (const batch of __mfSeedBatches) await Promise.all');
    expect(code).toContain('const providerKey = cacheDescriptor.canonical;');
  });

  it('materializes a shared subpath that only a shared dependency imports', async () => {
    const shareItem = (name: string) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
    });
    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__dependency_subpath',
      name: 'dependency-subpath-host',
      shared: {
        '@repro/core': shareItem('@repro/core'),
        '@repro/shared-lib': shareItem('@repro/shared-lib'),
        '@repro/shared-lib/media': shareItem('@repro/shared-lib/media'),
      },
    } as any;
    // The application imports @repro/core only. @repro/core depends on
    // @repro/shared-lib and its source imports @repro/shared-lib/media, so the
    // subpath has to be materialized along with the package root.
    mod.addConfiguredShare('@repro/shared-lib', options);
    mod.addConfiguredShare('@repro/shared-lib/media', options);
    mod.addUsedShares('@repro/core', options);

    const code = mod.generateLocalSharedImportMap(options);
    expect(code).toMatch(/"@repro\/shared-lib": \{[^}]*?materialize: true,/);
    expect(code).toMatch(/"@repro\/shared-lib\/media": \{[^}]*?materialize: true,/);
  });

  it('does not materialize an unused shared subpath of a shared dependency in a build', async () => {
    const shareItem = (name: string) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
    });
    const mod = await import('../virtualRemoteEntry');
    const options = {
      internalName: '__mfe_internal__dependency_subpath_build',
      name: 'dependency-subpath-build',
      shared: {
        '@repro/core': shareItem('@repro/core'),
        '@repro/shared-lib': shareItem('@repro/shared-lib'),
        '@repro/shared-lib/media': shareItem('@repro/shared-lib/media'),
      },
    } as any;
    mod.writeHostAutoInit(undefined, 'build', options);
    mod.addConfiguredShare('@repro/shared-lib', options);
    mod.addConfiguredShare('@repro/shared-lib/media', options);
    mod.addUsedShares('@repro/core', options);

    const code = mod.generateLocalSharedImportMap(options);
    expect(code).toMatch(/"@repro\/shared-lib": \{[^}]*?materialize: true,/);
    expect(code).toMatch(/"@repro\/shared-lib\/media": \{[^}]*?materialize: false,/);
  });

  it.each([
    [['@repro/zzz-dom']],
    // Shared only by subpaths, without the package root (#1705).
    [['@repro/zzz-dom/css', '@repro/zzz-dom/define']],
  ])('seeds optional peers shared as %j before their consumers', async (peerKeys) => {
    const shareItem = (name: string) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/aaa-optional-peer': shareItem('@repro/aaa-optional-peer'),
      ...Object.fromEntries(peerKeys.map((key) => [key, shareItem(key)])),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/aaa-optional-peer', normalizedOptionsMock);
    for (const key of peerKeys) mod.addUsedShares(key, normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    const batchesMatch = code.match(/const __mfSeedBatches = (\[.*?\]);\n/);
    expect(batchesMatch).not.toBeNull();
    // react-query lists react-dom only in peerDependenciesMeta but imports it at evaluation.
    expect(JSON.parse(batchesMatch![1])).toEqual([peerKeys, ['@repro/aaa-optional-peer']]);
  });

  it.each(['serve', 'build'] as const)(
    'rejects initPromise when a local seed fails (%s)',
    async (command) => {
      normalizedSharedMock.mockReturnValue({
        'pkg-a': {
          name: 'pkg-a',
          from: '',
          version: '1.0.0',
          scope: 'default',
          shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
        },
      });
      const mod = await import('../virtualRemoteEntry');

      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('pkg-a', normalizedOptionsMock);

      const code = mod.generateRemoteEntry(
        {
          internalName: '__mfe_internal__host',
          name: 'host',
          filename: 'remoteEntry.js',
          exposes: {},
          remotes: {},
          shared: normalizedSharedMock(),
          runtimePlugins: [],
          shareScope: 'default',
          shareStrategy: 'version-first',
        } as any,
        'virtual:exposes',
        command
      );

      expect(code).toMatch(/const \{ (?:initResolve, )?initReject \} = /);
      const seedCalls = code.match(/await __mfSeedLocalShared\([^)]*\)[^;]*;/g) ?? [];
      expect(seedCalls).toHaveLength(2);
      for (const call of seedCalls) expect(call).toContain('.catch(__mfRejectInit)');
    }
  );

  it('defers consumers of tree-enabled shares until the tree selection is cached', async () => {
    const shareItem = (name: string, treeShaking = false) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        ...(treeShaking
          ? { treeShaking: { mode: 'runtime-infer' as const, usedExports: ['value'] } }
          : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/core': shareItem('@repro/core'),
      '@repro/shared-lib': shareItem('@repro/shared-lib', true),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/core', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const calls: string[] = [];
    const state = { treeReady: false };
    const usedShared = {
      '@repro/shared-lib': {
        name: '@repro/shared-lib',
        version: '1.0.0',
        scope: ['default'],
        shareConfig: { singleton: true },
        treeShaking: { mode: 'runtime-infer', status: 1, usedExports: ['value'] },
        get: async () => {
          throw new Error('tree share must be resolved by the Runtime');
        },
      },
      '@repro/core': {
        name: '@repro/core',
        version: '1.0.0',
        scope: ['default'],
        shareConfig: { singleton: true },
        get: async () => {
          if (!state.treeReady) throw new Error('tree dependency was not ready');
          calls.push('@repro/core');
          return () => ({ value: 'core' });
        },
      },
    };

    await new Function(
      'usedShared',
      'state',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'host';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          const id = singleton || !version ? pkg : pkg + '@' + version;
          return { canonical: scopeName + ':' + id };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const treeSelections = Object.create(null);
        const __mfReadTreeShakingSharedSelection = (_cache, descriptor, consumer) =>
          treeSelections[descriptor.canonical + ':' + consumer];
        const __mfResolveTreeShakingShared = async () => {
          throw new Error('ready tree share should not resolve again');
        };
        const __mfResolveImportFalseShared = async () => {};
        ${seedCode}
        state.treeReady = true;
        treeSelections['default:@repro/shared-lib:host'] = { value: 'tree' };
        ${deferredResolutionCode}
      })();`
    )(usedShared, state);

    expect(calls).toEqual(['@repro/core']);
  });

  it('seeds tree dependents when a complete provider is in the generic cache', async () => {
    const shareItem = (name: string, treeShaking = false) => ({
      name,
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        ...(treeShaking
          ? { treeShaking: { mode: 'runtime-infer' as const, usedExports: ['value'] } }
          : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/core': shareItem('@repro/core'),
      '@repro/shared-lib': shareItem('@repro/shared-lib', true),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/core', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const state = { consumerLoads: 0, treeResolutions: 0 };
    const usedShared = {
      '@repro/shared-lib': {
        ...shareItem('@repro/shared-lib', true),
        scope: ['default'],
        treeShaking: { mode: 'runtime-infer', status: 0, usedExports: ['value'] },
        get: async () => {
          throw new Error('complete tree provider should already be cached');
        },
      },
      '@repro/core': {
        ...shareItem('@repro/core'),
        scope: ['default'],
        get: async () => {
          state.consumerLoads++;
          return () => ({ value: 'core' });
        },
      },
    };

    await new Function(
      'usedShared',
      'state',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'remote';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          const id = singleton || !version ? pkg : pkg + '@' + version;
          return { canonical: scopeName + ':' + id };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfResolveTreeShakingShared = async () => {
          state.treeResolutions++;
        };
        const __mfResolveImportFalseShared = async () => {};
        ${seedCode}
        __mfModuleCache.share['default:@repro/shared-lib'] = { value: 'complete-tree' };
        ${deferredResolutionCode}
      })();`
    )(usedShared, state);

    expect(state.treeResolutions).toBe(0);
    expect(state.consumerLoads).toBe(1);
  });

  it('resolves import:false dependencies before tree providers that consume them', async () => {
    const shareItem = (name: string, options: { importFalse?: boolean; tree?: boolean } = {}) => ({
      name,
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        ...(options.importFalse ? { import: false } : {}),
        ...(options.tree
          ? { treeShaking: { mode: 'runtime-infer' as const, usedExports: ['value'] } }
          : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/core': shareItem('@repro/core', { tree: true }),
      '@repro/shared-lib': shareItem('@repro/shared-lib', { importFalse: true }),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/core', normalizedOptionsMock);
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const order: string[] = [];
    const usedShared = {
      '@repro/shared-lib': {
        ...shareItem('@repro/shared-lib', { importFalse: true }),
        scope: ['default'],
      },
      '@repro/core': {
        ...shareItem('@repro/core', { tree: true }),
        scope: ['default'],
        treeShaking: { mode: 'runtime-infer', status: 1, usedExports: ['value'] },
      },
    };

    await new Function(
      'usedShared',
      'order',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const treeSelections = Object.create(null);
        const mfName = 'remote';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          const id = singleton || !version ? pkg : pkg + '@' + version;
          return { canonical: scopeName + ':' + id };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = (_cache, descriptor, consumer) =>
          treeSelections[descriptor.canonical + ':' + consumer];
        const __mfResolveImportFalseShared = async (pkg) => {
          order.push(pkg);
          __mfModuleCache.share['default:' + pkg] = { value: 'host-only' };
        };
        const __mfResolveTreeShakingShared = async (pkg) => {
          if (!__mfModuleCache.share['default:@repro/shared-lib']) {
            throw new Error('tree provider evaluated before its import:false dependency');
          }
          order.push(pkg);
          treeSelections['default:' + pkg + ':remote'] = { value: 'partial-tree' };
        };
        ${seedCode}
        ${deferredResolutionCode}
      })();`
    )(usedShared, order);

    expect(order).toEqual(['@repro/shared-lib', '@repro/core']);
  });

  it('resolves an import:false share during init even before the dev scanner has materialized it (#1090)', async () => {
    // Dev-only cold start: a cross-origin host requests remoteEntry.js before Vite's
    // resolveId has ever processed the exposed module's own import of the share, so
    // the share is configured but not yet materialized when this remoteEntry.js is
    // generated. Because import:false shares have no local fallback, init() must
    // still attempt to resolve them — otherwise the share is never seeded, and the
    // exposed module reads its still-undefined export at evaluation time.
    const shareItem = (name: string) => ({
      name,
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        import: false as const,
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/host-only': shareItem('@repro/host-only'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addConfiguredShare('@repro/host-only', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const resolved: string[] = [];
    const usedShared = {
      '@repro/host-only': {
        ...shareItem('@repro/host-only'),
        scope: ['default'],
        materialize: false,
      },
    };

    await new Function(
      'usedShared',
      'resolved',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'remote';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          return { canonical: scopeName + ':' + (singleton || !version ? pkg : pkg + '@' + version) };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfResolveTreeShakingShared = async () => {};
        const __mfResolveImportFalseShared = async (pkg) => {
          resolved.push(pkg);
          __mfModuleCache.share['default:' + pkg] = { value: 'host-provided' };
        };
        ${seedCode}
        ${deferredResolutionCode}
      })();`
    )(usedShared, resolved);

    expect(resolved).toEqual(['@repro/host-only']);
  });

  it('does not reject init when a runtime-only provider fails to load', async () => {
    const shareItem = (name: string) => ({
      name,
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        import: false as const,
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/failing': shareItem('@repro/failing'),
      '@repro/other': shareItem('@repro/other'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/failing', normalizedOptionsMock);
    mod.addUsedShares('@repro/other', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const attempted: string[] = [];
    const usedShared = {
      '@repro/failing': { ...shareItem('@repro/failing'), scope: ['default'] },
      '@repro/other': { ...shareItem('@repro/other'), scope: ['default'] },
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // A provider whose chunk fails to load must not escalate to a container-wide failure.
      await expect(
        new Function(
          'usedShared',
          'attempted',
          `return (async () => {
            const __mfModuleCache = { share: {} };
            const mfName = 'remote';
            const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
              const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
              return { canonical: scopeName + ':' + (singleton || !version ? pkg : pkg + '@' + version) };
            };
            const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
            const __mfReadSharedCacheOwner = () => undefined;
            const __mfWriteSharedCache = (cache, descriptor, value) => {
              cache[descriptor.canonical] = value;
            };
            const __mfReadTreeShakingSharedSelection = () => undefined;
            const __mfResolveImportFalseShared = async (pkg) => {
              attempted.push(pkg);
              throw Object.assign(new Error('Loading chunk 1 failed.'), { name: 'ChunkLoadError' });
            };
            const __mfResolveTreeShakingShared = async () => {};
            ${seedCode}
            ${deferredResolutionCode}
          })();`
        )(usedShared, attempted)
      ).resolves.not.toThrow();

      // The failure blocks only the failing share; the unrelated one is still attempted.
      expect(attempted).toEqual(['@repro/failing', '@repro/other']);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to resolve runtime-only shared module "@repro/failing"'),
        expect.anything()
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('seeds shares that do not depend on an unresolved runtime-only share', async () => {
    const shareItem = (name: string, importFalse = false) => ({
      name,
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        ...(importFalse ? { import: false as const } : {}),
      },
    });
    // `@repro/core` depends on `@repro/shared-lib` (see the packageUtils mock); `@repro/react-consumer` does not.
    normalizedSharedMock.mockReturnValue({
      '@repro/shared-lib': shareItem('@repro/shared-lib', true),
      '@repro/core': shareItem('@repro/core'),
      '@repro/react-consumer': shareItem('@repro/react-consumer'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);
    mod.addUsedShares('@repro/core', normalizedOptionsMock);
    mod.addUsedShares('@repro/react-consumer', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'loaded-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    expect(code).toContain('const __mfSeedPrerequisites = ');
    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const attempted: string[] = [];
    const localShare = (name: string) => ({
      ...shareItem(name),
      scope: ['default'],
      get: async () => () => ({ value: name }),
    });
    const usedShared = {
      '@repro/shared-lib': { ...shareItem('@repro/shared-lib', true), scope: ['default'] },
      '@repro/core': localShare('@repro/core'),
      '@repro/react-consumer': localShare('@repro/react-consumer'),
    };

    const cache = await new Function(
      'usedShared',
      'attempted',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'host';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          return { canonical: scopeName + ':' + (singleton || !version ? pkg : pkg + '@' + version) };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfResolveTreeShakingShared = async () => {};
        // No provider ever registers the host-only share: it stays pending.
        const __mfResolveImportFalseShared = async (pkg) => {
          attempted.push(pkg);
        };
        ${seedCode}
        ${deferredResolutionCode}
        return __mfModuleCache.share;
      })();`
    )(usedShared, attempted);

    expect(attempted).toEqual(['@repro/shared-lib']);
    // The independent share is seeded; the unresolved share and its dependent are not.
    expect(cache['default:@repro/react-consumer']).toEqual({ value: '@repro/react-consumer' });
    expect(cache['default:@repro/core']).toBeUndefined();
    expect(cache['default:@repro/shared-lib']).toBeUndefined();
  });

  it('does not seed a cycle member before its unresolved runtime-only prerequisite', async () => {
    const shareItem = (name: string, importFalse = false) => ({
      name,
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
        ...(importFalse ? { import: false as const } : {}),
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/aaa-host-only': shareItem('@repro/aaa-host-only', true),
      '@repro/zzz-consumer': shareItem('@repro/zzz-consumer'),
    });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/aaa-host-only', normalizedOptionsMock);
    mod.addUsedShares('@repro/zzz-consumer', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'loaded-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    const attempted: string[] = [];
    const usedShared = {
      '@repro/aaa-host-only': {
        ...shareItem('@repro/aaa-host-only', true),
        scope: ['default'],
      },
      '@repro/zzz-consumer': {
        ...shareItem('@repro/zzz-consumer'),
        scope: ['default'],
        get: async () => () => ({ value: 'must stay blocked' }),
      },
    };

    const cache = await new Function(
      'usedShared',
      'attempted',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'host';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => ({
          canonical: (Array.isArray(scope) ? scope[0] : scope || 'default') + ':' + pkg
        });
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfResolveTreeShakingShared = async () => {};
        const __mfResolveImportFalseShared = async (pkg) => attempted.push(pkg);
        ${getRuntimeSeedCode(code)}
        ${getRuntimeDeferredResolutionCode(code)}
        return __mfModuleCache.share;
      })();`
    )(usedShared, attempted);

    expect(attempted).toEqual(['@repro/aaa-host-only']);
    expect(cache['default:@repro/aaa-host-only']).toBeUndefined();
    expect(cache['default:@repro/zzz-consumer']).toBeUndefined();
  });

  it('bridges a lazy singleton before evaluating shared modules that capture it', async () => {
    const shareItem = (name: string) => ({
      name,
      from: 'remote',
      version: '18.3.1',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^18.0.0',
        strictVersion: false,
      },
    });
    normalizedSharedMock.mockReturnValue({
      react: shareItem('react'),
      'react-dom': shareItem('react-dom'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);
    mod.addUsedShares('react-dom', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const deferredResolutionCode = getRuntimeDeferredResolutionCode(code);
    const state: {
      cache?: Record<string, unknown>;
      capturedReact?: unknown;
      localReactLoads: number;
    } = {
      localReactLoads: 0,
    };
    const hostReact = { marker: 'host-react' };
    const usedShared = {
      react: {
        ...shareItem('react'),
        scope: ['default'],
        get: async () => {
          state.localReactLoads++;
          return () => ({ marker: 'local-react' });
        },
      },
      'react-dom': {
        ...shareItem('react-dom'),
        scope: ['default'],
        get: async () => {
          state.capturedReact = state.cache?.['default:react'];
          return () => ({ marker: 'react-dom' });
        },
      },
    };

    await new Function(
      'usedShared',
      'state',
      'hostReact',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        state.cache = __mfModuleCache.share;
        const mfName = 'remote';
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          const id = singleton || !version ? pkg : pkg + '@' + version;
          return { canonical: scopeName + ':' + id };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfResolveTreeShakingShared = async () => {};
        const __mfResolveImportFalseShared = async () => {};
        const initialShared = {
          react: { '18.3.1': { from: 'host' } },
          'react-dom': { '18.3.1': { from: 'host' } },
        };
        const runtimeResolveShareHook = {};
        const __mfSelectExternalSharedProvider = (versions) =>
          versions && Object.values(versions)[0];
        ${seedCode}
        if (state.localReactLoads !== 0 || state.capturedReact !== undefined) {
          throw new Error('shared modules evaluated before Runtime selection');
        }
        __mfModuleCache.share['default:react'] = hostReact;
        ${deferredResolutionCode}
      })();`
    )(usedShared, state, hostReact);

    expect(state.localReactLoads).toBe(0);
    expect(state.capturedReact).toBe(hostReact);
    const globalBridgeEnd = code.indexOf(
      "console.error('[Module Federation] Failed to bridge external shared modules'"
    );
    const orderedRuntimeSeed = code.indexOf(
      'for (const pkg of __mfDeferredSeedKeys)',
      globalBridgeEnd
    );
    expect(orderedRuntimeSeed).toBeGreaterThan(globalBridgeEnd);
  });

  it('seeds a materialized external singleton without loading its local fallback', async () => {
    const shared = {
      name: 'react-dom/client',
      from: 'remote',
      version: '19.2.8',
      scope: 'default',
      shareConfig: { singleton: true, requiredVersion: '^19.0.0' },
    };
    normalizedSharedMock.mockReturnValue({ 'react-dom/client': shared });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom/client', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    const hostRenderer = { marker: 'host-react-dom-client' };
    const externalProvider = { from: 'host', lib: () => hostRenderer };
    const state = { localLoads: 0 };
    const usedShared = {
      'react-dom/client': {
        ...shared,
        scope: ['default'],
        get: async () => {
          state.localLoads++;
          return () => ({ marker: 'local-react-dom-client' });
        },
      },
    };

    const cached = await new Function(
      'usedShared',
      'state',
      'externalProvider',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'remote';
        const initialShared = { 'react-dom/client': { '19.2.8': externalProvider } };
        const __mfGetSharedCacheDescriptor = (pkg) => ({ canonical: 'default:' + pkg });
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfSelectExternalSharedProvider = () => externalProvider;
        const __mfGetExternalSharedProvider = () => externalProvider;
        ${getRuntimeSeedCode(code)}
        await __mfSeedLocalShared(['react-dom/client']);
        return __mfModuleCache.share['default:react-dom/client'];
      })();`
    )(usedShared, state, externalProvider);

    expect(state.localLoads).toBe(0);
    expect(cached).toBe(hostRenderer);
  });

  it.each([
    ['preloads a provider it is about to load', {}, ['https://cdn.test/alpha.js']],
    ['skips a cached share', { cache: { 'default:alpha@1.0.0': {} } }, []],
    ['skips a share that reuses a cached singleton', { cache: { 'default:alpha': {} } }, []],
    ['skips a provider that is initializing', { providerInit: ['default:alpha@1.0.0'] }, []],
    ['skips a provider another entry preloaded', { preloads: ['default:alpha@1.0.0'] }, []],
    ['skips a share another container provides', { external: { lib: () => ({}) } }, []],
    ['lets the providing container preload', { external: 'host' }, ['https://host.test/alpha.js']],
    [
      'leaves the choice open while another remote can still register',
      { external: 'host', remotes: [{}, {}] },
      [],
    ],
    [
      'preloads its own provider when it cannot adopt another one',
      { external: 'host', share: { canLiveRebind: false } },
      ['https://cdn.test/alpha.js'],
    ],
  ])('%s', async (_name, page: Record<string, any>, expected) => {
    const shared = {
      name: 'alpha',
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: false, requiredVersion: '^1.0.0' },
    };
    normalizedSharedMock.mockReturnValue({ alpha: shared });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('alpha', normalizedOptionsMock);
    const options = {
      internalName: '__mfe_internal__remote',
      name: 'remote',
      filename: 'remoteEntry.js',
      exposes: {},
      remotes: {},
      shared: normalizedSharedMock(),
      runtimePlugins: [],
      shareScope: 'default',
      shareStrategy: 'loaded-first',
    } as any;
    const code = mod.generateRemoteEntry(options, 'virtual:exposes', 'build');
    const links: { href: string }[] = [];
    const external =
      page.external === 'host'
        ? { __mfPreload: () => links.push({ href: 'https://host.test/alpha.js' }) }
        : page.external;

    await new Function(
      'document',
      '__mfModuleCache',
      '__mfGetExternalSharedProvider',
      'share',
      'remotes',
      `return (async () => {
        const __mfModuleUrl = 'https://cdn.test/remoteEntry.js';
        const mfName = 'remote';
        const usedShared = {
          alpha: {
            version: '1.0.0',
            scope: ['default'],
            shareConfig: { singleton: false },
            get: async () => () => ({}),
            __mfPreload: () => __mfPreloadModules(['./alpha.js']),
            ...share,
          },
        };
        const scopeRoot = { options: { remotes } };
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version) => ({
          canonical: 'default:' + (singleton ? pkg : pkg + '@' + version),
        });
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = () => {};
        ${getPreloadModulesCode(code)}
        ${getRuntimeSeedCode(code)}
      })();`
    )(
      { createElement: () => ({}), head: { appendChild: (link: any) => links.push(link) } },
      {
        share: page.cache ?? {},
        providerInit: new Map((page.providerInit ?? []).map((key: string) => [key, {}])),
        preloads: new Set(page.preloads),
      },
      () => external,
      page.share,
      page.remotes
    );

    expect(links.map(({ href }) => href)).toEqual(expected);
  });

  it('preloads a requested expose once, before init has settled', async () => {
    const mod = await import('../virtualRemoteEntry');
    const code = mod
      .generateRemoteEntry(normalizedOptionsMock, 'virtual:exposes', 'build')
      .replace(
        `"${mod.getExposePreloadsPlaceholder(normalizedOptionsMock)}"`,
        '{"./Card":["./Card.js","./ui.js"],"./Other":["./Other.js"]}'
      );

    const getStart = code.indexOf('async function getExposes(moduleName)');
    const getEnd = code.indexOf('return () => res', getStart);

    const links: { href: string; rel: string }[] = [];

    const get = new Function(
      'document',
      `const __mfModuleUrl = 'https://cdn.test/remoteEntry.js';
      const __mfModuleCache = {};
      const __mfInitsInFlight = 1;
      const __mfInitsSettled = new Promise(() => {});
      ${getPreloadModulesCode(code)}
      ${code.slice(getStart, getEnd)}}
      return getExposes;`
    )({ createElement: () => ({}), head: { appendChild: (link: any) => links.push(link) } });

    void get('./Card');
    void get('./Card');

    expect(links).toEqual([
      { rel: 'modulepreload', crossOrigin: '', href: 'https://cdn.test/Card.js' },
      { rel: 'modulepreload', crossOrigin: '', href: 'https://cdn.test/ui.js' },
    ]);
  });

  it('seeds the local copy when the external provider has not loaded (#1367)', async () => {
    const shared = {
      name: 'dep',
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: false, requiredVersion: '^1.0.0' },
    };
    normalizedSharedMock.mockReturnValue({ dep: shared });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('dep', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    const localDep = { marker: 'local-dep' };
    // A Vite host registered dep@1.1.0 but never loaded it: no lib, loading or loaded.
    const externalProvider = { from: 'host', version: '1.1.0', get: async () => () => ({}) };
    const state = { localLoads: 0 };
    const usedShared = {
      dep: {
        ...shared,
        scope: ['default'],
        get: async () => {
          state.localLoads++;
          return () => localDep;
        },
      },
    };

    const cached = await new Function(
      'usedShared',
      'state',
      'externalProvider',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'remote';
        const initialShared = { dep: { '1.1.0': externalProvider } };
        const __mfGetSharedCacheDescriptor = (pkg) => ({ canonical: 'default:' + pkg });
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfSelectExternalSharedProvider = () => externalProvider;
        const __mfGetExternalSharedProvider = () => externalProvider;
        const isWebpackProvider = () => false;
        ${getRuntimeSeedCode(code)}
        await __mfSeedLocalShared(['dep']);
        return __mfModuleCache.share['default:dep'];
      })();`
    )(usedShared, state, externalProvider);

    expect(state.localLoads).toBe(1);
    expect(cached.marker).toBe('local-dep');
  });

  it("reuses an unloaded external provider's copy cached under its version (#1503)", async () => {
    const shared = {
      name: 'dep',
      from: 'remote',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: false, requiredVersion: '^1.0.0' },
    };
    normalizedSharedMock.mockReturnValue({ dep: shared });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('dep', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'build'
    );
    const hostDep = { marker: 'host-dep' };
    // A Vite host seeded dep@1.1.0 into the module cache, but its Runtime record is not loaded yet.
    const externalProvider = { from: 'host', version: '1.1.0', get: async () => () => ({}) };
    const state = { localLoads: 0, owner: undefined };
    const usedShared = {
      dep: {
        ...shared,
        scope: ['default'],
        get: async () => {
          state.localLoads++;
          return () => ({ marker: 'local-dep' });
        },
      },
    };

    const cached = await new Function(
      'usedShared',
      'state',
      'externalProvider',
      'hostDep',
      `return (async () => {
        const __mfModuleCache = { share: { 'default:dep@1.1.0': hostDep } };
        const mfName = 'remote';
        const initialShared = { dep: { '1.1.0': externalProvider } };
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version) => ({
          canonical: 'default:' + (singleton || !version ? pkg : pkg + '@' + version),
        });
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value, owner) => {
          cache[descriptor.canonical] = value;
          state.owner = owner;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const __mfSelectExternalSharedProvider = () => externalProvider;
        const __mfGetExternalSharedProvider = () => externalProvider;
        const isWebpackProvider = () => false;
        ${getRuntimeSeedCode(code)}
        await __mfSeedLocalShared(['dep']);
        return __mfModuleCache.share['default:dep@1.0.0'];
      })();`
    )(usedShared, state, externalProvider, hostDep);

    expect(state.localLoads).toBe(0);
    expect(cached).toBe(hostDep);
    expect(state.owner).toBe('host');
  });

  it.each([
    ['seeds the local copy behind', '1.1.0', 1],
    ['leaves the late bridge', '1.0.0', 0],
  ])(
    '%s an unloaded non-singleton webpack provider of version %s (#1429)',
    async (_, providerVersion, localLoads) => {
      const shared = {
        name: 'dep',
        from: 'remote',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '>=1.0.0' },
      };
      normalizedSharedMock.mockReturnValue({ dep: shared });
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('dep', normalizedOptionsMock);

      const code = mod.generateRemoteEntry(
        {
          internalName: '__mfe_internal__remote',
          name: 'remote',
          filename: 'remoteEntry.js',
          exposes: {},
          remotes: {},
          shared: normalizedSharedMock(),
          runtimePlugins: [],
          shareScope: 'default',
          shareStrategy: 'version-first',
        } as any,
        'virtual:exposes',
        'build'
      );
      // A webpack remote registered dep, a webpack record without a version field, and never loaded it.
      const externalProvider = { from: 'wremote', get: () => Promise.resolve(() => ({})) };
      const state = { localLoads: 0 };
      const usedShared = {
        dep: {
          ...shared,
          scope: ['default'],
          get: async () => {
            state.localLoads++;
            return () => ({ marker: 'local-dep' });
          },
        },
      };

      await new Function(
        'usedShared',
        'state',
        'externalProvider',
        'providerVersion',
        `return (async () => {
          const __mfModuleCache = { share: {} };
          const mfName = 'remote';
          const initialShared = { dep: { [providerVersion]: externalProvider } };
          const __mfGetSharedCacheDescriptor = (pkg) => ({ canonical: 'default:' + pkg });
          const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
          const __mfReadSharedCacheOwner = () => undefined;
          const __mfWriteSharedCache = (cache, descriptor, value) => {
            cache[descriptor.canonical] = value;
          };
          const __mfReadTreeShakingSharedSelection = () => undefined;
          const __mfFindSharedProviderEntry = (versions, provider) => {
            const entry = Object.entries(versions || {}).find(([, candidate]) => candidate === provider);
            return entry && { version: entry[0], provider, registered: true };
          };
          const __mfSelectExternalSharedProvider = () => externalProvider;
          const __mfGetExternalSharedProvider = () => externalProvider;
          const isWebpackProvider = () => true;
          ${getRuntimeSeedCode(code)}
          await __mfSeedLocalShared(['dep']);
        })();`
      )(usedShared, state, externalProvider, providerVersion);

      expect(state.localLoads).toBe(localLoads);
    }
  );

  it('seeds a root host React singleton before version-first remote initialization', async () => {
    const hostReactShare = {
      name: 'react',
      from: 'host',
      version: '18.3.1',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^18.0.0',
        strictVersion: false,
      },
    };
    normalizedSharedMock.mockReturnValue({ react: hostReactShare });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {
          remote: {
            entryGlobalName: 'remote',
            name: 'remote',
            type: 'module',
            entry: 'http://localhost:4174/remoteEntry.js',
          },
        },
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const state = {
      localReactLoads: 0,
      cachedReact: undefined as unknown,
      deferredSeedKeys: [] as string[],
    };
    const usedShared = {
      react: {
        ...hostReactShare,
        scope: ['default'],
        get: async () => {
          state.localReactLoads++;
          return () => ({ marker: 'host-react' });
        },
      },
    };

    await new Function(
      'usedShared',
      'state',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'host';
        const initialShared = {};
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          const id = singleton || !version ? pkg : pkg + '@' + version;
          return { canonical: scopeName + ':' + id };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const runtimeResolveShareHook = {};
        const __mfSelectExternalSharedProvider = () => undefined;
        ${seedCode}
        state.cachedReact = __mfModuleCache.share['default:react'];
        state.deferredSeedKeys = __mfDeferredSeedKeys;
      })();`
    )(usedShared, state);

    // The React family keeps the eager seed its synchronous wrappers rely on.
    expect(state.localReactLoads).toBe(1);
    expect(state.cachedReact).toMatchObject({ marker: 'host-react' });
    expect(state.deferredSeedKeys).toEqual([]);
  });

  it('defers a root host singleton seed until version-first remotes have registered', async () => {
    const hostLibShare = {
      name: 'shared-lib',
      from: 'host',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
      },
    };
    normalizedSharedMock.mockReturnValue({ 'shared-lib': hostLibShare });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('shared-lib', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {
          remote: {
            entryGlobalName: 'remote',
            name: 'remote',
            type: 'module',
            entry: 'http://localhost:4174/remoteEntry.js',
          },
        },
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const seedCode = getRuntimeSeedCode(code);
    const state = {
      localLibLoads: 0,
      cachedLib: undefined as unknown,
      deferredSeedKeys: [] as string[],
    };
    const usedShared = {
      'shared-lib': {
        ...hostLibShare,
        scope: ['default'],
        get: async () => {
          state.localLibLoads++;
          return () => ({ marker: 'host-lib' });
        },
      },
    };

    await new Function(
      'usedShared',
      'state',
      `return (async () => {
        const __mfModuleCache = { share: {} };
        const mfName = 'host';
        const initialShared = {};
        const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
          const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
          const id = singleton || !version ? pkg : pkg + '@' + version;
          return { canonical: scopeName + ':' + id };
        };
        const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
        const __mfReadSharedCacheOwner = () => undefined;
        const __mfWriteSharedCache = (cache, descriptor, value) => {
          cache[descriptor.canonical] = value;
        };
        const __mfReadTreeShakingSharedSelection = () => undefined;
        const runtimeResolveShareHook = {};
        const __mfSelectExternalSharedProvider = () => undefined;
        ${seedCode}
        state.cachedLib = __mfModuleCache.share['default:shared-lib'];
        state.deferredSeedKeys = __mfDeferredSeedKeys;
      })();`
    )(usedShared, state);

    // Seeding before initializeSharing() would evaluate the local copy even when a remote's
    // higher version wins the negotiation (#1527).
    expect(state.localLibLoads).toBe(0);
    expect(state.cachedLib).toBeUndefined();
    expect(state.deferredSeedKeys).toEqual(['shared-lib']);
  });

  it('orders package subpath shares discovered after remoteEntry codegen before their package root', async () => {
    const shareItem = (name: string) => ({
      name,
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^1.0.0',
        strictVersion: false,
      },
    });
    normalizedSharedMock.mockReturnValue({
      '@repro/shared-lib': shareItem('@repro/shared-lib'),
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('@repro/shared-lib', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    const seedOrderMatch = code.match(/const __mfSeedOrder = (\[[^\]]*\]);/);
    expect(seedOrderMatch).not.toBeNull();
    expect(JSON.parse(seedOrderMatch![1]) as string[]).toEqual(['@repro/shared-lib']);

    const seedCode = getRuntimeSeedCode(code);
    const calls: string[] = [];
    const usedShared = {
      '@repro/shared-lib': {
        name: '@repro/shared-lib',
        version: '1.0.0',
        scope: ['default'],
        shareConfig: { singleton: true },
        get: async () => {
          calls.push('@repro/shared-lib');
          return () => ({});
        },
      },
      '@repro/shared-lib/media': {
        name: '@repro/shared-lib/media',
        version: '1.0.0',
        scope: ['default'],
        shareConfig: { singleton: true },
        get: async () => {
          calls.push('@repro/shared-lib/media');
          return () => ({});
        },
      },
    };

    await new Function(
      'usedShared',
      `
        return (async () => {
          const __mfModuleCache = { share: {} };
          const mfName = 'host';
          const __mfGetSharedCacheDescriptor = (pkg, singleton, version, scope) => {
            const scopeName = Array.isArray(scope) ? scope[0] : scope || 'default';
            const id = singleton || !version ? pkg : pkg + '@' + version;
            return { canonical: scopeName + ':' + id };
          };
          const __mfReadSharedCache = (cache, descriptor) => cache[descriptor.canonical];
          const __mfReadSharedCacheOwner = () => undefined;
          const __mfWriteSharedCache = (cache, descriptor, value, owner) => {
            cache[descriptor.canonical] = value;
          };
          ${seedCode}
          await __mfSeedLocalShared(__mfDeferredSeedKeys);
        })();
      `
    )(usedShared);

    expect(calls.indexOf('@repro/shared-lib/media')).toBeLessThan(
      calls.indexOf('@repro/shared-lib')
    );
  });

  it('does not seed import:false shared modules in hostAutoInit during build', async () => {
    normalizedSharedMock.mockReturnValue({
      vue: {
        name: 'vue',
        from: '',
        version: '3.5.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          import: false,
          requiredVersion: '^3.5.0',
          strictVersion: false,
        },
      },
      'some-dep': {
        name: 'some-dep',
        from: '',
        version: '4.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          import: false,
          requiredVersion: '^4.0.0',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('vue', normalizedOptionsMock);
    mod.addUsedShares('some-dep', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );

    // Build mode must NOT generate static imports for import:false modules
    // to avoid bundler resolution failures on transitive dependencies.
    expect(code).not.toContain('__mfModuleCache.share["default:some-dep"] === undefined');
    expect(code).not.toContain('__mfModuleCache.share["default:vue"] === undefined');
    expect(code).not.toContain('some-dep/dist');
    // The runtime.loadShare loop should still be present
    expect(code).toContain('runtime.loadShare(pkg');
  });

  it('does not preload shares in hostAutoInit with loaded-first', async () => {
    optionsMock.shareStrategy = 'loaded-first';
    normalizedSharedMock.mockReturnValue({
      react: {
        name: 'react',
        from: '',
        version: '19.2.4',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '19.2.4',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'serve',
      normalizedOptionsMock
    );

    expect(code).not.toContain('runtime.loadShare(pkg');
    expect(code).not.toContain('__mfHostInitShareBatches');
  });

  it('marks seeded host providers loaded in hostAutoInit after negotiation (#1396)', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    for (const strategy of ['version-first', 'loaded-first'] as const) {
      optionsMock.shareStrategy = strategy;
      for (const command of ['serve', 'build'] as const) {
        const code = mod.generateHostAutoInitCode(
          '"virtual:remoteEntry"',
          command,
          normalizedOptionsMock
        );
        const markLoaded = code.indexOf('provider.loaded = true;');
        expect(markLoaded).toBeGreaterThan(-1);
        // The seed only populates usedShared; the Runtime's registered provider is marked
        // once the host is bound to its local copy, after any version-first loadShare().
        if (strategy === 'version-first') {
          expect(markLoaded).toBeGreaterThan(code.lastIndexOf('runtime.loadShare(pkg'));
        }
        expect(code).toContain(
          'if (__mfReadSharedCacheOwner(__mfModuleCache.share, cacheDescriptor) !== "host") continue;'
        );
        expect(code).toContain(
          'if (!provider || provider.get !== share.get || provider.lib) continue;'
        );
        expect(code).toContain(
          'if (Object.values(versions).some((other) => other !== provider && (other?.lib || other?.loaded))) continue;'
        );
      }
    }
  });

  it('re-negotiates seeded version-first singletons in dev like build (#1396)', async () => {
    optionsMock.shareStrategy = 'version-first';
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'serve',
      normalizedOptionsMock
    );

    expect(code).toContain(
      `__mfReadSharedCacheOwner(__mfModuleCache.share, cacheDescriptor) !== undefined &&
                      !__mfHasAlternativeSharedVersion(pkg, share)`
    );
  });

  async function runHostInitShareLoop(
    code: string,
    usedShared: Record<string, unknown>,
    runtime: Record<string, unknown>,
    cache: Record<string, unknown>,
    owner: (descriptor: { canonical: string }) => string | undefined
  ) {
    // Start at the alternative-version helper: a seeded share's re-negotiation reads it.
    const loopMarker = 'const __mfHasAlternativeSharedVersion = ';
    const loopStart = code.indexOf(loopMarker);
    expect(loopStart).not.toBe(-1);
    const loopCode = code.slice(loopStart, code.indexOf('return runtime;', loopStart));
    await new AsyncFunction(
      'usedShared',
      'runtime',
      '__mfModuleCache',
      '__mfGetSharedCacheDescriptor',
      '__mfReadSharedCache',
      '__mfReadSharedCacheOwner',
      '__mfWriteSharedCache',
      '__mfNormalizeRuntimeShare',
      'runtimeShare',
      loopCode
    )(
      usedShared,
      runtime,
      { share: cache },
      (pkg: string, singleton: boolean, version: string) => ({
        canonical: `default:${singleton || !version ? pkg : `${pkg}@${version}`}`,
      }),
      (store: Record<string, unknown>, d: { canonical: string }) => store[d.canonical],
      (_store: Record<string, unknown>, d: { canonical: string }) => owner(d),
      (store: Record<string, unknown>, d: { canonical: string }, value: unknown) => {
        store[d.canonical] = value;
      },
      (m: unknown) => m,
      (await import('@module-federation/runtime/helpers')).share
    );
  }

  it('negotiates used shares missing from the baked batches (#1503)', async () => {
    optionsMock.shareStrategy = 'version-first';
    const share = (name: string) => ({
      name,
      from: 'host',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
    });
    normalizedSharedMock.mockReturnValue({ 'pkg-a': share('pkg-a') });
    const mod = await import('../virtualRemoteEntry');
    mod.getUsedShares(normalizedOptionsMock).clear();
    // late-pkg is only registered by the import scanner, like react-dom/client, and the
    // build does that after hostInit has been generated.
    mod.addUsedShares('pkg-a', normalizedOptionsMock);

    const code = hostInitWithBatches(mod, 'build');
    expect(code).toContain('const __mfHostInitShareBatches = [["pkg-a"]]');

    const loaded: string[] = [];
    const runtime = {
      shareScopeMap: { default: {} },
      loadShare: async (pkg: string) => {
        loaded.push(pkg);
        return () => ({ marker: pkg });
      },
    };
    await runHostInitShareLoop(
      code,
      { 'pkg-a': share('pkg-a'), 'late-pkg': share('late-pkg') },
      runtime,
      {},
      () => undefined
    );

    expect(loaded).toEqual(['pkg-a', 'late-pkg']);
  });

  it.each([
    ['re-negotiates', { '1.0.0': {}, '1.1.0': {} }, 1],
    ['keeps', { '1.0.0': {} }, 0],
  ])(
    '%s a seeded version-first non-singleton when the scope holds %j (#1503)',
    async (_, versions, loadShareCalls) => {
      optionsMock.shareStrategy = 'version-first';
      const share = {
        name: 'dep',
        from: 'host',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^1.0.0', strictVersion: false },
      };
      normalizedSharedMock.mockReturnValue({ dep: share });
      const mod = await import('../virtualRemoteEntry');
      mod.getUsedShares(normalizedOptionsMock).clear();
      mod.addUsedShares('dep', normalizedOptionsMock);

      const code = hostInitWithBatches(mod, 'build');
      const localDep = { marker: 'local-dep' };
      const negotiatedDep = { marker: 'negotiated-dep' };
      const loadShare = vi.fn(async () => () => negotiatedDep);
      const cache: Record<string, unknown> = { 'default:dep@1.0.0': localDep };
      await runHostInitShareLoop(
        code,
        { dep: share },
        { shareScopeMap: { default: { dep: versions } }, loadShare },
        cache,
        () => 'host'
      );

      expect(loadShare).toHaveBeenCalledTimes(loadShareCalls);
      expect(cache['default:dep@1.0.0']).toBe(loadShareCalls ? negotiatedDep : localDep);
    }
  );

  it('registers loaded-first remotes on runtime request, not during init', async () => {
    optionsMock.shareStrategy = 'loaded-first';
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {
          remote: {
            entryGlobalName: 'remote',
            name: 'remote',
            type: 'module',
            entry: 'http://localhost:4174/remoteEntry.js',
          },
        },
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'loaded-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain('remotes: []');
    expect(code).toContain('beforeRequest(args)');
    expect(code).toContain('beforePreloadRemote({ origin, preloadOps })');
    // Ahead of user runtime plugins, so their beforeRequest sees the configured remote.
    expect(code).toMatch(/__mfApplicationRemotePlugin,\s*\.\.\.__browserPlugins/);
    expect(code).not.toContain('beforeRegisterRemote(args)');
    expect(code).not.toContain('const deferredRemotes =');
    expect(code).not.toContain('initRes.options.remotes.push(...deferredRemotes);');
    const materializedBridgeCode = code.slice(
      code.indexOf('const __mfBridgeMaterializedProvider ='),
      code.indexOf('const __mfBridgeExternalSharedProvider =')
    );
    expect(materializedBridgeCode).toContain(
      "if (singleton && 'loaded-first' !== 'loaded-first') return;"
    );
    expect(materializedBridgeCode).toContain('if (usedShare.canLiveRebind === false) return;');
  });

  it("never bridges onto another container's consume-only stub", async () => {
    optionsMock.shareStrategy = 'loaded-first';
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__provider',
        name: 'provider',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'loaded-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    // A host's `import: false` share registers a scope entry whose get() throws "must be provided by
    // host". Selected as the same-version provider (first registrant wins), it must be skipped before
    // its get() runs, in both bridge passes — otherwise every provider init logs "Failed to bridge".
    const guard = 'if (provider?.shareConfig?.import === false) return;';
    const materializedBridgeCode = code.slice(
      code.indexOf('const __mfBridgeMaterializedProvider ='),
      code.indexOf('const __mfBridgeExternalSharedProvider =')
    );
    const externalBridgeCode = code.slice(
      code.indexOf('const __mfBridgeExternalSharedProvider ='),
      code.indexOf('for (const batch of __mfMaterializedShareBatches) await Promise.all(')
    );
    expect(materializedBridgeCode).toContain(guard);
    expect(materializedBridgeCode.indexOf(guard)).toBeLessThan(
      materializedBridgeCode.indexOf('const { version } = providerEntry;')
    );
    expect(externalBridgeCode).toContain(guard);
    expect(externalBridgeCode.indexOf(guard)).toBeLessThan(
      externalBridgeCode.indexOf('await __mfLoadPinnedRuntimeShare(')
    );
  });

  it('keeps the remote registry intact while pre-seeding version-first shares', async () => {
    optionsMock.shareStrategy = 'version-first';
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {
          remote: {
            entryGlobalName: 'remote',
            name: 'remote',
            type: 'module',
            entry: 'http://localhost:4174/remoteEntry.js',
          },
        },
        shared: { react: { shareConfig: {} } },
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    const runtimeInitCall = code.indexOf('const initRes = runtimeInit({');
    const initShareScopeMapCall = code.indexOf("__mfGetRuntimeShareScope('default', shared)");
    const materializedBridgeCall = code.indexOf(
      'await __mfBridgeMaterializedProvider(pkg, usedShare, initialShared[pkg]);'
    );
    const initializeSharingCall = code.indexOf(
      `await Promise.all(await initRes.initializeSharing('default'`
    );

    expect(code).toContain('remotes: usedRemotes');
    expect(runtimeInitCall).toBeGreaterThan(-1);
    expect(initShareScopeMapCall).toBeGreaterThan(runtimeInitCall);
    expect(materializedBridgeCall).toBeGreaterThan(initShareScopeMapCall);
    expect(initializeSharingCall).toBeGreaterThan(materializedBridgeCall);
    expect(code).not.toContain('initRes.options.remotes.splice(0)');
    expect(code).not.toContain('initRes.options.remotes.push(...deferredRemotes)');
  });

  it('pre-seeds a loaded-first default-only singleton before local proxy evaluation', async () => {
    optionsMock.shareStrategy = 'loaded-first';
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('default-only-singleton', normalizedOptionsMock);

    const localSharedCode = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'loaded-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const materializedBridgeCode = code.slice(
      code.indexOf('const __mfBridgeMaterializedProvider ='),
      code.indexOf('const __mfBridgeExternalSharedProvider =')
    );
    const lateBridgeCode = code.slice(
      code.indexOf('const __mfBridgeExternalSharedProvider ='),
      code.indexOf('for (const [pkg, usedShare] of Object.entries(usedShared))')
    );

    expect(localSharedCode).toContain('canLiveRebind: true');
    expect(materializedBridgeCode).toContain('if (usedShare.canLiveRebind === false) return;');
    expect(lateBridgeCode).toContain('if (usedShare.canLiveRebind === false) return;');
  });

  it('late-bridges a version-first default-only singleton after runtime selection', async () => {
    optionsMock.shareStrategy = 'version-first';
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('default-only-singleton', normalizedOptionsMock);

    const localSharedCode = mod.generateLocalSharedImportMap(normalizedOptionsMock);
    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const materializedBridgeCode = code.slice(
      code.indexOf('const __mfBridgeMaterializedProvider ='),
      code.indexOf('const __mfBridgeExternalSharedProvider =')
    );
    const initializeSharingCall = code.indexOf(
      `await Promise.all(await initRes.initializeSharing('default'`
    );
    const lateBridgeCall = code.indexOf(
      'await __mfBridgeExternalSharedProvider(',
      initializeSharingCall
    );

    expect(localSharedCode).toContain('canLiveRebind: true');
    expect(materializedBridgeCode).toContain(
      "if (singleton && 'version-first' !== 'loaded-first') return;"
    );
    expect(initializeSharingCall).toBeGreaterThan(-1);
    expect(lateBridgeCall).toBeGreaterThan(initializeSharingCall);
    expect(code).toContain('let __mfLateBridgeShared');
    expect(code).toContain('const __mfBridgeSharedProviders = async () =>');
    expect(code).toContain('if (__mfUsesWebpackShareScope) {');
    expect(code).toContain('__mfLateBridgeShared = __mfBridgeSharedProviders');
    // #1326: a webpack host's loadShare() awaits this init(), so the bridge must
    // never run eagerly on that path; only non-webpack hosts bridge inside init().
    expect(code).toMatch(
      /if \(__mfUsesWebpackShareScope\) \{[^}]*__mfLateBridgeShared = __mfBridgeSharedProviders;\s*\} else \{\s*await __mfBridgeSharedProviders\(\);\s*\}/
    );
    expect(code).not.toMatch(
      /await __mfBridgeSharedProviders\(\);\s*if \(__mfUsesWebpackShareScope\)/
    );
    expect(code).toContain('if (__mfLateBridgeShared) await __mfLateBridgeShared()');
  });

  it('skips seeding shares behind a pending webpack provider only during serve', async () => {
    const mod = await import('../virtualRemoteEntry');
    const generate = (command: 'serve' | 'build') =>
      mod.generateRemoteEntry(
        {
          name: 'remote',
          filename: 'remoteEntry.js',
          exposes: {},
          remotes: {},
          shared: {},
          runtimePlugins: [],
          shareScope: 'default',
          shareStrategy: 'version-first',
        } as any,
        'virtual:exposes',
        command
      );
    const seedCode = (code: string) =>
      code.slice(
        code.indexOf('var __mfSeedLocalShared = async (seedKeys) =>'),
        code.indexOf('const __mfIsRuntimeOnlySharePending =')
      );
    const guard = '__mfGetPendingExternalSharedProvider(pkg, share)';
    // Dev share proxies snapshot their exports, so a subpath seeded during init()
    // would pin the package's local copy before the late bridge runs (#1326).
    const serveSeed = seedCode(generate('serve'));
    expect(serveSeed).toContain(guard);
    expect(serveSeed.indexOf(guard)).toBeLessThan(
      serveSeed.indexOf('const externalProvider = typeof __mfGetExternalSharedProvider')
    );
    // Production proxies live-rebind from the cache, so seeding stays eager there.
    expect(seedCode(generate('build'))).not.toContain(guard);
  });

  it('seeds import:false shared modules in hostAutoInit during serve', async () => {
    normalizedSharedMock.mockReturnValue({
      'some-dep': {
        name: 'some-dep',
        from: '',
        version: '4.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          import: false,
          requiredVersion: '^4.0.0',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('some-dep', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'serve',
      normalizedOptionsMock
    );

    // Serve mode should still pre-seed the cache (dev server resolves on-demand)
    expect(code).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:some-dep","aliases":["some-dep"]})'
    );
    expect(code).toContain('await import');
  });

  it('emits a scope-aware runtime shared cache descriptor helper', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'serve',
      normalizedOptionsMock
    );

    expect(code).toContain('const normalizedScope = Array.isArray(scope) ? scope[0] : scope;');
    expect(code).toContain('const scopeName = normalizedScope || "default";');
    expect(code).toContain('if (scopeName === "default") descriptor.aliases = [id];');
    expect(code).toContain(
      'const cacheDescriptor = __mfGetSharedCacheDescriptor(pkg, share.shareConfig?.singleton, share.version, share.scope);'
    );
  });

  it('refreshes external shares while preserving the host-owned cache in builds', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'build',
      normalizedOptionsMock
    );

    expect(code).toContain('const __mfGetSharedCacheDescriptor =');
    expect(code).toContain(
      '__mfReadSharedCacheOwner(__mfModuleCache.share, cacheDescriptor) === "host"'
    );
    expect(code).not.toContain(
      '__mfReadSharedCacheOwner(__mfModuleCache.share, cacheDescriptor) !== undefined'
    );
    expect(code).toMatch(
      /__mfWriteSharedCache\(\s*__mfModuleCache\.share,\s*cacheDescriptor,\s*resolved,\s*"host"\s*\)/
    );
    expect(code).not.toContain('__mfModuleCache.share[cacheKey]');
  });

  it('preserves an owned host share cache during dev', async () => {
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateHostAutoInitCode(
      '"virtual:remoteEntry"',
      'serve',
      normalizedOptionsMock
    );

    expect(code).toContain(
      '__mfReadSharedCacheOwner(__mfModuleCache.share, cacheDescriptor) !== undefined'
    );
  });

  it('bridges materialized shares without losing singleton cache semantics', async () => {
    normalizedSharedMock.mockReturnValue({
      react: {
        name: 'react',
        from: '',
        version: '18.3.1',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '^18.3.1',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain('const usedShare = usedShared?.[pkg];');
    expect(code).toContain('const initialShared = Object.create(null);');
    expect(code).toContain('const initialVersions = initialShared[pkg] = Object.create(null);');
    expect(code).toContain('for (const [version, provider] of Object.entries(versions))');
    expect(code).toContain('initialVersions[version] = Object.assign({}, provider);');
    expect(code).not.toContain(
      'initialShared[pkg] = Object.assign(Object.create(null), versions);'
    );
    expect(code.indexOf('const initialShared =')).toBeLessThan(
      code.indexOf('await getLocalSharedImportMap()')
    );
    expect(code).toContain(
      'const federationInstances = globalThis.__FEDERATION__?.__INSTANCES__ || [];'
    );
    expect(code).toContain('const initRootName = initScope.find((token) => token?.from)?.from;');
    expect(code).toContain('const scopeRoot = federationInstances.find');
    expect(code).toContain("instance?.shareScopeMap?.['default'] === shared");
    expect(code).toContain('const usedCacheDescriptor = __mfGetSharedCacheDescriptor');
    expect(code).toContain(
      '__mfWriteSharedCache(\n          __mfModuleCache.share,\n          usedCacheDescriptor,\n          normalized,\n          actualSelection.from'
    );
    const preSeedBridgeCode = code.slice(
      code.indexOf('const __mfBridgeMaterializedProvider ='),
      code.indexOf('const __mfBridgeExternalSharedProvider =')
    );
    expect(preSeedBridgeCode).toContain(
      "if (singleton && 'version-first' !== 'loaded-first') return;"
    );
    expect(preSeedBridgeCode).toContain('if (usedShare.canLiveRebind === false) return;');
    expect(preSeedBridgeCode).toContain('const provider = __mfSelectExternalSharedProvider(');
    expect(preSeedBridgeCode).toContain(
      'if (usedShare.shareConfig?.import === false && __mfMatchesSharedProvider(provider, usedShare)) return;'
    );
    expect(preSeedBridgeCode.indexOf('shareConfig?.import === false')).toBeLessThan(
      preSeedBridgeCode.indexOf('directFactory = await provider.get()')
    );
    expect(preSeedBridgeCode).toContain('if (!singleton && version !== usedShare.version) return;');
    expect(preSeedBridgeCode).toContain("!(provider.loaded && typeof provider.get === 'function')");
    expect(preSeedBridgeCode).toContain('directFactory = await provider.get();');
    expect(preSeedBridgeCode).toMatch(
      /__mfGetSharedCacheDescriptor\(\s*pkg,\s*singleton,\s*usedShare\.version/
    );
    expect(preSeedBridgeCode).not.toContain('runtimeResolveShareHook');
    expect(preSeedBridgeCode).not.toContain('__mfLoadPinnedRuntimeShare(');
    expect(preSeedBridgeCode).toContain(
      'if (providerEntry.registered && !__mfMatchesSharedProvider(liveProvider, provider)) return;'
    );
    expect(preSeedBridgeCode).toContain('const actualSelection = loadedShare?.selection;');
    expect(preSeedBridgeCode).toContain('if (!actualSelection) return;');
    expect(preSeedBridgeCode).not.toContain(
      '__mfMatchesSharedProvider({ from: actualSelection?.from }, provider)'
    );
    expect(preSeedBridgeCode).toContain('providerEntry.registered &&');
    expect(preSeedBridgeCode).toContain(
      'liveVersionMap?.[actualSelection.version] !== actualProvider'
    );
    expect(preSeedBridgeCode).toContain(
      '__mfWriteSharedCache(\n          __mfModuleCache.share,\n          usedCacheDescriptor,'
    );
    const preSeedBridgeCall = code.indexOf(
      'await __mfBridgeMaterializedProvider(pkg, usedShare, initialShared[pkg]);'
    );
    expect(preSeedBridgeCall).toBeGreaterThan(-1);
    expect(preSeedBridgeCall).toBeLessThan(code.indexOf('const __mfSeedOrder ='));
    const bridgeHelperCode = code.slice(
      code.indexOf('const __mfBridgeExternalSharedProvider ='),
      code.indexOf('for (const batch of __mfMaterializedShareBatches)')
    );
    expect(code).toContain('const bridgeSelections = new Map();');
    expect(bridgeHelperCode).toContain('passedVersionMap,');
    expect(bridgeHelperCode).toContain(
      'const selectedExternalProvider = __mfSelectExternalSharedProvider'
    );
    expect(bridgeHelperCode).toContain(
      'const selectedRuntimeProvider = selectedExternalProvider ||'
    );
    expect(bridgeHelperCode).toContain(
      "__mfSelectSharedProvider(versionMap, pkg, usedShare, 'version-first') ||\n          usedShare"
    );
    expect(bridgeHelperCode).toContain(
      "__mfSelectSharedProvider(versionMap, pkg, usedShare, 'version-first')"
    );
    expect(bridgeHelperCode).toContain('const passedProvider = passedVersionMap?.[version];');
    expect(bridgeHelperCode).not.toContain('runtimeResolveShareHook');
    expect(bridgeHelperCode).not.toContain('externalProviderSelection');
    expect(bridgeHelperCode).toContain(
      'const resolvedExternalProvider = __mfResolveExternalSharedProvider('
    );
    expect(bridgeHelperCode).toContain(
      'const { provider, scopeRootProvider } = resolvedExternalProvider || {'
    );
    expect(bridgeHelperCode).toContain('providerEntry.registered &&');
    expect(bridgeHelperCode).toContain('!__mfMatchesSharedProvider(liveProvider, provider)');
    expect(bridgeHelperCode).toContain(
      'if (!resolvedExternalProvider && !selectedLocalProvider) return;'
    );
    expect(bridgeHelperCode).not.toContain(
      'if (__mfMatchesSharedProvider(actualProvider, usedShare)) return;'
    );
    expect(bridgeHelperCode).toContain('bridgeSelections.set(pkg, {');
    expect(bridgeHelperCode).toContain('const loadedShare = await __mfLoadPinnedRuntimeShare(');
    expect(bridgeHelperCode).toContain('if (!actualSelection) return;');
    expect(bridgeHelperCode).not.toContain(
      '__mfMatchesSharedProvider({ from: actualSelection?.from }, provider)'
    );
    expect(bridgeHelperCode).toContain(
      'const cachedShareOwner = __mfReadSharedCacheOwner(__mfModuleCache.share, usedCacheDescriptor);'
    );
    expect(bridgeHelperCode).toContain(
      'if (cachedShare !== undefined && cachedShareOwner !== mfName) return;'
    );
    expect(bridgeHelperCode).toContain(
      'const latestCachedShareOwner = __mfReadSharedCacheOwner(__mfModuleCache.share, usedCacheDescriptor);'
    );
    expect(bridgeHelperCode).toContain(
      'if (latestCachedShare !== undefined && latestCachedShareOwner !== mfName) return;'
    );
    expect(bridgeHelperCode).toContain(
      'actualSelection.registered &&\n          liveVersionMap?.[actualSelection.version] !== actualProvider'
    );
    const liveProviderRead = bridgeHelperCode.indexOf(
      'const liveProvider = liveVersionMap?.[version]'
    );
    const providerLoad = bridgeHelperCode.indexOf(
      'const loadedShare = await __mfLoadPinnedRuntimeShare('
    );
    const latestOwnerRead = bridgeHelperCode.indexOf('const latestCachedShareOwner =');
    const bridgedCacheWrite = bridgeHelperCode.indexOf(
      '__mfWriteSharedCache(\n          __mfModuleCache.share,\n          usedCacheDescriptor,\n          normalized,\n          actualSelection.from'
    );
    expect(providerLoad).toBeGreaterThan(-1);
    expect(liveProviderRead).toBeLessThan(providerLoad);
    expect(providerLoad).toBeLessThan(latestOwnerRead);
    expect(latestOwnerRead).toBeLessThan(bridgedCacheWrite);
    expect(bridgeHelperCode).toContain(
      'if (!usedShare.shareConfig?.singleton && version !== usedShare.version) return;'
    );
    expect(bridgeHelperCode).not.toContain('if (!usedShare.shareConfig?.singleton) return;');
    expect(bridgeHelperCode).toContain('if (usedShare.canLiveRebind === false) return;');
    expect(bridgeHelperCode).toContain(
      'if (usedShare.shareConfig?.import === false && __mfMatchesSharedProvider(provider, usedShare)) return;'
    );
    expect(bridgeHelperCode.indexOf('shareConfig?.import === false')).toBeLessThan(providerLoad);
    expect(bridgeHelperCode.indexOf('if (usedShare.canLiveRebind === false) return;')).toBeLessThan(
      providerLoad
    );
    expect(bridgeHelperCode).toContain(
      '__mfWriteSharedCache(\n          __mfModuleCache.share,\n          usedCacheDescriptor,\n          normalized,\n          actualSelection.from'
    );
    expect(bridgeHelperCode).not.toContain('const cacheDescriptor =');
    expect(bridgeHelperCode.match(/__mfWriteSharedCache\(/g)).toHaveLength(1);
    expect(bridgeHelperCode).toContain("Failed to bridge external shared module \"' + pkg + '\"'");
    const initializeSharingCall = code.indexOf(
      `await Promise.all(await initRes.initializeSharing('default'`
    );
    const exactBridgeCall = code.indexOf(
      'await __mfBridgeExternalSharedProvider(',
      initializeSharingCall
    );
    expect(code.indexOf('if (initScope.indexOf(initToken) >= 0) return;')).toBeLessThan(
      exactBridgeCall
    );
    expect(initializeSharingCall).toBeGreaterThan(-1);
    expect(initializeSharingCall).toBeLessThan(exactBridgeCall);
    const exactBridgeCode = code.slice(exactBridgeCall, code.indexOf('const allInstances ='));
    expect(exactBridgeCode).toContain('shared[pkg]');
    expect(exactBridgeCode).toContain('initialShared[pkg]');
    expect(exactBridgeCode.indexOf('shared[pkg]')).toBeLessThan(
      exactBridgeCode.indexOf('initialShared[pkg]')
    );
    expect(exactBridgeCode).toContain('undefined');
    expect(code).not.toContain('const initFrom =');
    expect(code).not.toContain('expectedFrom');
    expect(code).not.toContain('__mfModuleCache.share[usedCacheKey] = normalized;');
    expect(code.match(/runtimeResolveShareHook/g)).toHaveLength(2);
    expect(code).toContain(
      'const __mfIsOwnStub = (candidate) => candidate === share || candidate?.shareConfig?.import === false;'
    );
    expect(code).toContain('if (__mfIsOwnStub(provider)) return;');
    expect(code.indexOf('if (__mfIsOwnStub(provider)) return;')).toBeLessThan(
      code.indexOf(
        'const loadedShare = await __mfLoadPinnedRuntimeShare(',
        code.indexOf('const __mfResolveImportFalseShared')
      )
    );
  });

  it('materializes only an originally passed root provider replaced by a later instance', async () => {
    const getScopeRootProvider = await getScopeRootProviderResolver();
    const shared = {};
    const loading = Promise.resolve(() => ({ marker: 'host-react' }));
    const lib = () => ({ marker: 'loaded-host-react' });
    const rootProvider = { from: 'host', version: '18.3.1', loading, lib };
    const configuredRootProvider = { from: 'host', version: '18.3.1' };
    const root = {
      options: {
        name: 'host',
        shared: { react: [configuredRootProvider] },
      },
      shareScopeMap: { default: shared },
    };
    const sibling = {
      options: { name: 'rspack' },
      shareScopeMap: { default: shared },
    };

    const selectedRootProvider = getScopeRootProvider(
      [root, sibling],
      root,
      shared,
      'default',
      'react',
      '18.3.1',
      { from: 'rspack' },
      rootProvider,
      'version-first'
    );
    expect(selectedRootProvider).toBe(rootProvider);
    expect(selectedRootProvider).toMatchObject({ loading, lib });
    expect(
      getScopeRootProvider(
        [root, sibling],
        root,
        shared,
        'default',
        'react',
        '18.3.1',
        { from: 'rspack' },
        undefined,
        'version-first'
      )
    ).toBeUndefined();
    expect(
      getScopeRootProvider(
        [root, sibling],
        root,
        shared,
        'default',
        'react',
        '18.3.1',
        { from: 'rspack' },
        { from: 'other-host' },
        'version-first'
      )
    ).toBeUndefined();
    expect(
      getScopeRootProvider(
        [root, sibling],
        root,
        shared,
        'default',
        'react',
        '18.3.1',
        { from: 'rspack' },
        rootProvider,
        'loaded-first'
      )
    ).toBeUndefined();

    const staleConfiguredRoot = {
      options: {
        name: 'host',
        shared: { react: [{ from: 'stale-host', version: '18.3.1' }] },
      },
      shareScopeMap: { default: shared },
    };
    expect(
      getScopeRootProvider(
        [staleConfiguredRoot, sibling],
        staleConfiguredRoot,
        shared,
        'default',
        'react',
        '18.3.1',
        { from: 'rspack' },
        rootProvider,
        'version-first'
      )
    ).toBe(rootProvider);

    const unconfiguredRoot = {
      options: { name: 'host' },
      shareScopeMap: { default: shared },
    };
    expect(
      getScopeRootProvider(
        [unconfiguredRoot, sibling],
        unconfiguredRoot,
        shared,
        'default',
        'react',
        '18.3.1',
        { from: 'rspack' },
        rootProvider,
        'version-first'
      )
    ).toBe(rootProvider);
    expect(
      getScopeRootProvider(
        [unconfiguredRoot, sibling],
        unconfiguredRoot,
        shared,
        'default',
        'react',
        '18.3.1',
        { from: 'rspack' },
        { from: 'other-host', version: '18.3.1' },
        'version-first'
      )
    ).toBeUndefined();
  });

  it('loads unresolved Webpack providers through the pinned runtime path', async () => {
    normalizedSharedMock.mockReturnValue({
      'react-dom': {
        name: 'react-dom',
        from: '',
        version: '18.3.1',
        scope: 'default',
        shareConfig: {
          singleton: false,
          requiredVersion: '^18.3.1',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react-dom', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const materializedBridgeCode = code.slice(
      code.indexOf('const __mfBridgeMaterializedProvider ='),
      code.indexOf('const __mfBridgeExternalSharedProvider =')
    );
    const webpackProviderGuard = 'if (!directFactory && isWebpackProvider(provider)) return;';
    const lazyProviderAwait =
      'if (!directFactory && provider.loading) directFactory = await provider.loading;';

    expect(materializedBridgeCode).toContain(webpackProviderGuard);
    expect(materializedBridgeCode.indexOf(webpackProviderGuard)).toBeLessThan(
      materializedBridgeCode.indexOf(lazyProviderAwait)
    );

    const externalBridgeCode = code.slice(
      code.indexOf('const __mfBridgeExternalSharedProvider ='),
      code.indexOf('for (const batch of __mfMaterializedShareBatches)')
    );
    const externalProviderGuard =
      'isWebpackProvider(provider) &&\n          !provider.lib &&\n          !provider.loaded';
    expect(externalBridgeCode).not.toContain(externalProviderGuard);
    expect(externalBridgeCode).not.toContain(
      'if (__mfGetPendingExternalSharedProvider(pkg, usedShare)) return;'
    );
    expect(code).toContain(
      "const externalProvider = typeof __mfGetExternalSharedProvider === 'function'"
    );
    expect(code).toContain(
      'if (__mfGetPendingExternalSharedProvider(pkg, share, initialShared[pkg])) return;'
    );
    expect(externalBridgeCode).toContain('const loadedShare = await __mfLoadPinnedRuntimeShare(');

    const detectorStart = code.indexOf('function isWebpackProvider(provider) {');
    const detectorEnd = code.indexOf('const __mfUsesWebpackShareScope', detectorStart);
    const isWebpackProvider = new Function(
      `${code.slice(detectorStart, detectorEnd)}; return isWebpackProvider;`
    )() as (provider: unknown) => boolean;
    const webpackGet = new Function(
      'return function webpackGet() { return __webpack_require__("react"); };'
    )();
    const minifiedWebpackGet = new Function('return ()=>i.e(796).then((()=>()=>i(796)))')();

    expect(isWebpackProvider({ get: webpackGet })).toBe(true);
    expect(isWebpackProvider({ get: minifiedWebpackGet })).toBe(true);
    expect(isWebpackProvider({ get: () => Promise.resolve(() => ({})) })).toBe(false);
    expect(isWebpackProvider({})).toBe(false);
    expect(code).toContain('const isWebpackScope = !scopeRoot &&');
    expect(code).toContain(
      'const runtimeScope = isWebpackScope ? __mfCloneShareScope(hostScope) : hostScope;'
    );
    expect(code).toContain('if (webpackScopes.length === 0) return;');
    expect(code).toContain('for (const { host, runtime } of webpackScopes)');
    expect(code).toContain(
      'if (isWebpackScope && args.shareScope === runtime) args.shareScope = host;'
    );
  });

  it('restores a plain host provider from the pre-init snapshot after remote registration', async () => {
    const getScopeRootProvider = await getScopeRootProviderResolver();
    const hostGet = vi.fn(async () => () => ({ marker: 'host-react' }));
    const passedProvider = {
      from: 'webpack-host',
      version: '18.3.1',
      get: hostGet,
    };
    const rewrittenProvider = {
      ...passedProvider,
      from: 'vite-remote',
    };
    const shared = { react: { '18.3.1': rewrittenProvider } };
    const remote = {
      options: { name: 'vite-remote' },
      shareScopeMap: { default: shared },
    };

    expect(
      getScopeRootProvider(
        [remote],
        undefined,
        shared,
        'default',
        'react',
        '18.3.1',
        rewrittenProvider,
        passedProvider,
        'version-first'
      )
    ).toBe(passedProvider);
    expect(
      getScopeRootProvider(
        [],
        undefined,
        shared,
        'default',
        'react',
        '18.3.1',
        rewrittenProvider,
        passedProvider,
        'version-first'
      )
    ).toBeUndefined();
  });

  it('keeps speculative external selection outside the public resolveShare lifecycle', async () => {
    const [selectExternalProvider, resolveExternalProvider] = await Promise.all([
      getExternalSharedProviderSelector(),
      getExternalSharedProviderResolver(),
    ]);
    const rootProvider = { from: 'host', version: '18.3.1' };
    const laterProvider = { from: 'rspack', version: '18.3.1' };
    const shared = { react: { '18.3.1': laterProvider } };
    const root = {
      options: { name: 'host', shared: { react: [rootProvider] } },
      shareScopeMap: { default: shared },
    };
    const sibling = {
      options: { name: 'rspack' },
      shareScopeMap: { default: shared },
    };
    const localProvider = {
      from: 'remote',
      version: '18.3.1',
      shareConfig: { singleton: true, requiredVersion: '^18.0.0' },
    };
    const resolveShareHook = {
      emit: vi.fn(() => {
        throw new Error('public resolveShare hook must not run during speculation');
      }),
    };

    const selectedProvider = (selectExternalProvider as (...args: any[]) => unknown)(
      shared.react,
      'react',
      localProvider,
      'version-first',
      resolveShareHook
    );
    const providerEntry = {
      version: '18.3.1',
      provider: selectedProvider,
      registered: true,
    };

    expect(selectedProvider).toBe(laterProvider);
    expect(resolveShareHook.emit).not.toHaveBeenCalled();
    expect(
      resolveExternalProvider(
        [root, sibling],
        root,
        shared,
        'default',
        'react',
        providerEntry,
        selectedProvider,
        rootProvider,
        'version-first'
      )
    ).toEqual({ provider: rootProvider, scopeRootProvider: rootProvider });
  });

  it('does not give parent authority to a provider registered after the initial snapshot', async () => {
    const resolveExternalProvider = await getExternalSharedProviderResolver();
    const laterProvider = { from: 'rspack', version: '19.0.0' };
    const staleProvider = { from: 'stale', version: '19.0.0' };
    const shared = { react: { '19.0.0': laterProvider } };

    expect(
      resolveExternalProvider(
        [],
        undefined,
        shared,
        'default',
        'react',
        { version: '19.0.0', provider: laterProvider, registered: true },
        laterProvider,
        undefined,
        'version-first'
      )
    ).toBeUndefined();
    expect(
      resolveExternalProvider(
        [],
        undefined,
        shared,
        'default',
        'react',
        { version: '19.0.0', provider: staleProvider, registered: true },
        staleProvider,
        undefined,
        'version-first'
      )
    ).toBeUndefined();
  });

  it('preserves the default provider through a passthrough resolveShare wrapper', async () => {
    const rootFactory = () => ({ marker: 'root-react' });
    const laterFactory = () => ({ marker: 'later-react' });
    const rootProvider: RuntimeBridgeProvider = {
      from: 'host',
      version: '18.3.1',
      lib: rootFactory,
      loaded: true,
    };
    const laterProvider: RuntimeBridgeProvider = {
      from: 'rspack',
      version: '18.3.1',
      lib: laterFactory,
      loaded: true,
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.3.1': laterProvider,
    };
    const lifecycle: string[] = [];
    const inspectResolveShare = vi.fn((args: RuntimeResolveShareArgs) => {
      lifecycle.push('resolveShare');
      expect(args.shareScopeMap?.default.react['18.3.1']).toBe(laterProvider);
      const defaultResolver = args.resolver;
      return {
        ...args,
        resolver: (...resolverArgs: unknown[]) => defaultResolver(...resolverArgs),
      };
    });
    let recordSelection!: (
      provider: RuntimeBridgeProvider,
      shareInfo?: Record<string, unknown>,
      shareScopeMap?: RuntimeResolveShareArgs['shareScopeMap']
    ) => void;
    const loadPinnedShare = await getRuntimeBridgeLoader(
      {
        loadShare: async (_pkg, options) => {
          lifecycle.push('loadShare:start');
          const pinnedProvider = versionMap['18.3.1'];
          expect(pinnedProvider).not.toBe(laterProvider);
          recordSelection(
            pinnedProvider,
            (options as { customShareInfo?: Record<string, unknown> }).customShareInfo,
            { default: { react: versionMap } }
          );
          lifecycle.push('loadShare:end');
          return rootFactory;
        },
      },
      inspectResolveShare
    );
    recordSelection = loadPinnedShare.recordSelection;

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        laterProvider,
        rootProvider
      )
    ).resolves.toMatchObject({
      selection: { version: '18.3.1', from: 'host' },
      resolved: { marker: 'root-react' },
    });
    expect(inspectResolveShare).toHaveBeenCalledOnce();
    expect(lifecycle).toEqual(['loadShare:start', 'resolveShare', 'loadShare:end']);
    expect(versionMap['18.3.1']).not.toBe(laterProvider);
    expect(versionMap['18.3.1']).toMatchObject({ from: 'host', loaded: true });
  });

  it('lets resolveShare select the real pre-pin provider', async () => {
    const rootFactory = () => ({ marker: 'root-react' });
    const laterFactory = () => ({ marker: 'later-react' });
    const rootProvider: RuntimeBridgeProvider = {
      from: 'host',
      version: '18.3.1',
      lib: rootFactory,
      loaded: true,
    };
    const laterProvider: RuntimeBridgeProvider = {
      from: 'rspack',
      version: '18.3.1',
      lib: laterFactory,
      loaded: true,
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.3.1': laterProvider,
    };
    const lifecycle: string[] = [];
    const overrideResolveShare = vi.fn((args: RuntimeResolveShareArgs) => {
      lifecycle.push('resolveShare');
      const selectedProvider = args.shareScopeMap?.default.react['18.3.1'];
      expect(selectedProvider).toBe(laterProvider);
      return {
        ...args,
        resolver: () => ({ shared: selectedProvider! }),
      };
    });
    let recordSelection!: (
      provider: RuntimeBridgeProvider,
      shareInfo?: Record<string, unknown>,
      shareScopeMap?: RuntimeResolveShareArgs['shareScopeMap']
    ) => void;
    const loadPinnedShare = await getRuntimeBridgeLoader(
      {
        loadShare: async (_pkg, options) => {
          lifecycle.push('loadShare:start');
          const pinnedProvider = versionMap['18.3.1'];
          expect(pinnedProvider).not.toBe(laterProvider);
          recordSelection(
            pinnedProvider,
            (options as { customShareInfo?: Record<string, unknown> }).customShareInfo,
            { default: { react: versionMap } }
          );
          lifecycle.push('loadShare:end');
          return laterFactory;
        },
      },
      overrideResolveShare
    );
    recordSelection = loadPinnedShare.recordSelection;

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        laterProvider,
        rootProvider
      )
    ).resolves.toMatchObject({
      provider: laterProvider,
      selection: { version: '18.3.1', from: 'rspack' },
      resolved: { marker: 'later-react' },
    });
    expect(overrideResolveShare).toHaveBeenCalledOnce();
    expect(lifecycle).toEqual(['loadShare:start', 'resolveShare', 'loadShare:end']);
    expect(versionMap['18.3.1']).toBe(laterProvider);
  });

  it('awaits and materializes a loading-only external provider', async () => {
    let resolveFactory!: (factory: () => unknown) => void;
    const exactExports = { marker: 'host-react', useState: vi.fn() };
    const factory = vi.fn(() => exactExports);
    const provider: RuntimeBridgeProvider = {
      from: 'host',
      version: '18.3.1',
      loading: new Promise<() => unknown>((resolve) => {
        resolveFactory = resolve;
      }),
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.3.1': provider,
    };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: createRuntimeShareLoader(versionMap) as (
        pkg: string,
        options: unknown
      ) => Promise<unknown>,
    });

    const pending = loadPinnedShare(
      'react',
      { requiredVersion: '18.3.1' },
      versionMap,
      '18.3.1',
      provider,
      provider
    );
    expect(versionMap['18.3.1'].lib).toBeUndefined();

    resolveFactory(factory);

    await expect(pending).resolves.toMatchObject({
      selection: { version: '18.3.1', from: 'host' },
      resolved: exactExports,
    });
    expect(versionMap['18.3.1']).toMatchObject({ lib: factory, loaded: true });
    expect(factory).toHaveBeenCalledOnce();
  });

  it('attributes concurrent runtime loads by factory identity', async () => {
    let resolveOne!: (factory: () => unknown) => void;
    let resolveTwo!: (factory: () => unknown) => void;
    const one = new Promise<() => unknown>((resolve) => {
      resolveOne = resolve;
    });
    const two = new Promise<() => unknown>((resolve) => {
      resolveTwo = resolve;
    });
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '1.0.0': { from: 'host-one', get: () => one },
      '2.0.0': { from: 'host-two', get: () => two },
    };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: createRuntimeShareLoader(versionMap) as (
        pkg: string,
        options: unknown
      ) => Promise<unknown>,
    });

    const loadOne = loadPinnedShare(
      'dep',
      { requiredVersion: '1.0.0' },
      versionMap,
      '1.0.0',
      versionMap['1.0.0'],
      versionMap['1.0.0']
    );
    const loadTwo = loadPinnedShare(
      'dep',
      { requiredVersion: '2.0.0' },
      versionMap,
      '2.0.0',
      versionMap['2.0.0'],
      versionMap['2.0.0']
    );

    resolveTwo(() => ({ value: 2 }));
    resolveOne(() => ({ value: 1 }));

    await expect(loadOne).resolves.toMatchObject({
      selection: { version: '1.0.0', from: 'host-one' },
      resolved: { value: 1 },
    });
    await expect(loadTwo).resolves.toMatchObject({
      selection: { version: '2.0.0', from: 'host-two' },
      resolved: { value: 2 },
    });
  });

  it('attributes a runtime-selected provider when compatible versions share a factory', async () => {
    const sharedFactory = () => ({ marker: 'shared-react' });
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.2.0': {
        from: 'host-react-18.2',
        version: '18.2.0',
        lib: sharedFactory,
        loaded: true,
      },
      '18.3.1': {
        from: 'host-react-18.3',
        version: '18.3.1',
        lib: sharedFactory,
        loaded: true,
      },
    };
    let recordSelection!: (
      provider: RuntimeBridgeProvider,
      shareInfo?: Record<string, unknown>
    ) => void;
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async (_pkg, options) => {
        recordSelection(
          versionMap['18.3.1'],
          (options as { customShareInfo?: Record<string, unknown> }).customShareInfo
        );
        return sharedFactory;
      },
    });
    recordSelection = loadPinnedShare.recordSelection;

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        versionMap['18.3.1'],
        versionMap['18.3.1']
      )
    ).resolves.toMatchObject({
      selection: { version: '18.3.1', from: 'host-react-18.3' },
      resolved: { marker: 'shared-react' },
    });
  });

  it('attributes a provider registered while the runtime load is pending', async () => {
    const selectedFactory = () => ({ marker: 'plugin-provider' });
    const originalProvider: RuntimeBridgeProvider = {
      from: 'original-host',
      version: '1.0.0',
      get: async () => () => ({ marker: 'original-provider' }),
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '1.0.0': originalProvider,
    };
    let recordSelection!: (provider: RuntimeBridgeProvider) => void;
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async () => {
        const pluginProvider = (versionMap['2.0.0'] = {
          from: 'plugin-host',
          version: '2.0.0',
          lib: selectedFactory,
          loaded: true,
        });
        recordSelection(pluginProvider);
        pluginProvider.from = 'remote';
        return selectedFactory;
      },
    });
    recordSelection = loadPinnedShare.recordSelection;

    await expect(
      loadPinnedShare(
        'dep',
        { requiredVersion: '*' },
        versionMap,
        '1.0.0',
        originalProvider,
        originalProvider
      )
    ).resolves.toMatchObject({
      selection: { version: '2.0.0', from: 'plugin-host' },
      resolved: { marker: 'plugin-provider' },
    });
    expect(versionMap['1.0.0']).toBe(originalProvider);
    expect(versionMap['2.0.0'].from).toBe('plugin-host');
  });

  it('restores external provenance after the runtime tags a pinned load as local', async () => {
    const factory = () => ({ marker: 'host-react' });
    const provider: RuntimeBridgeProvider = {
      from: 'host',
      version: '18.3.1',
      get: async () => factory,
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = { '18.3.1': provider };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async () => {
        versionMap['18.3.1'].from = 'remote';
        versionMap['18.3.1'].lib = factory;
        versionMap['18.3.1'].loaded = true;
        return factory;
      },
    });

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        provider,
        provider
      )
    ).resolves.toMatchObject({
      selection: { version: '18.3.1', from: 'host' },
      resolved: { marker: 'host-react' },
    });
    expect(versionMap['18.3.1'].from).toBe('host');
  });

  it('loads a hook-selected provider that is not registered in the share map', async () => {
    const factory = () => ({ marker: 'plugin-react' });
    const registeredProvider: RuntimeBridgeProvider = {
      from: 'registered-host',
      version: '18.2.0',
      get: async () => () => ({ marker: 'registered-react' }),
    };
    const pluginProvider: RuntimeBridgeProvider = {
      from: 'plugin-host',
      version: '18.3.1',
      get: async () => factory,
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.2.0': registeredProvider,
    };
    let recordSelection!: (
      provider: RuntimeBridgeProvider,
      shareInfo?: Record<string, unknown>
    ) => void;
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async (_pkg, options) => {
        recordSelection(
          pluginProvider,
          (options as { customShareInfo?: Record<string, unknown> }).customShareInfo
        );
        pluginProvider.from = 'remote';
        return factory;
      },
    });
    recordSelection = loadPinnedShare.recordSelection;

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.2.0',
        registeredProvider,
        registeredProvider
      )
    ).resolves.toMatchObject({
      provider: pluginProvider,
      selection: {
        version: '18.3.1',
        from: 'plugin-host',
        registered: false,
      },
      resolved: { marker: 'plugin-react' },
    });
    expect(versionMap['18.2.0']).toBe(registeredProvider);
    expect(versionMap['18.3.1']).toBeUndefined();
    expect(pluginProvider.from).toBe('plugin-host');
    expect(pluginProvider.lib).toBeUndefined();
  });

  it('loads an unregistered hook provider whose factory was already materialized', async () => {
    const factory = () => ({ marker: 'plugin-react' });
    const pluginProvider: RuntimeBridgeProvider = {
      from: 'plugin-host',
      version: '18.3.1',
      lib: factory,
      loaded: true,
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {};
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async () => factory,
    });

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        undefined,
        pluginProvider,
        false
      )
    ).resolves.toMatchObject({
      provider: pluginProvider,
      selection: {
        version: '18.3.1',
        from: 'plugin-host',
        registered: false,
      },
      resolved: { marker: 'plugin-react' },
    });
    expect(versionMap['18.3.1']).toBeUndefined();
  });

  it('restores a rejected pinned runtime load so it can retry', async () => {
    const get = vi
      .fn<() => Promise<() => unknown>>()
      .mockRejectedValueOnce(new Error('broken runtime provider'))
      .mockResolvedValueOnce(() => ({ marker: 'host-react' }));
    const currentProvider = { from: 'host', get };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.3.1': currentProvider,
    };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: createRuntimeShareLoader(versionMap) as (
        pkg: string,
        options: unknown
      ) => Promise<unknown>,
    });

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '18.3.1' },
        versionMap,
        '18.3.1',
        versionMap['18.3.1'],
        versionMap['18.3.1']
      )
    ).rejects.toThrow('broken runtime provider');
    expect(versionMap['18.3.1']).toBe(currentProvider);

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '18.3.1' },
        versionMap,
        '18.3.1',
        versionMap['18.3.1'],
        versionMap['18.3.1']
      )
    ).resolves.toMatchObject({
      selection: { version: '18.3.1', from: 'host' },
      resolved: { marker: 'host-react' },
    });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    { scenario: 'local fallback remains cached', expected: 'warn' },
    { scenario: 'no local fallback was cached', expected: 'error' },
    { scenario: 'deferred local fallback seeded after rejection', expected: 'warn' },
    { scenario: 'deferred fallback is still missing', expected: 'error' },
    { scenario: 'deferred fallback has a foreign owner', expected: 'error' },
    { scenario: 'deferred seeding failed', expected: 'error' },
    { scenario: 'local fallback disappears during the load', expected: 'error' },
    { scenario: 'local fallback is re-owned during the load', expected: 'error' },
    { scenario: 'strict version enforcement', expected: 'error' },
    { scenario: 'consume-only share', expected: 'error' },
    { scenario: 'the loaded factory throws', expected: 'error' },
    { scenario: 'writing the loaded share throws', expected: 'error' },
    { scenario: 'the remote share loads normally', expected: 'none' },
  ])('reports an external bridge result when $scenario', async ({ scenario, expected }) => {
    const mod = await import('../virtualRemoteEntry');
    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__host',
        name: 'host',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );
    const start = code.indexOf('const __mfBridgeExternalSharedProvider =');
    const end = code.indexOf('for (const batch of __mfMaterializedShareBatches)', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const issue = new Error(scenario);
    const localModule = { marker: 'local' };
    const externalModule = { marker: 'external' };
    const deferred = scenario.startsWith('deferred ');
    let cached = deferred || scenario === 'no local fallback was cached' ? undefined : localModule;
    let owner = cached ? 'host' : undefined;
    const cacheWrite = vi.fn((_cache, _descriptor, value: typeof localModule, from: string) => {
      if (scenario === 'writing the loaded share throws') throw issue;
      cached = value;
      owner = from;
    });
    const external = {
      from: 'remote',
      get: vi.fn(async () => {
        if (scenario === 'local fallback disappears during the load') cached = undefined;
        if (scenario === 'local fallback is re-owned during the load') owner = 'other-host';
        if (
          scenario !== 'the loaded factory throws' &&
          scenario !== 'writing the loaded share throws' &&
          scenario !== 'the remote share loads normally'
        )
          throw issue;
        return () => {
          if (scenario === 'the loaded factory throws') throw issue;
          return externalModule;
        };
      }),
    };
    const versionMap = { '2.0.0': external };
    const local = {
      from: 'host',
      version: '2.0.0',
      shareConfig: {
        singleton: true,
        requiredVersion: '2.0.0',
        strictVersion: scenario === 'strict version enforcement',
        import: scenario === 'consume-only share' ? false : undefined,
      },
    };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: createRuntimeShareLoader(versionMap) as (
        pkg: string,
        options: unknown
      ) => Promise<unknown>,
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    const bindings = {
      console: logger,
      shared: { 'demo-lib': versionMap },
      federationInstances: [],
      scopeRoot: {},
      mfName: 'host',
      bridgedProviders: new Set(),
      bridgeSelections: new Map(),
      __mfModuleCache: { share: {} },
      __mfGetSharedCacheDescriptor: () => 'default:demo-lib',
      __mfReadSharedCache: () => cached,
      __mfReadSharedCacheOwner: () => owner,
      __mfSelectExternalSharedProvider: () => external,
      __mfFindSharedProviderEntry: () => ({ version: '2.0.0', registered: true }),
      __mfMatchesSharedProvider: (a: RuntimeBridgeProvider, b: RuntimeBridgeProvider) =>
        a?.from === b?.from,
      __mfResolveExternalSharedProvider: () => ({ provider: external }),
      __mfLoadPinnedRuntimeShare: loadPinnedShare,
      __mfNormalizeRuntimeShare: (value: unknown) => value,
      __mfWriteSharedCache: cacheWrite,
    };
    const bridge = new Function(
      ...Object.keys(bindings),
      `${code.slice(start, end)}; return __mfBridgeExternalSharedProvider;`
    )(...Object.values(bindings));

    const diagnostics: Array<(seeded: boolean) => void> = [];
    await bridge(
      'demo-lib',
      local,
      versionMap,
      {},
      undefined,
      deferred ? (finish: (seeded: boolean) => void) => diagnostics.push(finish) : undefined
    );
    if (deferred) {
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(diagnostics).toHaveLength(1);
      if (scenario !== 'deferred fallback is still missing') cached = localModule;
      owner = scenario === 'deferred fallback has a foreign owner' ? 'other-host' : 'host';
      diagnostics[0](scenario !== 'deferred seeding failed');
    }

    expect(external.get).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledTimes(expected === 'warn' ? 1 : 0);
    expect(logger.error).toHaveBeenCalledTimes(expected === 'error' ? 1 : 0);
    if (expected === 'warn') {
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          deferred
            ? 'Shared "demo-lib": runtime share load failed; using the local fallback.'
            : 'Shared "demo-lib": provider from "remote"'
        ),
        issue
      );
      expect(cached).toBe(localModule);
      expect(cacheWrite).not.toHaveBeenCalled();
    }
    if (expected === 'error') {
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to bridge external shared module "demo-lib"'),
        issue
      );
    }
    if (scenario === 'writing the loaded share throws') expect(cacheWrite).toHaveBeenCalledOnce();
    if (expected === 'none') expect(cached).toBe(externalModule);
  });

  it('removes an absent pinned provider when the runtime returns false', async () => {
    const provider: RuntimeBridgeProvider = {
      from: 'plugin-host',
      version: '18.3.1',
      get: async () => () => ({ marker: 'plugin-react' }),
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {};
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async () => false,
    });

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        undefined,
        provider,
        false
      )
    ).resolves.toBeUndefined();
    expect(versionMap['18.3.1']).toBeUndefined();
  });

  it('preserves a provider that replaces a pin before a rejected runtime load settles', async () => {
    const currentProvider: RuntimeBridgeProvider = {
      from: 'host',
      get: async () => () => ({ marker: 'host-react' }),
    };
    const replacement: RuntimeBridgeProvider = {
      from: 'later-host',
      lib: () => ({ marker: 'later-react' }),
    };
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.3.1': currentProvider,
    };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: async () => {
        versionMap['18.3.1'] = replacement;
        throw new Error('broken runtime provider');
      },
    });

    await expect(
      loadPinnedShare(
        'react',
        { requiredVersion: '^18.0.0' },
        versionMap,
        '18.3.1',
        currentProvider,
        currentProvider
      )
    ).rejects.toThrow('broken runtime provider');
    expect(versionMap['18.3.1']).toBe(replacement);
  });

  it('does not resolve a provider replaced during an awaited runtime load', async () => {
    let markStarted!: () => void;
    let resolveFactory!: (factory: () => unknown) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pendingFactory = new Promise<() => unknown>((resolve) => {
      resolveFactory = resolve;
    });
    const versionMap: Record<string, RuntimeBridgeProvider> = {
      '18.3.1': {
        from: 'host',
        get: () => {
          markStarted();
          return pendingFactory;
        },
      },
    };
    const loadPinnedShare = await getRuntimeBridgeLoader({
      loadShare: createRuntimeShareLoader(versionMap) as (
        pkg: string,
        options: unknown
      ) => Promise<unknown>,
    });
    const load = loadPinnedShare(
      'react',
      { requiredVersion: '18.3.1' },
      versionMap,
      '18.3.1',
      versionMap['18.3.1'],
      versionMap['18.3.1']
    );

    await started;
    expect(versionMap['18.3.1']).toMatchObject({
      from: 'host',
      version: '18.3.1',
      scope: ['default'],
    });
    const replacement = { from: 'later-host', lib: () => ({ marker: 'later-react' }) };
    versionMap['18.3.1'] = replacement;
    resolveFactory(() => ({ marker: 'stale-react' }));

    await expect(load).resolves.toBeUndefined();
    expect(versionMap['18.3.1']).toBe(replacement);
  });

  it('reuses an already cached singleton for a versioned remote share key', async () => {
    normalizedSharedMock.mockReturnValue({
      react: {
        name: 'react',
        from: '',
        version: '18.3.1',
        scope: 'default',
        shareConfig: {
          singleton: false,
          requiredVersion: '^18.3.1',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain(
      'const singletonCacheDescriptor = __mfGetSharedCacheDescriptor(pkg, true, share.version, share.scope);'
    );
    expect(code).toContain(
      '__mfReadSharedCacheOwner(__mfModuleCache.share, singletonCacheDescriptor)'
    );
    expect(code.indexOf('const singletonCacheDescriptor')).toBeLessThan(
      code.indexOf(`await Promise.all(await initRes.initializeSharing('default'`)
    );
  });

  it('does not directly seed import-enabled shared modules before runtime sharing', async () => {
    normalizedSharedMock.mockReturnValue({
      react: {
        name: 'react',
        from: '',
        version: '19.2.4',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '^19.2.4',
          strictVersion: false,
        },
      },
    });
    const mod = await import('../virtualRemoteEntry');

    mod.getUsedShares(normalizedOptionsMock).clear();
    mod.addUsedShares('react', normalizedOptionsMock);

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: normalizedSharedMock(),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    const initializeSharingCall = code.indexOf(
      `await Promise.all(await initRes.initializeSharing('default'`
    );
    const bridgeCall = code.indexOf('await __mfBridgeExternalSharedProvider(');
    expect(initializeSharingCall).toBeGreaterThan(-1);
    expect(bridgeCall).toBeGreaterThan(initializeSharingCall);
    expect(code).not.toContain(
      'const mod = await import("virtual:mf:remote__prebuild__react__prebuild__.js")'
    );
  });

  it('preserves loaded singleton precedence for version-first provider selection', async () => {
    const selectProvider = await getSharedProviderSelector();
    const react18 = { from: 'host-react-18', lib: () => ({ marker: 'react-18' }), loaded: true };
    const react19 = { from: 'host-react-19', lib: () => ({ marker: 'react-19' }) };

    expect(
      selectProvider(
        {
          '18.3.1': react18,
          '19.2.7': react19,
        },
        'react',
        {
          shareConfig: {
            singleton: true,
            requiredVersion: '^19.0.0',
          },
        },
        'version-first'
      )
    ).toBe(react18);
  });

  it('prefers an already loaded provider for import:false shares with loaded-first', async () => {
    const selectProvider = await getSharedProviderSelector();
    const loadedReact18 = { from: 'loaded-host-react-18', loaded: true };
    const react19 = { from: 'host-react-19' };

    expect(
      selectProvider(
        {
          '18.3.1': loadedReact18,
          '19.2.7': react19,
        },
        'react',
        {
          shareConfig: {
            singleton: true,
            requiredVersion: '^18.0.0',
          },
        },
        'loaded-first'
      )
    ).toBe(loadedReact18);
  });

  it('ignores import:false placeholders when selecting an external provider', async () => {
    const selectProvider = await getExternalSharedProviderSelector();
    const localReact = {
      from: 'host',
      version: '18.3.1',
      shareConfig: { singleton: true, requiredVersion: false as const },
    };
    const remotePlaceholder = {
      from: 'remote',
      shareConfig: { singleton: true, import: false, requiredVersion: false },
    };

    expect(
      selectProvider({ '18.3.1': remotePlaceholder }, 'react', localReact, 'loaded-first')
    ).toBeUndefined();
  });

  it("does not satisfy-check the container's own import:false stub", async () => {
    const selectProvider = await getExternalSharedProviderSelector();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ownStub = {
      from: 'host',
      version: '0.0.0',
      shareConfig: { singleton: true, import: false, requiredVersion: '^1.0.0' },
    };

    try {
      expect(
        selectProvider({ '0.0.0': ownStub }, 'demo-lib', ownStub, 'loaded-first')
      ).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('compares external and local singleton providers with version-first', async () => {
    const selectExternalProvider = await getExternalSharedProviderSelector();
    const hostGet = vi.fn();
    const hostReact18 = { from: 'host-react-18', get: hostGet };
    const localReact19 = {
      version: '19.2.0',
      from: 'remote-react-19',
      scope: ['default'],
      loaded: false,
      shareConfig: {
        singleton: true,
        requiredVersion: '^19.0.0',
        strictVersion: false,
      },
    };

    expect(
      selectExternalProvider({ '18.3.1': hostReact18 }, 'react', localReact19, 'version-first')
    ).toBeUndefined();
    expect(hostGet).not.toHaveBeenCalled();

    const localReact17 = {
      ...localReact19,
      version: '17.0.2',
      from: 'remote-react-17',
      shareConfig: {
        ...localReact19.shareConfig,
        requiredVersion: '^17.0.2',
      },
    };
    expect(
      selectExternalProvider({ '18.3.1': hostReact18 }, 'react', localReact17, 'version-first')
    ).toBe(hostReact18);
    expect(
      selectExternalProvider(
        { '17.0.2': { ...localReact17, lib: () => ({ marker: 'local-clone' }) } },
        'react',
        localReact17,
        'version-first'
      )
    ).toBeUndefined();
    expect(hostGet).not.toHaveBeenCalled();
  });

  it('selects a runtime-only host provider for import:false regardless of its sentinel version', async () => {
    const selectExternalProvider = await getExternalSharedProviderSelector();
    const hostProvider = {
      from: 'runtime-host',
      lib: () => ({ marker: 'host' }),
      loaded: true,
    };
    const localStub = {
      version: '1.2.3',
      from: 'remote',
      scope: ['default'],
      loaded: false,
      shareConfig: {
        singleton: true,
        import: false,
        requiredVersion: '*',
        strictVersion: false,
      },
    };

    expect(
      selectExternalProvider({ '0': hostProvider }, 'host-only-package', localStub, 'version-first')
    ).toBe(hostProvider);
  });

  it.each([false, true])(
    'keeps a loaded host singleton ahead of a newer local fallback with version-first (local loaded: %s)',
    async (localLoaded) => {
      const selectExternalProvider = await getExternalSharedProviderSelector();
      const hostReact18 = {
        from: 'host-react-18',
        lib: () => ({ marker: 'host-react' }),
        loaded: true,
      };
      const localReact19 = {
        version: '19.2.0',
        from: 'remote-react-19',
        scope: ['default'],
        loaded: localLoaded,
        ...(localLoaded ? { lib: () => ({ marker: 'local-react' }) } : {}),
        shareConfig: {
          singleton: true,
          requiredVersion: '^19.0.0',
          strictVersion: false,
        },
      };

      expect(
        selectExternalProvider({ '18.3.1': hostReact18 }, 'react', localReact19, 'version-first')
      ).toBe(hostReact18);
    }
  );

  it('selects only active external providers with loaded-first', async () => {
    const selectExternalProvider = await getExternalSharedProviderSelector();
    const hostGet = vi.fn(async () => () => ({ marker: 'host-react' }));
    const hostReact18 = { from: 'host-react-18', get: hostGet, loaded: 1 };
    const localReact19 = {
      version: '19.2.0',
      from: 'remote-react-19',
      scope: ['default'],
      loaded: false,
      shareConfig: {
        singleton: true,
        requiredVersion: false as const,
        strictVersion: false,
      },
    };

    expect(
      selectExternalProvider({ '18.3.1': hostReact18 }, 'react', localReact19, 'loaded-first')
    ).toBe(hostReact18);

    expect(
      selectExternalProvider(
        { '18.3.1': { from: hostReact18.from, get: hostGet } },
        'react',
        localReact19,
        'loaded-first'
      )
    ).toBeUndefined();
    expect(hostGet).not.toHaveBeenCalled();
  });

  it('retains an unloaded same-version parent provider with loaded-first', async () => {
    const selectExternalProvider = await getExternalSharedProviderSelector();
    const hostGet = vi.fn(async () => () => ({ marker: 'host-react' }));
    const hostReact = { from: 'host', get: hostGet };
    const localReact = {
      version: '18.3.1',
      from: 'remote',
      scope: ['default'],
      loaded: false,
      shareConfig: {
        singleton: true,
        requiredVersion: '^18.0.0',
        strictVersion: false,
      },
    };

    expect(
      selectExternalProvider({ '18.3.1': hostReact }, 'react', localReact, 'loaded-first')
    ).toBe(hostReact);
    expect(hostGet).not.toHaveBeenCalled();
  });

  it('does not emit the public resolve hook during external provider speculation', async () => {
    const selectProvider = await getExternalSharedProviderSelector();
    const pluginProvider = { from: 'plugin-provider', get: vi.fn() };
    const defaultProvider = { from: 'default-provider', get: vi.fn() };
    const localProvider = {
      from: 'remote',
      version: '0.5.0',
      shareConfig: { singleton: true, requiredVersion: '*' },
    };
    const resolveShareHook = {
      emit: vi.fn(),
    };

    expect(
      (selectProvider as (...args: any[]) => unknown)(
        {
          '1.0.0': pluginProvider,
          '2.0.0': defaultProvider,
        },
        'react',
        localProvider,
        'version-first',
        resolveShareHook
      )
    ).toBe(defaultProvider);
    expect(resolveShareHook.emit).not.toHaveBeenCalled();
  });

  it('tracks hook-selected providers that are not the registered map object', async () => {
    const findProviderEntry = await getSharedProviderEntryResolver();
    const registered = { from: 'registered-host', version: '1.0.0' };
    const versions = { '1.0.0': registered };
    const pluginProvider = { from: 'plugin-host', version: '2.0.0' };

    expect(findProviderEntry(versions, registered)).toEqual({
      version: '1.0.0',
      provider: registered,
      registered: true,
    });
    expect(findProviderEntry(versions, pluginProvider)).toEqual({
      version: '2.0.0',
      provider: pluginProvider,
      registered: false,
    });
    const wrappedProvider = { from: 'registered-host' };
    expect(findProviderEntry(versions, wrappedProvider)).toEqual({
      version: '1.0.0',
      provider: wrappedProvider,
      registered: false,
    });
    expect(
      findProviderEntry(
        {
          '1.0.0': registered,
          '1.1.0': { from: 'registered-host' },
        },
        wrappedProvider
      )
    ).toBeUndefined();
  });

  it('matches tilde major ranges when selecting import:false providers', async () => {
    const selectProvider = await getSharedProviderSelector();
    const react100 = { from: 'host-react-1.0.0' };
    const react130 = { from: 'host-react-1.3.0' };
    const react200 = { from: 'host-react-2.0.0' };

    expect(
      selectProvider(
        {
          '1.0.0': react100,
          '1.3.0': react130,
          '2.0.0': react200,
        },
        'react',
        {
          shareConfig: {
            requiredVersion: '~1',
          },
        },
        'version-first'
      )
    ).toBe(react100);
  });

  it('matches hyphen ranges when selecting import:false providers', async () => {
    const selectProvider = await getSharedProviderSelector();
    const dep123 = { from: 'host-dep-1.2.3' };
    const dep234 = { from: 'host-dep-2.3.4' };
    const dep240 = { from: 'host-dep-2.4.0' };

    expect(
      selectProvider(
        {
          '1.2.3': dep123,
          '2.3.4': dep234,
          '2.4.0': dep240,
        },
        'dep',
        {
          shareConfig: {
            requiredVersion: '1.2.3 - 2.3.4',
          },
        },
        'version-first'
      )
    ).toBe(dep123);
  });

  it('does not import runtime share helpers when no shared dependency is configured', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {},
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).not.toContain(
      'import {share as runtimeShare} from "@module-federation/runtime/helpers";'
    );
    expect(code).not.toContain('const __mfSelectSharedProvider');
  });

  it('uses provider selection helper for import:false remote entry bridging', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {
          react: {
            name: 'react',
            version: '19.2.0',
            scope: ['default'],
            shareConfig: {
              singleton: true,
              import: false,
              requiredVersion: '^19.0.0',
            },
          },
        },
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain(
      'import {share as runtimeShare} from "@module-federation/runtime/helpers";'
    );
    expect(code).toContain('const loadedShare = await __mfLoadPinnedRuntimeShare(');
    expect(code).toContain(
      'if (__mfReadSharedCache(__mfModuleCache.share, cacheDescriptor) !== undefined) continue;'
    );
    expect(code).toContain(
      'providerSelection.registered &&\n        versionMap?.[providerSelection.version] !== actualProvider'
    );
    expect(code).not.toContain('versions[Object.keys(versions)[0]]');
  });

  it('aggregates materialized global providers before selecting a shared version', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: {
          react: {
            name: 'react',
            version: '19.2.0',
            scope: ['default'],
            shareConfig: {
              singleton: true,
              import: false,
              requiredVersion: '^19.0.0',
            },
          },
        },
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain('const usedShare = usedShared?.[pkg];');
    expect(code).toContain('if (!usedShare) continue;');
    const globalBridgeCode = code.slice(
      code.indexOf('const allInstances ='),
      code.indexOf("console.error('[Module Federation] Failed to bridge external shared modules'")
    );
    expect(globalBridgeCode).toContain('const globalVersionsByPackage = Object.create(null);');
    expect(globalBridgeCode).toContain('for (const [, scopes] of Object.entries(allInstances))');
    expect(globalBridgeCode).toContain('if (!provider.lib) continue;');
    expect(globalBridgeCode).toContain('const passedVersions = initialShared[pkg];');
    expect(globalBridgeCode).toContain('const bridgeSelection = bridgeSelections.get(pkg);');
    expect(globalBridgeCode).toContain('if (!passedVersions) continue;');
    expect(globalBridgeCode).toContain('if (!bridgeSelection) continue;');
    expect(globalBridgeCode).toContain('if (bridgeSelection.version !== version) continue;');
    expect(globalBridgeCode).toContain(
      'if (!__mfMatchesSharedProvider(provider, bridgeSelection.provider)) continue;'
    );
    expect(globalBridgeCode).toContain('const passedProvider = passedVersions[version];');
    expect(globalBridgeCode).toContain('const matchesPassedProvider =');
    expect(globalBridgeCode).toContain(
      'passedProvider?.from && provider.from === passedProvider.from'
    );
    expect(globalBridgeCode).toContain(
      'if (provider === usedShare || (usedShare.from && provider.from === usedShare.from)) continue;'
    );
    expect(globalBridgeCode).toContain(
      'for (const batch of __mfMaterializedShareBatches) await Promise.all'
    );
    expect(globalBridgeCode).toContain('const versionMap = globalVersionsByPackage[pkg];');
    expect(globalBridgeCode.indexOf('for (const [, scopes]')).toBeLessThan(
      globalBridgeCode.indexOf('await __mfBridgeExternalSharedProvider(')
    );
    expect(globalBridgeCode).toMatch(
      /await __mfBridgeExternalSharedProvider\(\s*pkg,\s*usedShared\[pkg\],\s*versionMap,\s*initialShared\[pkg\],\s*bridgeSelections\.get\(pkg\)\s*\)/
    );
  });

  it('uses null-prototype aggregation maps for reserved shared package names', async () => {
    const mod = await import('../virtualRemoteEntry');

    const code = mod.generateRemoteEntry(
      {
        internalName: '__mfe_internal__remote',
        name: 'remote',
        filename: 'remoteEntry.js',
        exposes: {},
        remotes: {},
        shared: Object.fromEntries(
          ['constructor', 'toString', '__proto__'].map((name) => [
            name,
            {
              name,
              version: '1.0.0',
              scope: ['default'],
              shareConfig: { singleton: true, requiredVersion: false },
            },
          ])
        ),
        runtimePlugins: [],
        shareScope: 'default',
        shareStrategy: 'version-first',
      } as any,
      'virtual:exposes',
      'serve'
    );

    expect(code).toContain('const globalVersionsByPackage = Object.create(null);');
    expect(code).toContain('globalVersionsByPackage[pkg] = Object.create(null)');
  });
});
