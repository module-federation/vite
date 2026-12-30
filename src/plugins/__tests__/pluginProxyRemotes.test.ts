import type { ConfigEnv, ConfigPluginContext, Rollup, UserConfig } from 'vite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import { callHook } from '../../utils/__tests__/viteHookHelpers';

const {
  addUsedRemoteMock,
  getInstalledPackageEntryMock,
  getRemoteVirtualModuleMock,
  remoteModuleId,
} = vi.hoisted(() => ({
  addUsedRemoteMock: vi.fn(),
  getInstalledPackageEntryMock: vi.fn<(pkg: string) => string | undefined>(() => undefined),
  getRemoteVirtualModuleMock: vi.fn(),
  remoteModuleId: 'virtual:mf:scheduler.js',
}));

vi.mock('../../utils/packageUtils', () => ({
  localSourcePackages: new Set(),
  getInstalledPackageEntry: getInstalledPackageEntryMock,
  getPackageDetectionCwd: vi.fn(() => '/repo'),
  isPackageNameDecodable: () => true,
  resolveImportPath: vi.fn((specifier: string) => `/repo/node_modules/${specifier}/index.js`),
}));

vi.mock('../../virtualModules', () => ({
  addUsedRemote: addUsedRemoteMock,
  getRemoteVirtualModule: getRemoteVirtualModuleMock,
}));

import pluginProxyRemotes from '../pluginProxyRemotes';

type AliasEntry = {
  find: RegExp;
  replacement?: string;
};

type MockUserConfig = UserConfig & {
  resolve: {
    alias: AliasEntry[];
  };
};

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

function runConfig(
  plugin: ReturnType<typeof pluginProxyRemotes>,
  config: MockUserConfig,
  configResolvedOverrides: Record<string, unknown> = {}
): void {
  callHook(plugin.config, { meta: createPluginMeta() } as unknown as ConfigPluginContext, config, {
    command: 'serve',
    mode: 'test',
  } as ConfigEnv);
  callHook(
    plugin.configResolved,
    { meta: createPluginMeta() } as any,
    {
      ...config,
      command: 'serve',
      root: config.root ?? '/repo',
      ...configResolvedOverrides,
    } as any
  );
}

function runResolveId(
  plugin: ReturnType<typeof pluginProxyRemotes>,
  source: string,
  importer: string | undefined,
  pluginContext: Record<string, unknown> = { meta: createPluginMeta() }
) {
  return callHook(
    plugin.resolveId,
    { meta: createPluginMeta(), ...pluginContext } as unknown as Rollup.PluginContext,
    source,
    importer,
    { isEntry: false }
  );
}

describe('pluginProxyRemotes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRemoteVirtualModuleMock.mockReturnValue({
      getImportId: () => remoteModuleId,
      getResolvedId: () => `\0${remoteModuleId}`,
    });
  });

  function getSchedulerAlias() {
    return getSchedulerPluginAndConfig().config.resolve.alias[0];
  }

  function getSchedulerPluginAndConfig(configOverrides = {}) {
    const plugin = pluginProxyRemotes(
      normalizeModuleFederationOptions({
        name: 'host',
        remotes: {
          scheduler: 'scheduler@http://example.com/remoteEntry.js',
        },
      })
    );
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
      ...configOverrides,
    };

    runConfig(plugin, config);
    return { plugin, config };
  }

  it('still matches bare remote ids', () => {
    const alias = getSchedulerAlias();

    expect(alias.find.test('scheduler')).toBe(true);
    expect(alias.find.test('scheduler/SchedulePanel')).toBe(true);
  });

  it('matches and records the consumer alias when it differs from the container name', () => {
    const plugin = pluginProxyRemotes(
      normalizeModuleFederationOptions({
        name: 'host',
        remotes: {
          catalog: {
            type: 'module',
            name: 'catalogContainer',
            entry: 'http://example.com/remoteEntry.js',
          },
        },
      })
    );
    const config: MockUserConfig = { resolve: { alias: [] } };

    runConfig(plugin, config);

    expect(config.resolve.alias[0].find.test('catalog/Product')).toBe(true);
    expect(config.resolve.alias[0].find.test('catalogContainer/Product')).toBe(false);

    const result = runResolveId(plugin, 'catalog/Product', '/repo/src/App.tsx');

    expect(result).toBe(`\0${remoteModuleId}`);
    expect(addUsedRemoteMock).toHaveBeenCalledWith(
      'catalog',
      'catalog/Product',
      expect.objectContaining({ name: 'host' })
    );
  });

  it('escapes remote aliases when constructing Vite aliases', () => {
    const plugin = pluginProxyRemotes(
      normalizeModuleFederationOptions({
        name: 'host',
        remotes: {
          'catalog.v2': 'catalog@http://example.com/remoteEntry.js',
        },
      })
    );
    const config: MockUserConfig = { resolve: { alias: [] } };

    runConfig(plugin, config);

    expect(config.resolve.alias[0].find.test('catalog.v2/Product')).toBe(true);
    expect(config.resolve.alias[0].find.test('catalogXv2/Product')).toBe(false);
  });

  it('runs before Vite package exports resolution', () => {
    const { plugin } = getSchedulerPluginAndConfig();

    expect(plugin.enforce).toBe('pre');
  });

  it('proxies remote subpaths from app importers via resolveId', () => {
    const { plugin } = getSchedulerPluginAndConfig();

    const result = runResolveId(plugin, 'scheduler/SchedulePanel', '/repo/src/App.tsx');

    expect(result).toBe(`\0${remoteModuleId}`);
    expect(getRemoteVirtualModuleMock).toHaveBeenCalledWith(
      'scheduler/SchedulePanel',
      expect.objectContaining({ name: 'host' }),
      expect.objectContaining({ isBundled: false }),
      false,
      'unified'
    );
    expect(addUsedRemoteMock).toHaveBeenCalledWith(
      'scheduler',
      'scheduler/SchedulePanel',
      expect.objectContaining({ name: 'host' })
    );
  });

  it('generates the opt-in React island adapter without changing the remote id', () => {
    const { plugin } = getSchedulerPluginAndConfig();

    const result = runResolveId(plugin, 'scheduler/SchedulePanel?mf-island', '/repo/src/App.tsx');

    expect(result).toBe('\0virtual:mf-react-island-server:scheduler%2FSchedulePanel');
    expect(getRemoteVirtualModuleMock).not.toHaveBeenCalled();
    expect(addUsedRemoteMock).toHaveBeenCalledWith(
      'scheduler',
      'scheduler/SchedulePanel',
      expect.objectContaining({ name: 'host' })
    );

    const code = callHook(
      plugin.load,
      { meta: createPluginMeta() } as unknown as Rollup.PluginContext,
      result as string
    );
    expect(code).toContain('await shell.renderToHtml(props)');
    expect(code).toContain('import("scheduler/SchedulePanel")');
  });

  it.each([
    ['scheduler', true],
    ['scheduler/Button', true],
    ['scheduler?mf-island', true],
    ['@scope/ui.kit/Button', true],
    ['scheduler-utils', false],
    ['./scheduler', false],
    ['@scope/ui-kit/Button', false],
  ])('passes %s to resolveId: %s', (source, passes) => {
    const { resolveId } = pluginProxyRemotes(
      normalizeModuleFederationOptions({
        name: 'host',
        remotes: {
          scheduler: 'scheduler@http://example.com/remoteEntry.js',
          '@scope/ui.kit': 'uiKit@http://example.com/remoteEntry.js',
        },
      })
    ) as { resolveId: { filter: { id: RegExp[] } } };

    expect(resolveId.filter.id.some((pattern) => pattern.test(source))).toBe(passes);
  });

  it('still proxies bare remote ids from app importers via resolveId', () => {
    const plugin = pluginProxyRemotes(
      normalizeModuleFederationOptions({
        name: 'host',
        remotes: {
          scheduler: 'scheduler@http://example.com/remoteEntry.js',
        },
      })
    );
    const config: MockUserConfig = {
      resolve: {
        alias: [],
      },
    };

    runConfig(plugin, config);
    const result = runResolveId(plugin, 'scheduler', '/repo/src/App.tsx');

    expect(result).toBe(`\0${remoteModuleId}`);
    expect(getRemoteVirtualModuleMock).toHaveBeenCalledWith(
      'scheduler',
      expect.objectContaining({ name: 'host' }),
      expect.objectContaining({ isBundled: false }),
      false,
      'unified'
    );
    expect(addUsedRemoteMock).toHaveBeenCalledWith(
      'scheduler',
      'scheduler',
      expect.objectContaining({ name: 'host' })
    );
  });

  it('still proxies bare remote ids from node_modules importers when no package collides', () => {
    const { plugin } = getSchedulerPluginAndConfig();

    const result = runResolveId(plugin, 'scheduler', '/repo/node_modules/.vite/deps/react-dom.js');

    expect(result).toBe(`\0${remoteModuleId}`);
    expect(getRemoteVirtualModuleMock).toHaveBeenCalledWith(
      'scheduler',
      expect.objectContaining({ name: 'host' }),
      expect.objectContaining({ isBundled: false }),
      false,
      'unified'
    );
    expect(addUsedRemoteMock).toHaveBeenCalledWith(
      'scheduler',
      'scheduler',
      expect.objectContaining({ name: 'host' })
    );
  });

  it('resolves colliding installed packages for bare ids in node_modules importers', () => {
    getInstalledPackageEntryMock.mockReturnValue('/repo/node_modules/.pnpm/scheduler/index.js');
    const { plugin } = getSchedulerPluginAndConfig({ root: '/repo' });
    const result = runResolveId(plugin, 'scheduler', '/repo/node_modules/.vite/deps/react-dom.js');

    expect(result as string | undefined).toBe('/repo/node_modules/.pnpm/scheduler/index.js');
    expect(getRemoteVirtualModuleMock).not.toHaveBeenCalled();
    expect(addUsedRemoteMock).not.toHaveBeenCalled();
  });

  it('still proxies remote subpaths from node_modules importers', () => {
    const { plugin } = getSchedulerPluginAndConfig();

    const result = runResolveId(
      plugin,
      'scheduler/SchedulePanel',
      '/repo/node_modules/some-package/index.js'
    );

    expect(result).toBe(`\0${remoteModuleId}`);
    expect(getRemoteVirtualModuleMock).toHaveBeenCalledWith(
      'scheduler/SchedulePanel',
      expect.objectContaining({ name: 'host' }),
      expect.objectContaining({ isBundled: false }),
      false,
      'unified'
    );
    expect(addUsedRemoteMock).toHaveBeenCalledWith(
      'scheduler',
      'scheduler/SchedulePanel',
      expect.objectContaining({ name: 'host' })
    );
  });

  it('resolves client and server wrappers separately when environments.ssr is configured', () => {
    const { plugin } = getSchedulerPluginAndConfig();
    runConfig(
      plugin,
      { resolve: { alias: [] } },
      {
        environments: {
          client: { consumer: 'client' },
          ssr: { consumer: 'server' },
        },
      }
    );

    runResolveId(plugin, 'scheduler/Button', '/repo/src/App.tsx', {
      environment: { name: 'client' },
    });
    runResolveId(plugin, 'scheduler/Button', '/repo/src/entry-server.ts', {
      environment: { name: 'ssr' },
    });

    expect(getRemoteVirtualModuleMock).toHaveBeenNthCalledWith(
      1,
      'scheduler/Button',
      expect.objectContaining({ name: 'host' }),
      expect.objectContaining({ isBundled: false }),
      true,
      'client'
    );
    expect(getRemoteVirtualModuleMock).toHaveBeenNthCalledWith(
      2,
      'scheduler/Button',
      expect.objectContaining({ name: 'host' }),
      expect.objectContaining({ isBundled: false }),
      true,
      'server'
    );
  });
});
