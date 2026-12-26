import type {
  ConfigEnv,
  ConfigPluginContext,
  InlineConfig,
  MinimalPluginContextWithoutEnvironment,
  ResolvedConfig,
  UserConfig,
} from 'vite';
import type { ParseCompletion } from '../pluginModuleParseEnd';
import { resolveConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { normalizePathForImport } from '../../utils/buildPaths';
import { getImportAnalysis } from '../../utils/importAnalysis';
import { isSharedEntryLookup } from '../../utils/sharedSource';

const {
  hasPackageDependencyMock,
  existsSyncMock,
  readFileSyncMock,
  readdirSyncMock,
  statSyncMock,
  addUsedSharesMock,
  refreshHostAutoInitMock,
  writeLoadShareModuleMock,
  writeLocalSharedImportMapMock,
  writePreBuildLibPathMock,
  getInstalledPackageEntryMock,
  getPackageExportSpecifiersForFileMock,
  findPackageInDependentsMock,
  isPackageInstalledMock,
  hasTreeShakingSharedProviderMock,
  getTreeShakingSharedProviderImportIdMock,
  getTreeShakingSharedProviderNameMock,
} = vi.hoisted(() => ({
  hasPackageDependencyMock: vi.fn<(pkg: string, cwd?: string) => boolean>(),
  existsSyncMock: vi.fn<(path: string) => boolean>(() => false),
  readFileSyncMock: vi.fn<(path: string) => string>(() => '{}'),
  readdirSyncMock: vi.fn<(dir: string, opts?: unknown) => unknown[]>(() => []),
  statSyncMock: vi.fn<(file: string) => { size: number; isFile: () => boolean }>(() => ({
    size: 128,
    isFile: () => true,
  })),
  addUsedSharesMock: vi.fn<(pkg: string) => void>(),
  isPackageInstalledMock: vi.fn<(pkg: string) => boolean>(() => true),
  refreshHostAutoInitMock: vi.fn<() => void>(),
  writeLoadShareModuleMock: vi.fn(),
  writeLocalSharedImportMapMock: vi.fn<() => void>(),
  writePreBuildLibPathMock: vi.fn(),
  getInstalledPackageEntryMock: vi.fn<
    (
      pkg: string,
      opts?: {
        cwd?: string;
        packageName?: string;
        conditions?: string[];
        resolveSubpathWithRequire?: boolean;
      }
    ) => string | undefined
  >(() => undefined),
  getPackageExportSpecifiersForFileMock: vi.fn<
    (
      pkg: string,
      relFilePath: string,
      opts?: {
        cwd?: string;
        packageName?: string;
        conditions?: string[];
        resolveSubpathWithRequire?: boolean;
      }
    ) => string[]
  >(() => []),
  findPackageInDependentsMock: vi.fn<(packageName: string, cwd: string) => unknown>(
    () => undefined
  ),
  hasTreeShakingSharedProviderMock: vi.fn<(pkg: string, shareItem?: unknown) => boolean>(
    () => false
  ),
  getTreeShakingSharedProviderImportIdMock: vi.fn(
    (pkg: string) => `virtual:tree-shaking-provider:${pkg}`
  ),
  getTreeShakingSharedProviderNameMock: vi.fn(
    (pkg: string) => `tree-shaking-provider-${pkg.replace(/\//g, '_')}`
  ),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: existsSyncMock,
    readFileSync: readFileSyncMock,
    readdirSync: readdirSyncMock,
    statSync: statSyncMock,
  };
});

type PackageUtils = typeof import('../../utils/packageUtils');

vi.mock('../../utils/packageUtils', async (importOriginal) => ({
  localSourcePackages: new Set(),
  // The shared-cache key format must come from the real module; copies here drift from it.
  getSharedCacheDescriptor: (await importOriginal<PackageUtils>()).getSharedCacheDescriptor,
  sharedCacheHelperCode: (await importOriginal<PackageUtils>()).sharedCacheHelperCode,
  isFile: (await importOriginal<PackageUtils>()).isFile,
  hasPackageDependency: hasPackageDependencyMock,
  getInstalledPackageEntry: getInstalledPackageEntryMock,
  isPackageExportAvailable: () => true,
  isPackageInstalled: isPackageInstalledMock,
  getPackageExportSpecifiersForFile: getPackageExportSpecifiersForFileMock,
  findPackageInDependents: findPackageInDependentsMock,
  getInstalledPackageJson: vi.fn((pkg: string) => {
    const match = pkg.match(/^(?:@[^/]+\/)?[^/]+/);
    const packageName = match ? match[0] : pkg;
    const packageJsonPath = `/repo/apps/remote/node_modules/${packageName}/package.json`;
    if (!existsSyncMock(packageJsonPath)) return undefined;
    return {
      path: packageJsonPath,
      dir: `/repo/apps/remote/node_modules/${packageName}`,
      packageJson: JSON.parse(readFileSyncMock(packageJsonPath)),
    };
  }),
  setPackageDetectionCwd: vi.fn(),
  getPackageDetectionCwd: vi.fn(() => '/repo/apps/remote'),
  resolveImportPath: vi.fn(
    (specifier: string) => `/repo/apps/remote/node_modules/${specifier}/index.js`
  ),
  getIsRolldown: () => false,
  packageNameEncode: (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_'),
  getPackageName: (pkg: string) => {
    const match = pkg.match(/^(?:@[^/]+\/)?[^/]+/);
    return match ? match[0] : pkg;
  },
  getPackageNameFromNodeModulePath: (filePath: string) => {
    const normalized = normalizePathForImport(filePath);
    const marker = '/node_modules/';
    const index = normalized.lastIndexOf(marker);
    if (index < 0) return undefined;
    const [first, second] = normalized.slice(index + marker.length).split('/');
    return first?.startsWith('@') ? `${first}/${second}` : first;
  },
}));

vi.mock('../../utils/VirtualModule', () => ({
  MF_OWNER_INFIX: '__mf_owner__',
  default: class MockVirtualModule {
    static findModule(tag: string, value: string) {
      const [, name] = value.split(tag);
      return name ? { name } : undefined;
    }
    getImportId() {
      return 'mock-import-id';
    }
    writeSync() {}
  },
  assertModuleFound: (_tag: string, value: string) => ({
    name: value.startsWith('transitive-no-override')
      ? 'transitive-no-override'
      : value.startsWith('transitive') || value.startsWith('transitive/')
        ? 'transitive'
        : value.startsWith('react')
          ? 'react'
          : value,
  }),
}));

import {
  NormalizedModuleFederationOptions,
  NormalizedShared,
  normalizeModuleFederationOptions,
} from '../../utils/normalizeModuleFederationOptions';
import {
  getLocalSharedImportMapPath,
  getResolvedLocalSharedImportMapId,
  getUsedShares,
  writeLocalSharedImportMap,
} from '../../virtualModules';
import {
  excludeSharedSubDependencies,
  findSharedKey,
  getRuntimeImportSpecifiers,
  isSharedPackageDependency,
  proxySharedModule,
} from '../pluginProxySharedModule_preBuild';
import { getInstalledPackageJson } from '../../utils/packageUtils';

let currentOptions: NormalizedModuleFederationOptions;
const getNormalizeModuleFederationOptions = () => currentOptions;

const sourceFile = (name: string) => ({ name, isDirectory: () => false, isFile: () => true });

type AliasEntry = {
  find: RegExp;
  replacement?: string | ((value: string) => string);
};

type MockUserConfig = UserConfig & {
  resolve: {
    alias: AliasEntry[];
  };
};

const preBuildShareItemMap = new Map<string, NormalizedShared[string] | undefined>();
let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

function getProxyPlugin(plugins: ReturnType<typeof proxySharedModule>) {
  return plugins[1];
}

function getSharedResolvePlugin(plugins: ReturnType<typeof proxySharedModule>) {
  return plugins[3];
}

function getPrebuildResolvePlugin(plugins: ReturnType<typeof proxySharedModule>) {
  return plugins[4];
}

function getTreeShakingGraphPlugin(plugins: ReturnType<typeof proxySharedModule>) {
  return plugins[2];
}

function getLocalSharedImportMapPlugin(plugins: ReturnType<typeof proxySharedModule>) {
  return plugins[0];
}

type TestPluginMeta = {
  rollupVersion: string;
  rolldownVersion: string;
  viteVersion: string;
  watchMode: boolean;
};

function createPluginMeta(overrides: Partial<TestPluginMeta> = {}): TestPluginMeta {
  return {
    rollupVersion: '4.0.0',
    rolldownVersion: '1.0.0',
    viteVersion: '7.0.0',
    watchMode: false,
    ...overrides,
  };
}

vi.mock('../../virtualModules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../virtualModules')>();
  return {
    ...actual,
    addUsedShares: (pkg: string, options?: any) => {
      addUsedSharesMock(pkg);
      return actual.addUsedShares(pkg, options);
    },
    refreshHostAutoInit: (options?: any) => {
      refreshHostAutoInitMock();
      return actual.refreshHostAutoInit(options);
    },
    writeLoadShareModule: (
      pkg: string,
      shareItem: NormalizedShared[string],
      command: 'serve' | 'build',
      options: NormalizedModuleFederationOptions
    ) => {
      writeLoadShareModuleMock(pkg, shareItem, command);
      return actual.writeLoadShareModule(pkg, shareItem, command, options);
    },
    writePreBuildLibPath: (pkg: string, shareItem?: NormalizedShared[string]) => {
      writePreBuildLibPathMock(pkg, shareItem);
      preBuildShareItemMap.set(pkg, shareItem);
    },
    writeLocalSharedImportMap: (options?: any) => {
      writeLocalSharedImportMapMock();
      return actual.writeLocalSharedImportMap(options);
    },
    getPreBuildShareItem: (pkg: string) => preBuildShareItemMap.get(pkg),
    hasTreeShakingSharedProvider: hasTreeShakingSharedProviderMock,
    getTreeShakingSharedProviderImportId: getTreeShakingSharedProviderImportIdMock,
    getTreeShakingSharedProviderName: getTreeShakingSharedProviderNameMock,
    getConcreteSharedImportSource: (pkg: string, shareItem?: NormalizedShared[string]) =>
      typeof shareItem?.shareConfig.import === 'string'
        ? shareItem.shareConfig.import
        : pkg === 'transitive-no-override'
          ? '/workspace/packages/transitive-no-override/dist/index.js'
          : undefined,
  };
});

function makeShared(): NormalizedShared {
  return {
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
    vue: {
      name: 'vue',
      from: '',
      version: '3.4.0',
      scope: 'default',
      shareConfig: {
        singleton: false,
        requiredVersion: '^3.4.0',
        strictVersion: false,
      },
    },
    transitive: {
      name: 'transitive',
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        import: '/abs/transitive/index.js',
        singleton: false,
        requiredVersion: '^1.0.0',
        strictVersion: false,
      },
    },
    'react-dom': {
      name: 'react-dom',
      from: '',
      version: '19.2.4',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: '^19.2.4',
        strictVersion: false,
      },
    },
    'transitive-no-override': {
      name: 'transitive-no-override',
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: false,
        requiredVersion: '^1.0.0',
        strictVersion: false,
      },
    },
  };
}

const hostRemotes = {
  remote: {
    name: 'remote',
    entry: 'https://example.com/remoteEntry.js',
    type: 'module',
  },
};

describe('pluginProxySharedModule_preBuild', () => {
  describe('findSharedKey', () => {
    it('matches exact keys, wildcard keys, Vue aliases, and common subpaths', () => {
      const shared = makeShared();
      shared['@scope/ui/'] = {
        name: '@scope/ui/',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: false,
          requiredVersion: '^1.0.0',
          strictVersion: false,
        },
      };

      expect(findSharedKey('react', shared)).toBe('react');
      expect(findSharedKey('@scope/ui/button', shared)).toBe('@scope/ui/');
      expect(findSharedKey('vue/dist/vue.esm-bundler.js', shared)).toBe('vue');
      expect(findSharedKey('react/jsx-runtime', shared)).toBe('react');
      expect(findSharedKey('react-dom/client', shared)).toBe('react-dom');
    });

    it('matches an aliased shared dependency by its configured request', () => {
      const shared: NormalizedShared = {
        'my-alias': {
          name: 'my-alias',
          from: '',
          version: '19.2.4',
          scope: 'default',
          shareConfig: {
            import: 'react',
            request: 'react',
            shareKey: 'react',
            singleton: true,
            requiredVersion: '^19.2.4',
            strictVersion: false,
          },
        },
      };

      expect(findSharedKey('react', shared)).toBe('my-alias');
    });

    it('does not expand an explicit exact request to common package subpaths', () => {
      const shared: NormalizedShared = {
        'my-alias': {
          name: 'my-alias',
          from: '',
          version: '19.2.4',
          scope: 'default',
          shareConfig: {
            import: 'react',
            request: 'react',
            shareKey: 'react',
            singleton: true,
            requiredVersion: '^19.2.4',
            strictVersion: false,
          },
        },
      };

      expect(findSharedKey('react/jsx-runtime', shared)).toBeUndefined();
    });

    it('matches prefix requests while returning the configured alias key', () => {
      const shared: NormalizedShared = {
        'my-lodash/': {
          name: 'my-lodash/',
          from: '',
          version: '4.17.21',
          scope: 'default',
          shareConfig: {
            request: 'lodash/',
            shareKey: 'lodash/',
            singleton: false,
            requiredVersion: '^4.17.21',
            strictVersion: false,
          },
        },
      };

      expect(findSharedKey('lodash/debounce', shared)).toBe('my-lodash/');
    });

    it('prefers the longest trailing-slash wildcard prefix', () => {
      const wildcardShare = (name: string): NormalizedShared[string] => ({
        name,
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: false,
          requiredVersion: '^1.0.0',
          strictVersion: false,
        },
      });

      // Shorter prefix inserted first so first-key-wins would pick `@scope/ui/`.
      const shorterFirst: NormalizedShared = {
        '@scope/ui/': wildcardShare('@scope/ui/'),
        '@scope/ui/forms/': wildcardShare('@scope/ui/forms/'),
      };
      expect(findSharedKey('@scope/ui/forms/Button', shorterFirst)).toBe('@scope/ui/forms/');
      expect(findSharedKey('@scope/ui/button', shorterFirst)).toBe('@scope/ui/');

      const longerFirst: NormalizedShared = {
        '@scope/ui/forms/': wildcardShare('@scope/ui/forms/'),
        '@scope/ui/': wildcardShare('@scope/ui/'),
      };
      expect(findSharedKey('@scope/ui/forms/Button', longerFirst)).toBe('@scope/ui/forms/');
      expect(findSharedKey('@scope/ui/button', longerFirst)).toBe('@scope/ui/');
    });

    it('caches per source without changing misses', () => {
      const shared = makeShared();

      expect(findSharedKey('missing-dep/subpath', shared)).toBeUndefined();
      expect(findSharedKey('missing-dep/subpath', shared)).toBeUndefined();
    });

    it('does not implicitly share common subpaths when the package uses import:false', () => {
      const shared = makeShared();
      shared.react.shareConfig.import = false;

      // Bare `react` + import:false shares only the package root. Known JSX
      // subpaths are not auto-mapped (that would invent unfulfillable
      // runtime-only entries). Opt into namespace coverage with `react/` instead.
      expect(findSharedKey('react', shared)).toBe('react');
      expect(findSharedKey('react/jsx-runtime', shared)).toBeUndefined();

      const explicitlyShared = makeShared();
      explicitlyShared.react.shareConfig.import = false;
      explicitlyShared['react/jsx-runtime'] = {
        ...explicitlyShared.react,
        name: 'react/jsx-runtime',
      };
      expect(findSharedKey('react/jsx-runtime', explicitlyShared)).toBe('react/jsx-runtime');
    });

    it('covers imported react subpaths via a consumer-only react/ namespace prefix', () => {
      const shared: NormalizedShared = {
        'react/': {
          name: 'react/',
          from: '',
          version: '19.2.4',
          scope: 'default',
          shareConfig: {
            singleton: true,
            import: false,
            requiredVersion: '^19.2.4',
            strictVersion: false,
          },
        },
      };

      expect(findSharedKey('react', shared)).toBe('react/');
      expect(findSharedKey('react/jsx-runtime', shared)).toBe('react/');
      expect(findSharedKey('react/jsx-dev-runtime', shared)).toBe('react/');
      // Namespace coverage, not a hardcoded JSX list: any imported subpath matches.
      expect(findSharedKey('react/compiler-runtime', shared)).toBe('react/');
      expect(findSharedKey('react/some-future-export', shared)).toBe('react/');
    });

    it('does not share react-dom/server* via a browser-wide react-dom/ prefix', () => {
      // normalize collapses react-dom/ (see normalizeModuleFederationOption tests).
      // With import:false on the package root, server* must not be auto-mapped.
      // Browser-safe client sharing stays an explicit key.
      const collapsed = makeShared();
      collapsed['react-dom'].shareConfig.import = false;
      expect(findSharedKey('react-dom/server', collapsed)).toBeUndefined();
      expect(findSharedKey('react-dom/server.browser', collapsed)).toBeUndefined();
      expect(findSharedKey('react-dom/client', collapsed)).toBeUndefined();

      // New object: findSharedKey caches its matcher per `shared` reference.
      const withClient = makeShared();
      withClient['react-dom'].shareConfig.import = false;
      withClient['react-dom/client'] = {
        ...withClient['react-dom'],
        name: 'react-dom/client',
      };
      expect(findSharedKey('react-dom/client', withClient)).toBe('react-dom/client');
      expect(findSharedKey('react-dom/server', withClient)).toBeUndefined();
      expect(findSharedKey('react-dom/server.browser', withClient)).toBeUndefined();
    });

    it('auto-maps react-dom/client (and profiling) but not server* for a local provider', () => {
      const shared = makeShared();
      expect(findSharedKey('react-dom/client', shared)).toBe('react-dom');
      expect(findSharedKey('react-dom/profiling', shared)).toBe('react-dom');
      expect(findSharedKey('react-dom/server', shared)).toBeUndefined();
      expect(findSharedKey('react-dom/server.browser', shared)).toBeUndefined();
    });

    it('auto-maps solid-js jsx runtimes and zustand middleware/shallow for a local provider', () => {
      const shared: NormalizedShared = {
        'solid-js': {
          name: 'solid-js',
          from: '',
          version: '1.9.0',
          scope: 'default',
          shareConfig: {
            singleton: true,
            requiredVersion: '^1.9.0',
            strictVersion: false,
          },
        },
        zustand: {
          name: 'zustand',
          from: '',
          version: '5.0.0',
          scope: 'default',
          shareConfig: {
            singleton: true,
            requiredVersion: '^5.0.0',
            strictVersion: false,
          },
        },
      };

      expect(findSharedKey('solid-js/jsx-runtime', shared)).toBe('solid-js');
      expect(findSharedKey('solid-js/jsx-dev-runtime', shared)).toBe('solid-js');
      expect(findSharedKey('solid-js/web', shared)).toBe('solid-js');
      expect(findSharedKey('zustand/middleware', shared)).toBe('zustand');
      expect(findSharedKey('zustand/shallow', shared)).toBe('zustand');
      expect(findSharedKey('zustand/vanilla', shared)).toBe('zustand');
      expect(findSharedKey('zustand/context', shared)).toBeUndefined();
    });

    it('does not auto-map solid-js or zustand common subpaths when the package uses import:false', () => {
      const shared: NormalizedShared = {
        'solid-js': {
          name: 'solid-js',
          from: '',
          version: '1.9.0',
          scope: 'default',
          shareConfig: {
            singleton: true,
            import: false,
            requiredVersion: '^1.9.0',
            strictVersion: false,
          },
        },
        zustand: {
          name: 'zustand',
          from: '',
          version: '5.0.0',
          scope: 'default',
          shareConfig: {
            singleton: true,
            import: false,
            requiredVersion: '^5.0.0',
            strictVersion: false,
          },
        },
      };

      expect(findSharedKey('solid-js', shared)).toBe('solid-js');
      expect(findSharedKey('solid-js/jsx-runtime', shared)).toBeUndefined();
      expect(findSharedKey('solid-js/jsx-dev-runtime', shared)).toBeUndefined();
      expect(findSharedKey('zustand', shared)).toBe('zustand');
      expect(findSharedKey('zustand/middleware', shared)).toBeUndefined();
      expect(findSharedKey('zustand/shallow', shared)).toBeUndefined();
    });

    it('keeps explicit react-dom server shares available', () => {
      const shared = makeShared();
      shared['react-dom/server'] = {
        ...shared['react-dom'],
        name: 'react-dom/server',
      };

      expect(findSharedKey('react-dom/server', shared)).toBe('react-dom/server');
      expect(findSharedKey('react-dom/server.browser', shared)).toBeUndefined();
    });

    // findSharedKey memoizes its matcher per `shared` object reference. If
    // something (e.g. the entry-import scanner) resolves a source through the
    // matcher before excludeSharedSubDependencies deletes that key from the
    // same (in-place mutated) `shared` object, a later lookup must not keep
    // resolving the now-deleted key from the stale cached matcher — otherwise
    // callers downstream (e.g. writeLoadShareModule) dereference an undefined
    // shareItem and crash.
    it('stops resolving a key excludeSharedSubDependencies deletes, even if already cached', () => {
      hasPackageDependencyMock.mockReturnValue(false);
      existsSyncMock.mockImplementation(
        (p: string) => p === '/repo/apps/remote/node_modules/pkg-a/package.json'
      );
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === '/repo/apps/remote/node_modules/pkg-a/package.json') {
          return JSON.stringify({ name: 'pkg-a', dependencies: { 'pkg-b': '^1.0.0' } });
        }
        return '{}';
      });

      const shared: NormalizedShared = {
        'pkg-a': {
          name: 'pkg-a',
          from: '',
          version: '1.0.0',
          scope: 'default',
          shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
        },
        'pkg-b': {
          name: 'pkg-b',
          from: '',
          version: '1.0.0',
          scope: 'default',
          shareConfig: { singleton: false, requiredVersion: '^1.0.0', strictVersion: false },
        },
      };

      // Prime findSharedKey's cached matcher for this `shared` object, as the
      // entry-import scanner does before excludeSharedSubDependencies runs.
      expect(findSharedKey('pkg-b', shared)).toBe('pkg-b');

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      excludeSharedSubDependencies(shared);
      warnSpy.mockRestore();

      expect(shared).not.toHaveProperty('pkg-b');
      expect(findSharedKey('pkg-b', shared)).toBeUndefined();

      existsSyncMock.mockReset().mockReturnValue(false);
      readFileSyncMock.mockReset().mockReturnValue('{}');
    });
  });

  beforeEach(() => {
    hasPackageDependencyMock.mockReset();
    addUsedSharesMock.mockReset();
    refreshHostAutoInitMock.mockReset();
    writeLoadShareModuleMock.mockReset();
    writeLocalSharedImportMapMock.mockReset();
    writePreBuildLibPathMock.mockReset();
    getInstalledPackageEntryMock.mockReset();
    getInstalledPackageEntryMock.mockReturnValue(undefined);
    getPackageExportSpecifiersForFileMock.mockReset();
    getPackageExportSpecifiersForFileMock.mockReturnValue([]);
    findPackageInDependentsMock.mockReset();
    isPackageInstalledMock.mockReset();
    isPackageInstalledMock.mockReturnValue(true);
    hasTreeShakingSharedProviderMock.mockReset();
    hasTreeShakingSharedProviderMock.mockReturnValue(false);
    getTreeShakingSharedProviderImportIdMock.mockClear();
    getTreeShakingSharedProviderNameMock.mockClear();
    if (getNormalizeModuleFederationOptions())
      getUsedShares(getNormalizeModuleFederationOptions()).clear();
    preBuildShareItemMap.clear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  it('serves localSharedImportMap as a pure Vite virtual module', async () => {
    const options = normalizeModuleFederationOptions({
      name: 'host',
      exposes: {},
      remotes: {},
      shared: {
        react: {
          singleton: true,
        },
      },
    });

    const plugins = proxySharedModule({ shared: makeShared(), federationOptions: options });
    const plugin = getLocalSharedImportMapPlugin(plugins);
    const importId = getLocalSharedImportMapPath(options);
    const resolvedId = getResolvedLocalSharedImportMapId(options);

    expect(callHook(plugin.resolveId, {} as any, importId, undefined, {} as any)).toBe(resolvedId);

    const code = await callHook(plugin.load, {} as any, resolvedId, {} as any);
    expect(code).toContain('export {');
    expect(code).toContain('usedShared');
    expect(code).toContain('@module-federation/runtime');
  });

  it('fails the build when a share is first used after a parse timeout forced the map out (#1610)', async () => {
    const options = normalizeModuleFederationOptions({ name: 'host', shared: { 'rxjs/': {} } });
    const load = async (completion: ParseCompletion | undefined) => {
      const plugin = getLocalSharedImportMapPlugin(
        proxySharedModule({
          shared: options.shared,
          federationOptions: options,
          getParsePromise: () => Promise.resolve(completion),
        })
      );
      await callHook(plugin.load, {} as any, getResolvedLocalSharedImportMapId(options), {} as any);
      return plugin;
    };
    const error = vi.fn();

    // Late module without a share: the forced map is still complete.
    callHook((await load({ complete: false, reason: 'idle-timeout' })).buildEnd, { error } as any);
    expect(error).not.toHaveBeenCalled();

    const complete = await load({ complete: true, reason: 'graph-complete' });
    const forced = await load({ complete: false, reason: 'idle-timeout' });
    getUsedShares(options).add('rxjs/operators');
    callHook(complete.buildEnd, { error } as any);
    expect(error).not.toHaveBeenCalled();
    callHook(forced.buildEnd, { error } as any);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('rxjs/operators'));
  });

  it('emits tree-shaking providers into the owning federation output directory', async () => {
    hasTreeShakingSharedProviderMock.mockReturnValue(true);
    const optionsA = normalizeModuleFederationOptions({
      name: 'same-host',
      treeShakingDir: 'tenant-a',
      shared: {
        react: { treeShaking: { mode: 'runtime-infer', usedExports: ['createElement'] } },
      },
    });
    currentOptions = normalizeModuleFederationOptions({
      name: 'same-host',
      treeShakingDir: 'tenant-b',
      shared: {
        react: { treeShaking: { mode: 'runtime-infer', usedExports: ['createElement'] } },
      },
    });

    const plugins = proxySharedModule({
      shared: optionsA.shared,
      federationOptions: optionsA,
    });
    callHook(
      getProxyPlugin(plugins).config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' }
    );
    const emitFile = vi.fn(() => 'asset-id');
    await callHook(
      getLocalSharedImportMapPlugin(plugins).load,
      { emitFile } as any,
      getResolvedLocalSharedImportMapId(optionsA),
      {} as any
    );

    expect(emitFile).toHaveBeenCalledWith(
      expect.objectContaining({
        fileName: 'tenant-a/tree-shaking-provider-react.js',
      })
    );
  });

  it('invalidates only the owning dev server local shared map', () => {
    const optionsA = normalizeModuleFederationOptions({ name: 'same-host', shared: {} });
    const optionsB = normalizeModuleFederationOptions({ name: 'same-host', shared: {} });
    const moduleA = {} as any;
    const moduleB = {} as any;
    const invalidateA = vi.fn();
    const invalidateB = vi.fn();
    const pluginA = getLocalSharedImportMapPlugin(
      proxySharedModule({ shared: optionsA.shared, federationOptions: optionsA })
    );
    const pluginB = getLocalSharedImportMapPlugin(
      proxySharedModule({ shared: optionsB.shared, federationOptions: optionsB })
    );

    callHook(
      pluginA.configureServer,
      {} as any,
      {
        moduleGraph: {
          getModuleById: () => moduleA,
          invalidateModule: invalidateA,
        },
      } as any
    );
    callHook(
      pluginB.configureServer,
      {} as any,
      {
        moduleGraph: {
          getModuleById: () => moduleB,
          invalidateModule: invalidateB,
        },
      } as any
    );

    writeLocalSharedImportMap(optionsA);
    expect(invalidateA).toHaveBeenCalledWith(moduleA);
    expect(invalidateB).not.toHaveBeenCalled();

    writeLocalSharedImportMap(optionsB);
    expect(invalidateB).toHaveBeenCalledWith(moduleB);

    callHook(pluginA.closeBundle, {} as any);
    callHook(pluginB.closeBundle, {} as any);
  });

  it('invalidates the client environment graph and not the SSR graph', () => {
    const options = normalizeModuleFederationOptions({ name: 'ssr-host', shared: {} });
    const clientModule = { id: 'client-map' };
    const ssrModule = { id: 'ssr-map' };
    const invalidateClient = vi.fn();
    const invalidateSsr = vi.fn();
    const invalidateMixed = vi.fn();
    const plugin = getLocalSharedImportMapPlugin(
      proxySharedModule({ shared: options.shared, federationOptions: options })
    );

    callHook(
      plugin.configureServer,
      {} as any,
      {
        environments: {
          client: {
            moduleGraph: {
              getModuleById: () => clientModule,
              invalidateModule: invalidateClient,
            },
          },
          ssr: {
            moduleGraph: {
              getModuleById: () => ssrModule,
              invalidateModule: invalidateSsr,
            },
          },
        },
        moduleGraph: {
          getModuleById: () => clientModule,
          invalidateModule: invalidateMixed,
        },
      } as any
    );

    writeLocalSharedImportMap(options);
    expect(invalidateClient).toHaveBeenCalledWith(clientModule);
    expect(invalidateSsr).not.toHaveBeenCalled();
    expect(invalidateMixed).not.toHaveBeenCalled();

    callHook(plugin.closeBundle, {} as any);
  });

  it('keeps same-package subpaths inside the independent tree-shaking graph', async () => {
    const shared: NormalizedShared = {
      'pkg/': {
        name: 'pkg',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: false,
          requiredVersion: '^1.0.0',
          treeShaking: { mode: 'runtime-infer', usedExports: ['feature'] },
        },
      },
    };
    const graphPlugin = getTreeShakingGraphPlugin(
      proxySharedModule({ federationOptions: getNormalizeModuleFederationOptions(), shared })
    );
    const resolve = vi.fn(async () => ({ id: 'C:\\repo\\node_modules\\pkg\\subpath.js' }));

    const result = await callHook(
      graphPlugin.resolveId,
      { resolve } as any,
      'pkg/subpath',
      'C:\\repo\\node_modules\\pkg\\index.js?__mf_tree_shaking_graph__=pkg',
      {} as any
    );

    expect(resolve).toHaveBeenCalledWith(
      'pkg/subpath',
      'C:/repo/node_modules/pkg/index.js',
      expect.objectContaining({
        custom: expect.objectContaining({ __mfTreeShakingGraph: true }),
        skipSelf: true,
      })
    );
    expect(result).toEqual({
      id: 'C:/repo/node_modules/pkg/subpath.js?__mf_tree_shaking_graph__=pkg',
    });

    resolve.mockResolvedValueOnce({ id: '\0vite/preload-helper.js' });
    const virtualResult = await callHook(
      graphPlugin.resolveId,
      { resolve } as any,
      '\0vite/preload-helper.js',
      'C:\\repo\\node_modules\\pkg\\index.js?__mf_tree_shaking_graph__=pkg',
      {} as any
    );
    expect(virtualResult).toEqual({ id: '\0vite/preload-helper.js' });
  });

  for (const testCase of [
    {
      name: 'does not proxy react through loadShare in serve mode when vinext is enabled',
      source: 'react',
      hasVinext: true,
      hasAstro: false,
      aliasExpected: false,
      shouldProxy: false,
    },
    {
      name: 'does not proxy react through loadShare in serve mode when astro is enabled',
      source: 'react',
      hasVinext: false,
      hasAstro: true,
      aliasExpected: false,
      shouldProxy: false,
    },
    {
      name: 'proxies react through loadShare in serve mode when vinext is disabled',
      source: 'react',
      hasVinext: false,
      hasAstro: false,
      aliasExpected: true,
      shouldProxy: true,
    },
    {
      name: 'proxies non-react shared modules through loadShare in serve mode when vinext is enabled',
      source: 'vue',
      hasVinext: true,
      hasAstro: false,
      aliasExpected: true,
      shouldProxy: true,
    },
    {
      name: 'proxies non-react shared modules through loadShare in serve mode when vinext is disabled',
      source: 'vue',
      hasVinext: false,
      hasAstro: false,
      aliasExpected: true,
      shouldProxy: true,
    },
    {
      name: 'proxies react-dom/client through loadShare when react-dom is shared',
      source: 'react-dom/client',
      hasVinext: false,
      hasAstro: false,
      aliasExpected: true,
      shouldProxy: true,
    },
  ]) {
    it(testCase.name, async () => {
      hasPackageDependencyMock.mockImplementation((pkg: string) => {
        if (pkg === 'vinext') return testCase.hasVinext;
        if (pkg === 'astro') return testCase.hasAstro;
        return false;
      });

      const plugins = proxySharedModule({
        federationOptions: getNormalizeModuleFederationOptions(),
        shared: makeShared(),
      });
      const proxyPlugin = getProxyPlugin(plugins);
      const sharedResolvePlugin = getSharedResolvePlugin(plugins);
      const config: MockUserConfig = {
        resolve: {
          alias: [],
        },
      };

      callHook(
        proxyPlugin.config,
        {
          meta: createPluginMeta(),
          resolve: async (id: string) => ({ id: `/resolved/${id}` }),
        } as unknown as ConfigPluginContext,
        config,
        {
          command: 'serve',
          mode: 'development',
        } as ConfigEnv
      );

      if (!testCase.aliasExpected) {
        const resolution = await callHook(
          sharedResolvePlugin.resolveId,
          {
            resolve: async (id: string) => ({ id: `/resolved/${id}` }),
          } as any,
          testCase.source,
          '/src/main.ts',
          { isEntry: false }
        );
        expect(resolution).toBeUndefined();
        return;
      }

      if (testCase.shouldProxy) {
        const resolution = await callHook(
          sharedResolvePlugin.resolveId,
          {
            resolve: async (id: string) => ({ id: `/resolved/${id}` }),
          } as any,
          testCase.source,
          '/src/main.ts',
          { isEntry: false }
        );
        expect((resolution as { id: string }).id).toBeDefined();
        return;
      }

      const resolution = await callHook(
        sharedResolvePlugin.resolveId,
        {
          resolve: async (id: string) => ({ id: `/resolved/${id}` }),
        } as any,
        testCase.source,
        '/src/main.ts',
        { isEntry: false }
      );
      expect(resolution).toBeUndefined();
    });
  }

  it('does not skip an application shared import with a leaked internal marker', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'serve', mode: 'development' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'react/jsx-runtime',
      '/src/App.tsx',
      {
        isEntry: false,
        custom: { __mfSharedEntryLookup: true },
      }
    );

    expect((resolution as { id: string }).id).toBeDefined();
  });

  it('matches Vue bundler aliases to the root Vue share', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'vue/dist/vue.esm-bundler.js',
      '/src/main.ts',
      { isEntry: false }
    );

    expect((resolution as { id: string }).id).toBeDefined();
    expect(preBuildShareItemMap.has('vue')).toBe(true);
    expect(preBuildShareItemMap.has('vue/dist/vue.esm-bundler.js')).toBe(false);
  });

  it.each([
    { source: '@ui-lib/assets/icon.svg' },
    { source: '@ui-lib/assets/logo.png' },
    { source: '@ui-lib/assets/photo.jpg' },
    { source: '@ui-lib/assets/spinner.gif' },
    { source: '@ui-lib/assets/bg.webp' },
    { source: '@ui-lib/assets/image.avif' },
    { source: '@ui-lib/assets/favicon.ico' },
    { source: '@ui-lib/assets/font.woff2' },
    { source: '@ui-lib/assets/font.ttf' },
    { source: '@ui-lib/assets/video.mp4' },
    { source: '@ui-lib/assets/video.webm' },
    { source: '@ui-lib/assets/audio.mp3' },
    { source: '@ui-lib/assets/audio.ogg' },
    { source: '@ui-lib/assets/movie.mov' },
    { source: '@ui-lib/assets/image.jxl' },
    { source: '@ui-lib/assets/manifest.webmanifest' },
    { source: '@ui-lib/assets/document.pdf' },
    { source: '@ui-lib/assets/styles.scss' },
    { source: '@ui-lib/assets/styles.less' },
    { source: '@ui-lib/assets/icon.svg?url' },
    { source: '@ui-lib/assets/logo.png?raw' },
    { source: '@ui-lib/assets/style.css?inline' },
    { source: '@ui-lib/assets/audio.mp3?url' },
    { source: '@ui-lib/assets/manifest.webmanifest?url' },
    { source: '@ui-lib/assets/font.woff2?v=2' },
    { source: '@ui-lib/assets/icon.svg#fragment' },
  ])('does not proxy asset imports ($source)', async ({ source }) => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared: NormalizedShared = {
      ...makeShared(),
      '@ui-lib/': {
        name: '@ui-lib/',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: false,
          strictVersion: false,
        },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      source,
      '/src/main.ts',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
  });

  it('still proxies non-asset imports matched by the same wildcard shared key', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared: NormalizedShared = {
      ...makeShared(),
      '@ui-lib/': {
        name: '@ui-lib/',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: false,
          strictVersion: false,
        },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      '@ui-lib/button',
      '/src/main.ts',
      { isEntry: false }
    );

    expect((resolution as { id: string }).id).toBeDefined();
  });

  it('does not materialize a share for a wildcard-matched specifier that cannot resolve', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared: NormalizedShared = {
      ...makeShared(),
      '@ui-lib/': {
        name: '@ui-lib/',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: false,
          strictVersion: false,
        },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    // `@ui-lib/` claims the specifier, but nothing can resolve it. Proxying it would emit a
    // loadShare module whose body re-imports the same unresolvable specifier, turning a plain
    // "failed to resolve" into a failure inside a generated module nobody imported.
    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => (id.includes('/missing') ? null : { id: `/resolved/${id}` }),
      } as any,
      '@ui-lib/missing',
      '/src/main.ts',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(preBuildShareItemMap.has('@ui-lib/missing')).toBe(false);
  });

  it.each([
    ['@ui-lib/', '@ui-lib/button', true],
    ['solid-js/', 'solid-js/web', false],
  ])('materializes %s subpath %s, probing it only when derived', async (key, specifier, probed) => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared: NormalizedShared = {
      ...makeShared(),
      [key]: {
        name: key,
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: false,
          strictVersion: false,
        },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const probes: string[] = [];
    const resolve = vi.fn(async (id: string, importer?: string) => {
      if (id === specifier && isSharedEntryLookup(id, importer)) probes.push(id);
      return { id: `/resolved/${id}` };
    });
    await callHook(sharedResolvePlugin.resolveId, { resolve } as any, specifier, '/src/main.ts', {
      isEntry: false,
    });

    expect(preBuildShareItemMap.has(specifier)).toBe(true);
    expect(probes.length > 0).toBe(probed);
  });

  it('keeps proxying shared imports from other loadShare wrappers', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'vue/dist/vue.esm-bundler.js',
      '/virtual/__loadShare__@fortawesome/vue-fontawesome__loadShare__.js',
      { isEntry: false }
    );

    expect((resolution as { id: string }).id).toBeDefined();
    expect(preBuildShareItemMap.has('vue')).toBe(true);
  });

  it.each([
    {
      importer: '/repo/apps/remote/node_modules/react-dom/client.js',
      remotes: hostRemotes,
      expected: 'loadShare',
    },
    {
      importer: 'virtual:mf:host__prebuild__react-dom__prebuild__.js?commonjs-proxy',
      remotes: hostRemotes,
      expected: 'loadShare',
    },
    {
      importer: '/repo/apps/remote/node_modules/react-dom/client.js',
      remotes: {},
      expected: 'local',
    },
    {
      importer: 'virtual:mf:host__prebuild__react-dom__prebuild__.js?commonjs-proxy',
      remotes: {},
      expected: 'local',
    },
  ])(
    '$expected react-dom imports of react for $importer',
    async ({ importer, remotes, expected }) => {
      hasPackageDependencyMock.mockReturnValue(false);
      existsSyncMock.mockImplementation(
        (file: string) =>
          file === '/repo/apps/remote/node_modules/react-dom/package.json' ||
          file === '/repo/apps/remote/node_modules/react/package.json'
      );
      readFileSyncMock.mockImplementation((file: string) =>
        file.endsWith('/react-dom/package.json')
          ? JSON.stringify({ name: 'react-dom', peerDependencies: { react: '^19.2.4' } })
          : JSON.stringify({ name: 'react' })
      );
      getInstalledPackageEntryMock.mockImplementation((pkg) =>
        pkg === 'react' ? '/repo/apps/remote/node_modules/react/index.js' : undefined
      );

      const federationOptions = normalizeModuleFederationOptions({
        name: 'host',
        remotes,
        shared: makeShared(),
      });
      const plugins = proxySharedModule({
        shared: federationOptions.shared,
        federationOptions,
      });
      const proxyPlugin = getProxyPlugin(plugins);
      const sharedResolvePlugin = getSharedResolvePlugin(plugins);
      callHook(
        proxyPlugin.config,
        { meta: createPluginMeta() } as unknown as ConfigPluginContext,
        { resolve: { alias: [] } },
        { command: 'build', mode: 'production' } as ConfigEnv
      );

      writeLoadShareModuleMock.mockClear();
      const resolve = vi.fn(async (id: string) => ({ id: `/resolved/${id}` }));
      const resolution = await callHook(
        sharedResolvePlugin.resolveId,
        { resolve } as any,
        'react',
        importer,
        { isEntry: false }
      );

      if (expected === 'loadShare') {
        expect(resolution).toEqual({ id: '/resolved/mock-import-id' });
        expect(writeLoadShareModuleMock).toHaveBeenCalled();
      } else {
        expect(resolution).toBe('/repo/apps/remote/node_modules/react/index.js');
        expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
      }
    }
  );

  it('keeps workspace shared package imports of react/jsx-runtime on loadShare', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    existsSyncMock.mockImplementation(
      (file: string) =>
        file === '/repo/packages/shared-ui/package.json' ||
        file === '/repo/packages/shared-ui/dist/package.json' ||
        file === '/repo/apps/remote/node_modules/react/package.json'
    );
    readFileSyncMock.mockImplementation((file: string) =>
      file.includes('/shared-ui/')
        ? JSON.stringify({
            name: '@mf-vite-example/shared-ui',
            peerDependencies: { react: '19.2.4' },
          })
        : JSON.stringify({ name: 'react' })
    );
    getInstalledPackageEntryMock.mockImplementation((pkg) => {
      if (pkg === '@mf-vite-example/shared-ui') return '/repo/packages/shared-ui/dist/index.js';
      if (pkg === 'react') return '/repo/apps/remote/node_modules/react/index.js';
      return undefined;
    });

    const shared = makeShared();
    shared['@mf-vite-example/shared-ui'] = {
      name: '@mf-vite-example/shared-ui',
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: false,
        strictVersion: false,
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'serve', mode: 'development' } as ConfigEnv
    );

    writeLoadShareModuleMock.mockClear();
    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'react/jsx-runtime',
      '/repo/packages/shared-ui/dist/index.js',
      { isEntry: false }
    );

    expect(resolution).toEqual({ id: '/resolved/mock-import-id' });
    expect(resolution).not.toBe('/repo/apps/remote/node_modules/react/index.js');
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
  });

  it('does not proxy an explicit subpath share fallback to its package root wrapper', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === '@repro/hooks/media'
        ? '/repo/apps/remote/node_modules/@repro/hooks/src/media.ts'
        : undefined
    );

    const shared = makeShared();
    shared['@repro/hooks'] = {
      name: '@repro/hooks',
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: false,
        strictVersion: false,
      },
    };
    shared['@repro/hooks/media'] = {
      name: '@repro/hooks/media',
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: {
        singleton: true,
        requiredVersion: false,
        strictVersion: false,
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      '/repo/apps/remote/node_modules/@repro/hooks/src/media.ts',
      '/virtual/__loadShare__@repro/hooks/media__loadShare__.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
  });

  it('does not proxy internal imports from the same shared package during build', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      '/repo/apps/remote/node_modules/vue/src/internal.js',
      '/repo/apps/remote/node_modules/vue/src/index.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
  });

  it('does not proxy a shared package import from one of its own dependencies during build', async () => {
    // vue -> vue-core -> vue-helper -> vue is a package-level cycle. Proxying the
    // back edge would evaluate the loadShare glue inside vue's own evaluation cycle.
    hasPackageDependencyMock.mockReturnValue(false);
    const manifests: Record<string, string> = {
      '/repo/apps/remote/node_modules/vue/package.json': '{"dependencies":{"vue-core":"1"}}',
      '/repo/apps/remote/node_modules/vue-core/package.json': '{"dependencies":{"vue-helper":"1"}}',
      '/repo/apps/remote/node_modules/vue-helper/package.json': '{"dependencies":{"vue":"1"}}',
      '/repo/apps/remote/node_modules/other-lib/package.json': '{"dependencies":{"vue":"1"}}',
    };
    existsSyncMock.mockImplementation((p: string) => p in manifests);
    readFileSyncMock.mockImplementation((p: string) => manifests[p] ?? '{}');

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'vue',
      '/repo/apps/remote/node_modules/vue-helper/index.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();

    const unrelated = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'vue',
      '/repo/apps/remote/node_modules/other-lib/index.js',
      { isEntry: false }
    );

    expect(unrelated).toBeDefined();
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('does not proxy shared dependency cycle edges from workspace packages', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'react' ? '/repo/packages/react/index.js' : undefined
    );
    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/vue/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) =>
      p.endsWith('/vue/package.json') ? '{"dependencies":{"react":"1"}}' : '{}'
    );

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/react/internal.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('does not proxy shared dependency cycle edges from unshared workspace packages', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'react' ? '/repo/packages/react/index.js' : undefined
    );
    // vue -> bridge -> vue: `bridge` is a workspace package that is not shared, so it gets inlined into vue's
    // fallback. Its import of vue is a cycle edge exactly like one from a node_modules dependency.
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/packages/bridge/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) return '{"dependencies":{"bridge":"workspace:*"}}';
      if (p.endsWith('/vue/index.js'))
        return "import { title } from 'bridge';\nexport const Button = title;";
      if (p.endsWith('/bridge/package.json')) return '{"name":"bridge"}';
      return '{}';
    });
    readdirSyncMock.mockImplementation((dir: string) =>
      dir === '/repo/apps/remote/node_modules/vue' ? [sourceFile('index.js')] : []
    );

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('uses SSR export conditions when scanning shared runtime dependencies', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'remote', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg, opts) => {
      if (pkg !== 'react') return undefined;
      return opts?.conditions?.includes('node')
        ? '/repo/apps/remote/node_modules/react/node.js'
        : '/repo/apps/remote/node_modules/react/browser.js';
    });
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/react/package.json' ||
        p === '/repo/packages/bridge/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/react/package.json')) return '{"dependencies":{"bridge":"workspace:*"}}';
      if (p.endsWith('/react/node.js'))
        return "import { title } from 'bridge';\nexport const Button = title;";
      if (p.endsWith('/react/browser.js')) return "export const Button = 'button';";
      if (p.endsWith('/bridge/package.json')) return '{"name":"bridge"}';
      return '{}';
    });

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const clientResolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'react',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false, ssr: false }
    );

    expect(clientResolution).toBeDefined();
    writeLoadShareModuleMock.mockClear();

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'react',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false, ssr: true }
    );

    expect(resolution).toBeUndefined();
    expect(getInstalledPackageEntryMock).toHaveBeenCalledWith(
      'react',
      expect.objectContaining({ conditions: expect.arrayContaining(['node']) })
    );
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('uses the importing subpath when scanning wildcard shared runtime dependencies', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'remote', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg, opts) => {
      if (pkg !== 'react/jsx-runtime') return undefined;
      return opts?.resolveSubpathWithRequire === false && opts.conditions?.includes('node')
        ? '/repo/apps/remote/node_modules/react/jsx-runtime.node.js'
        : '/repo/apps/remote/node_modules/react/jsx-runtime.browser.js';
    });
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/react/package.json' ||
        p === '/repo/packages/bridge/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/react/package.json')) return '{}';
      if (p.endsWith('/react/jsx-runtime.node.js'))
        return "import { title } from 'bridge';\nexport const jsx = title;";
      if (p.endsWith('/react/jsx-runtime.browser.js')) return 'export const jsx = true;';
      if (p.endsWith('/bridge/package.json')) return '{"name":"bridge"}';
      return '{}';
    });

    const shared: NormalizedShared = {
      'react/': {
        ...makeShared().react,
        name: 'react/',
      },
    };
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'react/jsx-runtime',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false, ssr: true }
    );

    expect(resolution).toBeUndefined();
    expect(getInstalledPackageEntryMock).toHaveBeenCalledWith(
      'react/jsx-runtime',
      expect.objectContaining({
        conditions: expect.arrayContaining(['node']),
        resolveSubpathWithRequire: false,
      })
    );
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('follows a directory import to its index file when walking the shared package runtime imports', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'remote', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) => {
      if (pkg === 'react') return '/repo/packages/react/index.js';
      if (pkg === 'vue') return '/repo/apps/remote/node_modules/vue/index.js';
      return undefined;
    });
    // vue's entry is a barrel over a DIRECTORY: `./components` exists on disk, but only its index
    // file can be read. Stopping at the directory would lose everything the entry re-exports and
    // turn the vue -> bridge -> vue cycle edge back into loadShare glue.
    const directory = '/repo/apps/remote/node_modules/vue/components';
    const files: Record<string, string> = {
      '/repo/apps/remote/node_modules/vue/package.json':
        '{"dependencies":{"bridge":"workspace:*"}}',
      '/repo/apps/remote/node_modules/vue/index.js': "export * from './components';",
      [`${directory}/index.js`]: "import { title } from 'bridge';\nexport const Button = title;",
      '/repo/packages/bridge/package.json': '{"name":"bridge"}',
    };
    existsSyncMock.mockImplementation((p: string) => p in files || p === directory);
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === directory) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
      return files[p] ?? '{}';
    });
    statSyncMock.mockImplementation((p: string) => {
      if (!(p in files) && p !== directory)
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { size: 128, isFile: () => p !== directory };
    });

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    statSyncMock.mockReset().mockImplementation(() => ({ size: 128, isFile: () => true }));
  });

  it('always proxies a consume-only share, even from a dependency that would keep an ordinary edge', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'host', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'react' ? '/repo/packages/react/index.js' : undefined
    );
    // The same vue -> bridge -> vue cycle as above, but vue is `import: false`: there is no local vue
    // for bridge's ordinary edge to bind to, so inlining would create a second vue instance.
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/packages/bridge/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) return '{"dependencies":{"bridge":"workspace:*"}}';
      if (p.endsWith('/vue/index.js'))
        return "import { title } from 'bridge';\nexport const Button = title;";
      if (p.endsWith('/bridge/package.json')) return '{"name":"bridge"}';
      return '{}';
    });
    readdirSyncMock.mockImplementation((dir: string) =>
      dir === '/repo/apps/remote/node_modules/vue' ? [sourceFile('index.js')] : []
    );

    const shared = makeShared();
    shared.vue.shareConfig.import = false;
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false }
    );

    expect(resolution).toEqual({ id: '/resolved/mock-import-id' });
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('walks past a nameless package.json when identifying an unshared workspace package', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'host', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    const manifests: Record<string, string> = {
      '/repo/apps/remote/node_modules/vue/package.json':
        '{"dependencies":{"bridge":"workspace:*"}}',
      '/repo/apps/remote/node_modules/vue/index.js': "import { title } from 'bridge';",
      '/repo/packages/bridge/src/package.json': '{"type":"module"}',
      '/repo/packages/bridge/package.json': '{"name":"bridge"}',
    };
    existsSyncMock.mockImplementation((p: string) => p in manifests);
    readFileSyncMock.mockImplementation((p: string) => manifests[p] ?? '{}');
    readdirSyncMock.mockImplementation((dir: string) =>
      dir === '/repo/apps/remote/node_modules/vue' ? [sourceFile('index.js')] : []
    );

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
  });

  it('still proxies imports from unshared workspace packages outside the shared package cycle', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'host', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'react' ? '/repo/packages/react/index.js' : undefined
    );
    // `widgets` is a workspace package vue does not depend on: no cycle, the import is proxied as usual.
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/packages/widgets/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) return '{"dependencies":{"react":"1"}}';
      if (p.endsWith('/widgets/package.json')) return '{"name":"widgets"}';
      return '{}';
    });

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/widgets/src/panel.js',
      { isEntry: false }
    );

    expect(resolution).toBeDefined();
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('keeps ordinary edges when a shared entry exceeds the runtime scan limit', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'host', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'vue' ? '/repo/apps/remote/node_modules/vue/index.js' : undefined
    );
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/apps/remote/node_modules/vue/index.js' ||
        p === '/repo/packages/bridge/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === '/repo/apps/remote/node_modules/vue/index.js') return "import 'bridge';";
      if (p === '/repo/packages/bridge/package.json') return '{"name":"bridge"}';
      return '{}';
    });
    readdirSyncMock.mockImplementation((dir: string) =>
      dir === '/repo/apps/remote/node_modules/vue' ? [sourceFile('index.js')] : []
    );
    statSyncMock.mockImplementation((p: string) => ({
      size: p.endsWith('/index.js') ? 300 * 1024 : 128,
      isFile: () => true,
    }));

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
    statSyncMock.mockReset().mockImplementation(() => ({ size: 128, isFile: () => true }));
  });

  it('proxies unrelated workspace imports when a reachable module exceeds the runtime scan limit', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'host', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'vue' ? '/repo/apps/remote/node_modules/vue/index.js' : undefined
    );
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/packages/widgets/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/index.js')) return "import './runtime';";
      if (p.endsWith('/widgets/package.json')) return '{"name":"widgets"}';
      return '{}';
    });
    statSyncMock.mockImplementation((p: string) => ({
      size: p.endsWith('/runtime.js') ? 300 * 1024 : 128,
      isFile: () => p.endsWith('/index.js') || p.endsWith('/runtime.js'),
    }));

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/widgets/src/panel.js',
      { isEntry: false }
    );

    expect(resolution).toBeDefined();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    statSyncMock.mockReset().mockImplementation(() => ({ size: 128, isFile: () => true }));
  });

  it('keeps manifest-backed cycle edges when a reachable module exceeds the scan limit', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'host', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'vue' ? '/repo/apps/remote/node_modules/vue/index.js' : undefined
    );
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/packages/bridge/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) return '{"dependencies":{"bridge":"workspace:*"}}';
      if (p.endsWith('/vue/index.js')) return "import './runtime';";
      if (p.endsWith('/bridge/package.json')) return '{"name":"bridge"}';
      return '{}';
    });
    statSyncMock.mockImplementation((p: string) => ({
      size: p.endsWith('/runtime.js') ? 300 * 1024 : 128,
      isFile: () => p.endsWith('/index.js') || p.endsWith('/runtime.js'),
    }));

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/bridge/src/title.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    statSyncMock.mockReset().mockImplementation(() => ({ size: 128, isFile: () => true }));
  });

  it('proxies imports from unshared workspace packages the shared package reaches only through its manifest', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'remote', shared: {} });
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) => {
      if (pkg === 'react') return '/repo/packages/react/index.js';
      if (pkg === 'vue') return '/repo/apps/remote/node_modules/vue/index.js';
      return undefined;
    });
    // vue -> types-only -> hooks by manifests, but vue's code never evaluates `types-only`: the
    // manifest closure is not an evaluation cycle, so the import from `hooks` stays on the proxy.
    // An ordinary edge here would bind `hooks` to the local fallback even when a host provides vue.
    const files: Record<string, string> = {
      '/repo/apps/remote/node_modules/vue/package.json':
        '{"dependencies":{"types-only":"workspace:*"}}',
      '/repo/apps/remote/node_modules/vue/index.js':
        "import type { Shape } from 'types-only';\nexport const Button = 'button';",
      // This file is shipped beside the entry but never imported by it.
      '/repo/apps/remote/node_modules/vue/unused.js': "import 'hooks';",
      '/repo/packages/types-only/package.json':
        '{"name":"types-only","dependencies":{"hooks":"workspace:*"}}',
      '/repo/packages/hooks/package.json': '{"name":"hooks"}',
    };
    existsSyncMock.mockImplementation((p: string) => p in files);
    readFileSyncMock.mockImplementation((p: string) => files[p] ?? '{}');
    readdirSyncMock.mockImplementation((dir: string) =>
      dir === '/repo/apps/remote/node_modules/vue'
        ? [sourceFile('index.js'), sourceFile('unused.js')]
        : []
    );

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/hooks/src/use-service.js',
      { isEntry: false }
    );

    expect(resolution).toBeDefined();
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('collects runtime import specifiers and drops type-only statements', () => {
    const code = `
      import type { A } from 'types-a';
      import { type A2, /* retained comment */ type A3 as Alias } from 'types-named';
      import { type B, useB } from 'lib-b';
      import { type as runtimeType } from 'runtime-type-export';
      import 'side-effect';
      import * as ns from "@scope/pkg/sub/path";
      export type { C } from 'types-c';
      export { type C2 } from 'types-export-named';
      export { d } from './local';
      // import 'commented-out';
      /* import 'block-commented'; */
      const lazy = () => import('lazy-pkg');
      const legacy = require('legacy-pkg');
      import { Readable } from 'stream';
      import fs from 'node:fs';
      var minified = x ? "from" + " " + getName(y) + "" : require("legacy-pkg/sub");
      const importLookingText = "from 'not-an-import'";
      const requireLookingText = "require('not-a-require')";
      const regex = /from 'not-an-import'|require('not-a-require')/;
      const jsx = <section></section>;
      const jsxLazy = () => import('jsx-lazy');
    `;
    expect(getRuntimeImportSpecifiers(code)).toEqual([
      'lib-b',
      'runtime-type-export',
      '@scope/pkg/sub/path',
      'lazy-pkg',
      'jsx-lazy',
      'legacy-pkg',
      'legacy-pkg/sub',
      'side-effect',
    ]);
  });

  it('proxies imports from an unshared public subpath of the same package', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    getPackageExportSpecifiersForFileMock.mockImplementation((pkg, p) => {
      if (pkg === 'vue' && p === 'dist/sub/index.js') return ['vue/sub'];
      else if (pkg === 'vue' && p === 'dist/index.js') return ['vue'];
      return [];
    });
    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/vue/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) {
        return '{"exports":{".":"./dist/index.js","./sub":"./dist/sub/index.js"}}';
      }
      return '{}';
    });

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/apps/remotes/node_modules/vue/dist/sub/index.js',
      { isEntry: false }
    );

    expect(resolution).toBeDefined();
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
  });

  it('proxies an internal file importing its own import: false package', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared = makeShared();
    shared.vue.shareConfig.import = false;
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/apps/remote/node_modules/vue/cjs/internal.js',
      { isEntry: false }
    );

    expect(resolution).toBeDefined();
    expect(writeLoadShareModuleMock).toHaveBeenCalled();
  });

  it('does not proxy imports from another shared public subpath of the same package', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    getPackageExportSpecifiersForFileMock.mockImplementation((pkg, p) => {
      if (pkg === 'vue' && p === 'dist/sub/index.js') return ['vue/sub'];
      else if (pkg === 'vue' && p === 'dist/index.js') return ['vue'];
      return [];
    });
    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/vue/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) {
        return '{"exports":{".":"./dist/index.js","./sub":"./dist/sub/index.js"}}';
      }
      return '{}';
    });

    const explicitlyShared = makeShared();
    explicitlyShared['vue/sub'] = {
      ...explicitlyShared.vue,
      name: 'vue/sub',
    };
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: explicitlyShared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/apps/remotes/node_modules/vue/dist/sub/index.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
  });

  it('keeps walking the dependency tree past an unresolvable optional peer when detecting cycles', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    getInstalledPackageEntryMock.mockImplementation((pkg) =>
      pkg === 'react' ? '/repo/packages/react/index.js' : undefined
    );
    // vue -> (react-native: optional peer, not installed) -> forms -> react: the cycle closes through forms
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/vue/package.json' ||
        p === '/repo/apps/remote/node_modules/forms/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p.endsWith('/vue/package.json')) {
        return '{"peerDependencies":{"react-native":"*","forms":"1"},"peerDependenciesMeta":{"react-native":{"optional":true}}}';
      }
      if (p.endsWith('/forms/package.json')) return '{"dependencies":{"react":"1"}}';
      return '{}';
    });

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: async (id: string) => ({ id: `/resolved/${id}` }) } as any,
      'vue',
      '/repo/packages/react/internal.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('treats a dependency missing under node_modules as uninstalled, without the resolver fallback (#1565)', () => {
    // tooling -> (optional-binary: not installed) and -> helper
    existsSyncMock.mockImplementation(
      (p: string) =>
        p === '/repo/apps/remote/node_modules/tooling-1565/package.json' ||
        p === '/repo/apps/remote/node_modules/helper-1565/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) =>
      p.endsWith('/tooling-1565/package.json')
        ? '{"dependencies":{"helper-1565":"1"},"optionalDependencies":{"optional-binary-1565":"1"}}'
        : '{}'
    );
    vi.mocked(getInstalledPackageJson).mockClear();
    try {
      expect(isSharedPackageDependency('tooling-1565', 'helper-1565')).toBe(true);
      // From a node_modules directory the walk-up is Node's lookup; the resolver's
      // fallbacks would search the whole graph again from every such directory.
      expect(vi.mocked(getInstalledPackageJson).mock.calls.map(([pkg]) => pkg)).toEqual([
        'tooling-1565',
      ]);
    } finally {
      existsSyncMock.mockReset().mockReturnValue(false);
      readFileSyncMock.mockReset().mockReturnValue('{}');
    }
  });

  it('does not proxy internal imports for wildcard shared package keys during build', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared: NormalizedShared = {
      'transitive/': {
        ...makeShared().transitive,
        name: 'transitive/',
      },
    };
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      '/repo/apps/remote/node_modules/transitive/src/internal.js',
      '/repo/apps/remote/node_modules/transitive/src/index.js',
      { isEntry: false }
    );

    expect(resolution).toBeUndefined();
    expect(writeLoadShareModuleMock).not.toHaveBeenCalled();
  });

  it('materializes repeated loadShare resolutions once per shared source', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };
    const resolveMock = vi.fn(async (id: string) => ({ id: `/resolved/${id}` }));

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: resolveMock,
      } as unknown as ConfigPluginContext,
      config,
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: resolveMock } as any,
      'vue',
      '/src/entry-a.ts',
      { isEntry: false }
    );
    await callHook(
      sharedResolvePlugin.resolveId,
      { resolve: resolveMock } as any,
      'vue',
      '/src/entry-b.ts',
      { isEntry: false }
    );

    expect(writeLoadShareModuleMock).toHaveBeenCalledTimes(1);
    expect(writeLoadShareModuleMock).toHaveBeenCalledWith('vue', makeShared().vue, 'build');
    expect(writePreBuildLibPathMock).toHaveBeenCalledTimes(1);
    expect(addUsedSharesMock).toHaveBeenCalledTimes(1);
    expect(writeLocalSharedImportMapMock).toHaveBeenCalledTimes(1);
    expect(refreshHostAutoInitMock).toHaveBeenCalledTimes(1);
    expect(resolveMock).toHaveBeenCalledTimes(2);
  });

  it('skips prebuild for import: false shared deps in configResolved', () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared: NormalizedShared = {
      ...makeShared(),
      'host-only': {
        name: 'host-only',
        from: '',
        version: undefined,
        scope: 'default',
        shareConfig: {
          import: false,
          singleton: true,
          requiredVersion: '*',
          strictVersion: false,
        },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const config: MockUserConfig = {
      resolve: { alias: [] },
    };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'serve', mode: 'development' } as ConfigEnv
    );
    callHook(
      proxyPlugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        cacheDir: '/vite/deps',
        experimental: { rolldownDev: false },
      } as unknown as ResolvedConfig
    );

    // import: false dep should not have a prebuild entry
    expect(preBuildShareItemMap.has('host-only')).toBe(false);
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Shared dependency "host-only" has import: false')
    );
    // Normal deps should still have prebuild entries
    expect(preBuildShareItemMap.has('react')).toBe(true);
    expect(preBuildShareItemMap.has('vue')).toBe(true);
    // Configuration registers providers but must not classify them as consumed.
    expect(addUsedSharesMock).not.toHaveBeenCalled();
  });

  it('does not materialize unused providers during build setup', () => {
    const plugins = proxySharedModule({
      shared: makeShared(),
      federationOptions: { exposes: {}, remotes: {}, shared: {} } as any,
    });
    const proxyPlugin = getProxyPlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );
    callHook(
      proxyPlugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      { experimental: { rolldownDev: false } } as unknown as ResolvedConfig
    );

    expect(addUsedSharesMock).not.toHaveBeenCalled();
  });

  it('does not materialize unused providers of an exposing build during setup', () => {
    const plugins = proxySharedModule({
      shared: makeShared(),
      federationOptions: {
        exposes: { './App': { import: './src/App' } },
        remotes: {},
        shared: {},
      } as any,
    });
    const proxyPlugin = getProxyPlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );
    callHook(
      proxyPlugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      { experimental: { rolldownDev: false } } as unknown as ResolvedConfig
    );

    expect(addUsedSharesMock).not.toHaveBeenCalled();
  });

  it('imports the file an alias-only share resolves to from its importer', async () => {
    hasPackageDependencyMock.mockReturnValue(false);
    isPackageInstalledMock.mockReturnValue(false);
    const shared = makeShared();
    shared['@acme/logger'] = {
      ...shared.transitive,
      name: '@acme/logger',
      shareConfig: { ...shared.transitive.shareConfig, import: undefined },
    };
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    callHook(
      getProxyPlugin(plugins).config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    await callHook(
      getSharedResolvePlugin(plugins).resolveId,
      {
        resolve: async (id: string) => ({
          id: id === '@acme/logger' ? '/repo/libs/logger/src/index.ts' : id,
        }),
      } as any,
      '@acme/logger',
      '/repo/apps/remote/src/main.ts',
      { isEntry: false }
    );

    expect(shared['@acme/logger'].shareConfig.import).toBe('/repo/libs/logger/src/index.ts');
    expect(writeLoadShareModuleMock).toHaveBeenCalledWith(
      '@acme/logger',
      expect.objectContaining({
        shareConfig: expect.objectContaining({ import: '/repo/libs/logger/src/index.ts' }),
      }),
      'build'
    );
  });

  it.each([
    {
      source: '/@fs/repo/apps/remote/node_modules/react-dom/client.js?v=123&t=456&import',
      entry: '/repo/apps/remote/node_modules/react-dom/client.js',
    },
    {
      source: '/@fs/C:/repo/apps/remote/node_modules/react-dom/client.js?v=123&t=456&import',
      entry: 'C:/repo/apps/remote/node_modules/react-dom/client.js',
    },
  ])(
    'keeps common shared subpaths when resolving Vite file URL $source',
    async ({ source, entry }) => {
      currentOptions = normalizeModuleFederationOptions({ name: 'remote', shared: {} });
      hasPackageDependencyMock.mockReturnValue(false);

      const plugins = proxySharedModule({
        federationOptions: getNormalizeModuleFederationOptions(),
        shared: makeShared(),
      });
      const proxyPlugin = getProxyPlugin(plugins);
      const sharedResolvePlugin = getSharedResolvePlugin(plugins);
      const config: MockUserConfig = {
        resolve: { alias: [] },
      };

      callHook(
        proxyPlugin.config,
        {
          meta: createPluginMeta(),
          resolve: async (id: string) => ({ id: `/resolved/${id}` }),
        } as unknown as ConfigPluginContext,
        config,
        { command: 'serve', mode: 'development' } as ConfigEnv
      );

      const resolveEntry = vi.fn(async (id: string) =>
        id === 'react-dom/client' || id === entry ? { id: entry } : null
      );
      const resolve = (id: string, importer: string) =>
        isSharedEntryLookup(id, importer) ? resolveEntry(id) : null;
      const lookup = (request: string) =>
        callHook(sharedResolvePlugin.resolveId, { resolve } as any, request, '/src/main.ts', {
          isEntry: false,
        });

      await lookup(source);
      await lookup(`${entry}?t=789`);
      expect(resolveEntry.mock.calls.map(([id]) => id)).toEqual([
        entry,
        'react-dom',
        'react-dom/client',
      ]);
      expect(await lookup(`${entry}?raw`)).toBeUndefined();
      expect(await lookup(`${entry}#fragment`)).toBeUndefined();
      expect(resolveEntry).toHaveBeenCalledTimes(3);

      expect(preBuildShareItemMap.has('react-dom/client')).toBe(true);
      expect(preBuildShareItemMap.has('react-dom')).toBe(false);
    }
  );

  it.each(['environment', 'config'])(
    'shares import analysis by %s and releases it between builds',
    async (scope) => {
      const options = normalizeModuleFederationOptions({
        name: 'import-analysis',
        shared: { library: { import: false } },
      });
      const plugins = [0, 1].map(() =>
        getProxyPlugin(proxySharedModule({ shared: options.shared, federationOptions: options }))
      );
      const input: InlineConfig = { configFile: false, root: '/repo', resolve: { alias: [] } };
      const config = await resolveConfig(input, 'build');
      const environment = scope === 'environment' ? { name: 'client' } : undefined;
      const context = {
        meta: createPluginMeta(),
        environment,
        resolve: async (id: string) => ({ id }),
      } as any;
      for (const plugin of plugins) {
        callHook(plugin.config, context, input, { command: 'build', mode: 'production' });
        callHook(plugin.configResolved, context, config);
      }

      const analysis = getImportAnalysis(environment ?? config);
      const otherBuild = getImportAnalysis({});
      const code = 'import { value } from "library";';
      const previousBuild = analysis.analyze(code);
      const independentResult = otherBuild.analyze(code);
      for (const plugin of plugins) await callHook(plugin.buildStart, context, {} as any);
      const currentBuild = analysis.analyze(code);
      expect(currentBuild).not.toBe(previousBuild);
      const analyze = vi.spyOn(analysis, 'analyze');
      try {
        for (const plugin of plugins) {
          await callHook(plugin.transform, context, code, '/entry.js');
        }
        expect(analyze).toHaveBeenCalledTimes(2);
        expect(analyze.mock.results.every((result) => result.value === currentBuild)).toBe(true);
      } finally {
        analyze.mockRestore();
      }
      for (const plugin of plugins) await callHook(plugin.buildEnd, context);
      const nextBuild = analysis.analyze(code);
      expect(nextBuild).not.toBe(currentBuild);
      expect(otherBuild.analyze(code)).toBe(independentResult);

      // Failed builds release their source too.
      await callHook(plugins[0].buildEnd, context, new Error('Build failed'));
      expect(analysis.analyze(code)).not.toBe(nextBuild);
    }
  );

  it('allows re-entry and isolates cached misses across environments and rebuilds', async () => {
    currentOptions = normalizeModuleFederationOptions({ name: 'cache-test', shared: {} });
    const shared: NormalizedShared = {
      'audit-lib': {
        ...makeShared().react,
        name: 'audit-lib',
        shareConfig: {
          ...makeShared().react.shareConfig,
          treeShaking: { mode: 'runtime-infer' },
        },
      },
    };
    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as any,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' }
    );
    const source = '/repo/node_modules/audit-lib/internal.js';
    let reenter = true;
    const resolve = vi.fn(async (id: string) => {
      if (id === source && reenter) {
        reenter = false;
        // Re-enter after the outer lookup has started waiting on this resolver.
        await Promise.resolve();
        await lookup(client);
      }
      return { id: id === 'audit-lib' ? '/repo/node_modules/audit-lib/index.js' : id };
    });
    const client = { name: 'client' };
    const ssr = { name: 'ssr' };
    const lookup = (environment?: object, options: Record<string, unknown> = {}) =>
      callHook(
        sharedResolvePlugin.resolveId,
        { resolve, environment } as any,
        source,
        '/src/main.ts',
        { isEntry: false, ...options }
      );

    expect(await lookup(client)).toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(4);
    resolve.mockClear();
    expect(await lookup(client)).toBeUndefined();
    await callHook(
      proxyPlugin.transform,
      { resolve, environment: client } as any,
      `import { secret } from '${source}';`,
      '/src/main.ts'
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(await lookup(ssr)).toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(2);

    // These requests can resolve differently despite having the same source.
    for (const options of [
      { custom: { entryMode: 'custom' } },
      { kind: 'require-call' },
      { attributes: { type: 'json' } },
      { isEntry: true },
      { scan: true },
    ]) {
      resolve.mockClear();
      expect(await lookup(client, options)).toBeUndefined();
      expect(resolve).toHaveBeenCalledTimes(2);
    }

    // Vite 5 has no environment object and identifies SSR through hook options.
    resolve.mockClear();
    expect(await lookup()).toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(2);
    resolve.mockClear();
    await callHook(
      proxyPlugin.transform,
      { resolve } as any,
      `import { secret } from '${source}';`,
      '/src/main.ts',
      { ssr: true, moduleType: 'js' }
    );
    expect(resolve).toHaveBeenCalledTimes(2);
    resolve.mockClear();
    expect(await lookup(undefined, { ssr: true })).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();

    await callHook(proxyPlugin.watchChange, {} as any, source, { event: 'update' });
    expect(await lookup(client)).toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(2);
    resolve.mockClear();
    await callHook(proxyPlugin.buildStart, {} as any, {} as any);
    expect(await lookup(client)).toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('proxies subpath imports for trailing slash shared packages', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared = makeShared();
    shared['transitive/'] = {
      ...shared.transitive,
      name: 'transitive/',
    };
    delete shared.transitive;

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: { alias: [] },
    };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      { command: 'serve', mode: 'development' } as ConfigEnv
    );

    const resolution = await callHook(
      sharedResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id }),
      } as any,
      'transitive/button',
      '/src/main.ts',
      { isEntry: false }
    );

    expect((resolution as { id: string }).id).toBeDefined();
    expect(preBuildShareItemMap.has('transitive/button')).toBe(true);
    expect(preBuildShareItemMap.has('transitive')).toBe(false);
  });

  it('materializes imported react subpaths from a consumer-only react/ prefix', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const reactNamespace: NormalizedShared[string] = {
      name: 'react/',
      from: '',
      version: '19.2.4',
      scope: 'default',
      shareConfig: {
        singleton: true,
        import: false,
        requiredVersion: '^19.2.4',
        strictVersion: false,
      },
    };
    const shared: NormalizedShared = {
      'react/': reactNamespace,
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'build', mode: 'production' } as ConfigEnv
    );

    for (const source of ['react/jsx-runtime', 'react/jsx-dev-runtime', 'react/compiler-runtime']) {
      addUsedSharesMock.mockClear();
      writeLoadShareModuleMock.mockClear();
      const resolution = await callHook(
        sharedResolvePlugin.resolveId,
        {
          resolve: async (id: string) => ({ id }),
        } as any,
        source,
        '/src/App.tsx',
        { isEntry: false }
      );

      expect((resolution as { id: string }).id).toBeDefined();
      expect(writeLoadShareModuleMock).toHaveBeenCalledWith(source, reactNamespace, 'build');
      expect(addUsedSharesMock).toHaveBeenCalledWith(source);
      // import:false must not invent a local prebuild fallback.
      expect(preBuildShareItemMap.has(source)).toBe(false);
    }
  });

  it('resolves prebuild aliases to configured share import sources in build mode', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const prebuildResolvePlugin = getPrebuildResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      {
        command: 'build',
        mode: 'production',
      } as ConfigEnv
    );

    preBuildShareItemMap.set('transitive', makeShared().transitive);

    const resolution = await callHook(
      prebuildResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id }),
      } as any,
      'transitive__prebuild__',
      '/src/main.ts',
      { isEntry: false }
    );
    expect((resolution as { id: string }).id).toBe('/abs/transitive/index.js');
  });

  it('resolves prebuild aliases from the original shared key, not just pkg name', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const shared = makeShared();
    shared['transitive/'] = {
      ...shared.transitive,
      shareConfig: {
        ...shared.transitive.shareConfig,
        import: '/abs/transitive/slash-entry.js',
      },
    };
    delete shared.transitive;

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const prebuildResolvePlugin = getPrebuildResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      {
        command: 'build',
        mode: 'production',
      } as ConfigEnv
    );

    preBuildShareItemMap.set('transitive', shared['transitive/']);

    const resolution = await callHook(
      prebuildResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id }),
      } as any,
      'transitive__prebuild__',
      '/src/main.ts',
      { isEntry: false }
    );
    expect((resolution as { id: string }).id).toBe('/abs/transitive/slash-entry.js');
  });

  it('resolves prebuild aliases to auto-detected workspace sources without explicit share.import', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const prebuildResolvePlugin = getPrebuildResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      {
        command: 'build',
        mode: 'production',
      } as ConfigEnv
    );

    preBuildShareItemMap.set('transitive-no-override', makeShared()['transitive-no-override']);

    const resolution = await callHook(
      prebuildResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id }),
      } as any,
      'transitive-no-override__prebuild__',
      '/src/main.ts',
      { isEntry: false }
    );
    expect((resolution as { id: string }).id).toBe(
      '/workspace/packages/transitive-no-override/dist/index.js'
    );
  });

  it.each([
    {
      name: 'resolves a share only a dependency installs from that dependency in dev',
      dependent: { dependentDir: '/workspace/packages/ui', chain: ['ui'] },
      expected: '/workspace/packages/ui/package.json:transitive-no-override',
    },
    {
      name: 'leaves a share entry alone when no dependency installs it',
      dependent: undefined,
      expected: undefined,
    },
  ])('$name', async ({ dependent, expected }) => {
    hasPackageDependencyMock.mockReturnValue(false);
    findPackageInDependentsMock.mockReturnValue(dependent);
    const federationOptions = normalizeModuleFederationOptions({
      name: 'host',
      exposes: {},
      remotes: {},
      shared: {},
    });
    const plugins = proxySharedModule({ federationOptions, shared: makeShared() });
    callHook(
      getProxyPlugin(plugins).config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      { resolve: { alias: [] } },
      { command: 'serve', mode: 'development' } as ConfigEnv
    );
    getUsedShares(federationOptions).add('transitive-no-override');

    const resolution = await callHook(
      getPrebuildResolvePlugin(plugins).resolveId,
      { resolve: async (id: string, importer: string) => ({ id: `${importer}:${id}` }) } as any,
      '/workspace/packages/transitive-no-override/dist/index.js',
      '\0virtual:mf-localSharedImportMap',
      { isEntry: false }
    );

    expect((resolution as { id: string } | undefined)?.id).toBe(expected);
  });

  it('does not proxy shared deps imported from build config files', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const sharedResolvePlugin = getSharedResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      {
        command: 'serve',
        mode: 'development',
      } as ConfigEnv
    );

    expect(
      await callHook(
        sharedResolvePlugin.resolveId,
        {
          resolve: async (id: string) => ({ id: `/resolved/${id}` }),
        } as any,
        'vue',
        '/repo/nuxt.config.ts',
        { isEntry: false }
      )
    ).toBeUndefined();
  });

  it('excludes shared sub-dependencies in dev mode and warns', () => {
    hasPackageDependencyMock.mockReturnValue(false);

    // Simulate "lit" having lit-html, lit-element, @lit/reactive-element as dependencies
    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/lit/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === '/repo/apps/remote/node_modules/lit/package.json') {
        return JSON.stringify({
          name: 'lit',
          dependencies: {
            'lit-html': '^3.0.0',
            'lit-element': '^4.0.0',
            '@lit/reactive-element': '^2.0.0',
          },
        });
      }
      return '{}';
    });

    const shared: NormalizedShared = {
      lit: {
        name: 'lit',
        from: '',
        version: '3.3.2',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^3.3.2', strictVersion: false },
      },
      'lit-html': {
        name: 'lit-html',
        from: '',
        version: '3.3.2',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^3.3.2', strictVersion: false },
      },
      'lit-element': {
        name: 'lit-element',
        from: '',
        version: '4.2.2',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^4.2.2', strictVersion: false },
      },
      '@lit/reactive-element': {
        name: '@lit/reactive-element',
        from: '',
        version: '2.1.0',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^2.1.0', strictVersion: false },
      },
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      {
        command: 'serve',
        mode: 'development',
      } as ConfigEnv
    );

    // Sub-dependencies should be removed from shared
    expect(shared).toHaveProperty('lit');
    expect(shared).not.toHaveProperty('lit-html');
    expect(shared).not.toHaveProperty('lit-element');
    expect(shared).not.toHaveProperty('@lit/reactive-element');

    // Warnings should have been emitted
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"lit-html" is a dependency of shared package "lit"')
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"lit-element" is a dependency of shared package "lit"')
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"@lit/reactive-element" is a dependency of shared package "lit"')
    );

    warnSpy.mockRestore();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('does not exclude shared sub-dependencies in build mode', () => {
    hasPackageDependencyMock.mockReturnValue(false);

    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/lit/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === '/repo/apps/remote/node_modules/lit/package.json') {
        return JSON.stringify({
          name: 'lit',
          dependencies: { 'lit-html': '^3.0.0' },
        });
      }
      return '{}';
    });

    const shared: NormalizedShared = {
      lit: {
        name: 'lit',
        from: '',
        version: '3.3.2',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^3.3.2', strictVersion: false },
      },
      'lit-html': {
        name: 'lit-html',
        from: '',
        version: '3.3.2',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^3.3.2', strictVersion: false },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      {
        command: 'build',
        mode: 'production',
      } as ConfigEnv
    );

    // In build mode, sub-dependencies should NOT be excluded
    expect(shared).toHaveProperty('lit');
    expect(shared).toHaveProperty('lit-html');

    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('preserves import false shared sub-dependencies in dev mode without warning', () => {
    hasPackageDependencyMock.mockReturnValue(false);

    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/shared-lib/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === '/repo/apps/remote/node_modules/shared-lib/package.json') {
        return JSON.stringify({
          name: 'shared-lib',
          dependencies: { pinia: '^3.0.0' },
        });
      }
      return '{}';
    });

    const shared: NormalizedShared = {
      'shared-lib': {
        name: 'shared-lib',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^1.0.0', strictVersion: false },
      },
      pinia: {
        name: 'pinia',
        from: '',
        version: '3.0.0',
        scope: 'default',
        shareConfig: {
          singleton: true,
          requiredVersion: '^3.0.0',
          strictVersion: false,
          import: false,
        },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      {
        command: 'serve',
        mode: 'development',
      } as ConfigEnv
    );

    expect(shared).toHaveProperty('shared-lib');
    expect(shared).toHaveProperty('pinia');
    expect(consoleWarnSpy).not.toHaveBeenCalled();

    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('preserves singleton: true shared sub-dependencies in dev mode without warning', () => {
    hasPackageDependencyMock.mockReturnValue(false);

    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/my-react-lib/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === '/repo/apps/remote/node_modules/my-react-lib/package.json') {
        return JSON.stringify({
          name: 'my-react-lib',
          dependencies: { react: '^18.0.0', 'react-dom': '^18.0.0' },
        });
      }
      return '{}';
    });

    const shared: NormalizedShared = {
      'my-react-lib': {
        name: 'my-react-lib',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^1.0.0', strictVersion: false },
      },
      react: {
        name: 'react',
        from: '',
        version: '18.3.0',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^18.0.0', strictVersion: false },
      },
      'react-dom': {
        name: 'react-dom',
        from: '',
        version: '18.3.0',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^18.0.0', strictVersion: false },
      },
    };

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      { command: 'serve', mode: 'development' } as ConfigEnv
    );

    expect(shared).toHaveProperty('my-react-lib');
    expect(shared).toHaveProperty('react');
    expect(shared).toHaveProperty('react-dom');
    expect(consoleWarnSpy).not.toHaveBeenCalled();

    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('still removes non-singleton sub-dependencies when sibling singletons are preserved', () => {
    hasPackageDependencyMock.mockReturnValue(false);

    existsSyncMock.mockImplementation(
      (p: string) => p === '/repo/apps/remote/node_modules/my-react-lib/package.json'
    );
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === '/repo/apps/remote/node_modules/my-react-lib/package.json') {
        return JSON.stringify({
          name: 'my-react-lib',
          dependencies: { react: '^18.0.0', 'some-util': '^1.0.0' },
        });
      }
      return '{}';
    });

    const shared: NormalizedShared = {
      'my-react-lib': {
        name: 'my-react-lib',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^1.0.0', strictVersion: false },
      },
      react: {
        name: 'react',
        from: '',
        version: '18.3.0',
        scope: 'default',
        shareConfig: { singleton: true, requiredVersion: '^18.0.0', strictVersion: false },
      },
      'some-util': {
        name: 'some-util',
        from: '',
        version: '1.0.0',
        scope: 'default',
        shareConfig: { singleton: false, requiredVersion: '^1.0.0', strictVersion: false },
      },
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared,
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const config: MockUserConfig = { resolve: { alias: [] } };

    callHook(
      proxyPlugin.config,
      { meta: createPluginMeta() } as unknown as ConfigPluginContext,
      config,
      { command: 'serve', mode: 'development' } as ConfigEnv
    );

    expect(shared).toHaveProperty('react');
    expect(shared).not.toHaveProperty('some-util');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"some-util" is a dependency of shared package "my-react-lib"')
    );

    warnSpy.mockRestore();
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    readdirSyncMock.mockReset().mockReturnValue([]);
  });

  it('uses auto-detected workspace sources in serve prebuild resolution without null deref', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const prebuildResolvePlugin = getPrebuildResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as unknown as ConfigPluginContext,
      config,
      {
        command: 'serve',
        mode: 'development',
      } as ConfigEnv
    );
    callHook(
      proxyPlugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        cacheDir: '/vite/deps',
        experimental: { rolldownDev: false },
      } as unknown as ResolvedConfig
    );

    preBuildShareItemMap.set('transitive-no-override', makeShared()['transitive-no-override']);

    const resolution = await callHook(
      prebuildResolvePlugin.resolveId,
      {
        resolve: async (id: string) => ({ id: `/resolved/${id}` }),
      } as any,
      'transitive-no-override__prebuild__',
      '/src/main.ts',
      { isEntry: false }
    );

    expect(resolution).toEqual({
      id: '/resolved//resolved//workspace/packages/transitive-no-override/dist/index.js',
    });
  });

  it('returns already optimized serve prebuild resolutions without waiting for saved ids', async () => {
    hasPackageDependencyMock.mockReturnValue(false);

    const plugins = proxySharedModule({
      federationOptions: getNormalizeModuleFederationOptions(),
      shared: makeShared(),
    });
    const proxyPlugin = getProxyPlugin(plugins);
    const prebuildResolvePlugin = getPrebuildResolvePlugin(plugins);
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    callHook(
      proxyPlugin.config,
      {
        meta: createPluginMeta(),
        resolve: async (id: string) => ({ id: `/vite/deps/${id}.js` }),
      } as unknown as ConfigPluginContext,
      config,
      {
        command: 'serve',
        mode: 'development',
      } as ConfigEnv
    );
    callHook(
      proxyPlugin.configResolved,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        cacheDir: '/vite/deps',
        experimental: { rolldownDev: false },
      } as unknown as ResolvedConfig
    );

    preBuildShareItemMap.set('react', makeShared().react);

    const resolution = await Promise.race([
      callHook(
        prebuildResolvePlugin.resolveId,
        {
          resolve: async (id: string) => ({ id: `/vite/deps/${id}.js` }),
        } as any,
        'react__prebuild__',
        '/src/main.ts',
        { isEntry: false }
      ),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
    ]);

    expect(resolution).not.toBe('timeout');
    expect((resolution as { id: string }).id).toBe('/vite/deps/react.js');
  });
});
