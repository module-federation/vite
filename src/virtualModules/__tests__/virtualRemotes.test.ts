import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_ENV_GUARD } from '../../utils/ssrCapabilities';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import VirtualModule from '../../utils/VirtualModule';
import type { NormalizedModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import {
  addUsedRemote,
  ensureUsedRemote,
  generateRemotes,
  getRemoteVirtualModule,
  getUsedRemotesMap,
  isDynamicOnlyRemote,
  markDynamicRemote,
  markStaticRemote,
  refreshRemoteModuleForEnvironment,
  resolveRemoteInitMode,
} from '../virtualRemotes';
import { getRuntimeRemote } from '../virtualRuntimeInitStatus';
import { filterStaticRemotes } from './staticRemotes';

it('classifies an expose as dynamic-only until a static import is seen', () => {
  const options = {} as never;
  markDynamicRemote('remote/Card', options);
  expect(isDynamicOnlyRemote('remote/Card', options)).toBe(true);

  markStaticRemote('remote/Card', options);
  expect(isDynamicOnlyRemote('remote/Card', options)).toBe(false);
});

it('scopes static remote registry by federation options', () => {
  const first = {} as never;
  const second = {} as never;

  markStaticRemote('remote/Static', first);
  markDynamicRemote('remote/Both', first);
  markStaticRemote('remote/Both', first);
  markStaticRemote('remote/Other', second);

  const candidates = ['remote/Static', 'remote/Both', 'remote/Other'];
  expect(filterStaticRemotes(candidates, first)).toEqual(['remote/Static', 'remote/Both']);
  expect(filterStaticRemotes(candidates, second)).toEqual(['remote/Other']);
});

const mockOptions = vi.hoisted(() => ({
  shareStrategy: 'version-first' as 'version-first' | 'loaded-first',
}));
const hasPackageDependencyMock = vi.hoisted(() => vi.fn((_pkg: string) => false));

vi.mock('../../utils/packageUtils', async () => {
  const actual = await vi.importActual<typeof import('../../utils/packageUtils')>(
    '../../utils/packageUtils'
  );
  return {
    ...actual,
    hasPackageDependency: hasPackageDependencyMock,
  };
});

vi.mock('../virtualRemoteEntry', () => ({
  getHostAutoInitPath: (options?: { remotes?: Record<string, { entry: string }> }) => {
    const entry = Object.values(options?.remotes ?? {})[0]?.entry;
    return entry?.includes('tenant-')
      ? `/virtual/hostInit-${encodeURIComponent(entry)}.js`
      : '/virtual/hostInit.js';
  },
}));

const hostOptions: NormalizedModuleFederationOptions = {
  ...getDefaultMockOptions(),
  internalName: 'host',
  remotes: {
    remote: {
      entryGlobalName: 'remote',
      name: 'remote',
      type: 'module',
      entry: 'http://localhost:4174/remoteEntry.js',
      shareScope: 'default',
    },
    'remote/sub': {
      entryGlobalName: 'remote_sub',
      name: 'remote/sub',
      type: 'module',
      entry: 'http://localhost:4176/remoteEntry.js',
      shareScope: 'default',
    },
    '@scope/remote': {
      entryGlobalName: 'scope_remote',
      name: '@scope/remote',
      type: 'module',
      entry: 'http://localhost:4175/remoteEntry.js',
      shareScope: 'default',
    },
    alias: {
      entryGlobalName: 'remote_alias',
      name: 'remote-container',
      type: 'module',
      entry: 'http://localhost:4177/remoteEntry.js',
      shareScope: 'default',
    },
  },
  get shareStrategy() {
    return mockOptions.shareStrategy;
  },
};

const scopedName = (alias: string) => getRuntimeRemote(alias, hostOptions).id;

function runGeneratedRemoteModule(
  code: string,
  runtime: { loadRemote: ReturnType<typeof vi.fn>; registerRemotes?: ReturnType<typeof vi.fn> },
  moduleCache: { remote: Record<string, unknown>; share: Record<string, unknown> } = {
    remote: {},
    share: {},
  },
  ssr = false
) {
  const start = code.indexOf('function __mfStartRemoteLoad()');
  expect(start).toBeGreaterThanOrEqual(0);

  const moduleCode = code
    .slice(start)
    // The Function-based harness runs outside Vite's ESM transform. Model the
    // consumer environment that each assertion exercises.
    .replaceAll('import.meta.env.SSR', String(ssr))
    .replace(
      'export { exportModule as __moduleExports };',
      'Object.defineProperty(__exports, "__moduleExports", { enumerable: true, get: () => exportModule });'
    )
    .replace('export const __mf_remote_pending =', 'const __mf_remote_pending =')
    .replace('export let __mf_remote_pending =', 'let __mf_remote_pending =')
    .replace('export function then', 'function then')
    .replace(
      'export { __mfDefaultExport as default };',
      'Object.defineProperty(__exports, "default", { enumerable: true, get: () => __mfDefaultExport });'
    )
    .replace('export default __mfDefaultExport', '__exports.default = __mfDefaultExport');

  return Function(
    'runtime',
    '__mfModuleCache',
    `
      const __exports = {};
      const initPromise = Promise.resolve(runtime);
      const __mfHostInitPromise = () => initPromise;
      ${moduleCode}
      Object.defineProperty(__exports, "__mf_remote_pending", {
        enumerable: true,
        get: () => __mf_remote_pending,
      });
      if (typeof then === "function") __exports.then = then;
      return __exports;
    `
  )(runtime, moduleCache) as {
    default: unknown;
    __moduleExports: Record<string, unknown>;
    __mf_remote_pending: Promise<unknown> | { then: Promise<unknown>['then'] };
    then?: unknown;
  };
}

describe('resolveRemoteInitMode', () => {
  it.each([
    ['version-first', 'unified', 'eager'],
    ['version-first', 'client', 'eager'],
    ['version-first', 'server', 'eager'],
    ['loaded-first', 'client', 'loaded-first-client'],
    ['loaded-first', 'server', 'loaded-first-ssr'],
    ['loaded-first', 'unified', 'loaded-first-unified'],
  ] as const)('maps %s + %s to %s', (shareStrategy, consumer, expected) => {
    expect(resolveRemoteInitMode(shareStrategy, consumer)).toBe(expected);
  });
});

describe('generateRemotes', () => {
  it('uses distinct virtual ids for client and server environment graphs', () => {
    const client = getRemoteVirtualModule(
      'remote/environment-split',
      hostOptions,
      { isBundled: false },
      true,
      'client'
    );
    const server = getRemoteVirtualModule(
      'remote/environment-split',
      hostOptions,
      { isBundled: false },
      true,
      'server'
    );

    expect(client.getImportId()).not.toBe(server.getImportId());
    expect(client.code).toContain('hostInitPromise');
    expect(server.code).not.toContain('.then(initResolve, initReject)');
  });

  it('refreshes server wrappers with their environment cache', () => {
    const options = {
      internalName: 'host',
      shareStrategy: 'version-first',
      remotes: {},
    } as never;
    const remote = getRemoteVirtualModule(
      'remote/Button',
      options,
      { isBundled: false },
      true,
      'server'
    );

    expect(
      refreshRemoteModuleForEnvironment(remote.getImportId(), options, {
        isBundled: false,
        exportConditions: ['react-server'],
      })
    ).toBe(true);
    expect(remote.code).toContain('__mf_module_cache_react_server__');
    expect(remote.code).toContain('shareScopes[moduleCacheKey] = __mfModuleCache');
  });
  beforeEach(() => {
    mockOptions.shareStrategy = 'version-first';
    hasPackageDependencyMock.mockReset();
    hasPackageDependencyMock.mockReturnValue(false);
  });

  it('only reads unrelated SSR registrations for dev wrappers with SSR init', () => {
    const read = vi.fn(() => 'https://other.example/remoteEntry.js');
    const other = {
      ...hostOptions.remotes.remote,
      get entry() {
        return read();
      },
    };
    const options = { ...hostOptions, remotes: { ...hostOptions.remotes, other } };
    getRuntimeRemote('remote', options); // Warm the scope key, which hashes the full config.
    read.mockClear();

    generateRemotes('remote/Button', options, { isBundled: true }, true, 'client');
    generateRemotes('remote/Button', options, { isBundled: false }, false, 'client');
    expect(read).not.toHaveBeenCalled();
    expect(
      generateRemotes('remote/Button', options, { isBundled: false }, true, 'client')
    ).toContain('https://other.example/remoteEntry.js');
  });

  it('split client wrapper with SSR init starts loading and keeps a stable proxy', () => {
    const code = generateRemotes(
      'remote/Button',
      hostOptions,
      { isBundled: false },
      true,
      'client'
    );

    expect(code).toContain('__mfAssignRemoteModule');
    expect(code).toContain('__mfCreateDeferredRemoteProxy()');
    expect(code).toContain(
      '__mfRemotePending = __mfStartRemoteLoad().then(__mfAssignRemoteModule)'
    );
    expect(code).toContain('import("/virtual/hostInit.js")');
    expect(code).not.toContain('await ');
  });

  it('keeps deferred client proxies on build when SSR init is enabled', () => {
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: true }, true);

    expect(code).toContain(SERVER_ENV_GUARD);
    expect(code).toContain('__mfCreateDeferredRemoteProxy()');
    expect(code).toContain('__mfStartRemoteLoad().then(__mfAssignRemoteModule)');
    expect(code).not.toContain('await ');
  });

  it('split server wrapper with SSR init bootstraps host init on the server only', () => {
    const code = generateRemotes(
      'remote/Button',
      hostOptions,
      { isBundled: false },
      true,
      'server'
    );

    expect(code).toContain(SERVER_ENV_GUARD);
    expect(code).toContain('import("/virtual/hostInit.js")');
    expect(code).not.toMatch(
      /import\("\/virtual\/hostInit\.js"\)\s*\n\s*\.then\(\(mod\) => mod\.hostInitPromise\)\s*\n\s*\.then\(initResolve, initReject\)/
    );
  });

  it('starts remote loading during wrapper evaluation for version-first', () => {
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain(SERVER_ENV_GUARD);
    expect(code).toContain('__mfCreateDeferredRemoteProxy()');
    expect(code).toContain(`runtime.loadRemote("${scopedName('remote')}/Button")`);
    expect(code).toContain('__mfAssignRemoteModule');
    expect(code).toContain('__mfSyncDefaultExport');
    expect(code).not.toContain('await ');
    expect(code).not.toContain('__mfCreateRemoteProxy');
  });

  it('does not leak a rejection from an unawaited pending export', async () => {
    const code = generateRemotes(
      'remote/Button',
      hostOptions,
      { isBundled: false },
      true,
      'server'
    );
    const remoteCacheKey = /const remoteCacheKey = ("[^"]+");/.exec(code)?.[1];
    expect(remoteCacheKey).toBeDefined();
    // A re-evaluated wrapper finds its remote cached, so `__mf_remote_pending`
    // starts a fresh load that nothing awaits.
    const moduleCache = {
      remote: { [JSON.parse(remoteCacheKey!)]: { default: 'cached' } },
      share: {},
    };
    const failure = new Error('remote offline');
    const runtime = { loadRemote: vi.fn(() => Promise.reject(failure)) };
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const exports = runGeneratedRemoteModule(code, runtime, moduleCache);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(runtime.loadRemote).toHaveBeenCalledWith(`${scopedName('remote')}/Button`);
      expect(unhandled).not.toHaveBeenCalled();
      await expect(exports.__mf_remote_pending).rejects.toBe(failure);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('retries a failed server load on the next await (#1424)', async () => {
    const failure = new Error('remote offline');
    const remoteDefault = { kind: 'default' };
    const runtime = {
      loadRemote: vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValue({ default: remoteDefault }),
    };
    const code = generateRemotes(
      'remote/Button',
      hostOptions,
      { isBundled: false },
      true,
      'server'
    );
    const exports = runGeneratedRemoteModule(code, runtime);
    const then = exports.then as Promise<any>['then'];

    // Vite's module runner caches what the wrapper's `then` settles with.
    const runnerValue = await new Promise<any>((resolve, reject) => then(resolve, reject));
    await expect(Promise.resolve(runnerValue.__mf_remote_pending)).resolves.toEqual({
      default: remoteDefault,
    });
    await expect(Promise.resolve(exports.__mf_remote_pending)).resolves.toEqual({
      default: remoteDefault,
    });
    expect(runtime.loadRemote).toHaveBeenCalledTimes(2);
    expect(exports.default).toBe(remoteDefault);
    expect(runnerValue.default).toBe(remoteDefault);
  });

  describe.each(['serve', 'build'] as const)('loaded-first retries (%s)', (command) => {
    beforeEach(() => {
      mockOptions.shareStrategy = 'loaded-first';
    });

    it.each(['client', 'unified'] as const)(
      'retries a failed lazy %s load and caches success',
      async (consumer) => {
        const failure = new Error('remote offline');
        const remote = { default: 'recovered' };
        const runtime = {
          registerRemotes: vi.fn(),
          loadRemote: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(remote),
        };
        const code = generateRemotes(
          'remote/Button',
          hostOptions,
          { isBundled: command === 'build' },
          false,
          consumer
        );
        const exports = runGeneratedRemoteModule(code, runtime);

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(runtime.loadRemote).not.toHaveBeenCalled();
        await expect(Promise.resolve(exports.__mf_remote_pending)).rejects.toBe(failure);
        await expect(Promise.resolve(exports.__mf_remote_pending)).resolves.toBe(remote);
        await expect(Promise.resolve(exports.__mf_remote_pending)).resolves.toBe(remote);
        expect(runtime.loadRemote).toHaveBeenCalledTimes(2);
        expect(exports.default).toBe('recovered');
      }
    );

    it.each(['client', 'unified'] as const)(
      'recovers with SSR init enabled for %s',
      async (consumer) => {
        const failure = new Error('remote offline');
        const remote = { default: 'recovered' };
        const runtime = {
          registerRemotes: vi.fn(),
          loadRemote: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(remote),
        };
        const exports = runGeneratedRemoteModule(
          generateRemotes(
            'remote/Button',
            hostOptions,
            { isBundled: command === 'build' },
            true,
            consumer
          ),
          runtime,
          { remote: {}, share: {} },
          consumer === 'unified'
        );
        await expect(Promise.resolve(exports.__mf_remote_pending)).rejects.toBe(failure);
        await expect(Promise.resolve(exports.__mf_remote_pending)).resolves.toBe(remote);
        expect(runtime.loadRemote).toHaveBeenCalledTimes(2);
      }
    );

    it('shares each attempt between concurrent awaits without loading at evaluation', async () => {
      const failure = new Error('remote offline');
      const remote = { default: 'recovered' };
      let rejectFirst!: (reason: unknown) => void;
      const first = new Promise<unknown>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const runtime = {
        registerRemotes: vi.fn(),
        loadRemote: vi.fn().mockReturnValueOnce(first).mockResolvedValue(remote),
      };
      const exports = runGeneratedRemoteModule(
        generateRemotes(
          'remote/Button',
          hostOptions,
          { isBundled: command === 'build' },
          false,
          'client'
        ),
        runtime
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(runtime.loadRemote).not.toHaveBeenCalled();

      const attempts = Promise.allSettled([
        Promise.resolve(exports.__mf_remote_pending),
        Promise.resolve(exports.__mf_remote_pending),
      ]);
      await vi.waitFor(() => expect(runtime.loadRemote).toHaveBeenCalledTimes(1));
      rejectFirst(failure);
      expect(await attempts).toEqual([
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure },
      ]);
      await expect(
        Promise.all([exports.__mf_remote_pending, exports.__mf_remote_pending])
      ).resolves.toEqual([remote, remote]);
      expect(runtime.loadRemote).toHaveBeenCalledTimes(2);
    });

    it('retries a failed proxy load and handles an unawaited attempt', async () => {
      const failure = new Error('remote offline');
      const runtime = {
        registerRemotes: vi.fn(),
        loadRemote: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({ answer: 42 }),
      };
      const exports = runGeneratedRemoteModule(
        generateRemotes(
          'remote/Button',
          hostOptions,
          { isBundled: command === 'build' },
          false,
          'client'
        ),
        runtime
      );
      const proxy = exports.__moduleExports;
      // Reading default starts a load without throwing a promise to an awaiter.
      void proxy.default;
      await new Promise((resolve) => setTimeout(resolve, 0));
      let pending: unknown;
      try {
        void proxy.answer;
      } catch (error) {
        pending = error;
      }
      await expect(Promise.resolve(pending)).resolves.toEqual({ answer: 42 });
      expect(proxy.answer).toBe(42);
      expect(runtime.loadRemote).toHaveBeenCalledTimes(2);
    });

    it('does not evict a newer shared pending entry when an older attempt fails', async () => {
      const failure = new Error('remote offline');
      let rejectFirst!: (reason: unknown) => void;
      const first = new Promise<unknown>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const runtime = { registerRemotes: vi.fn(), loadRemote: vi.fn(() => first) };
      const cache = { remote: {} as Record<string, unknown>, share: {} };
      const exports = runGeneratedRemoteModule(
        generateRemotes(
          'remote/Button',
          hostOptions,
          { isBundled: command === 'build' },
          false,
          'client'
        ),
        runtime,
        cache
      );
      const attempt = Promise.resolve(exports.__mf_remote_pending);
      const rejection = expect(attempt).rejects.toBe(failure);
      await vi.waitFor(() => expect(runtime.loadRemote).toHaveBeenCalledTimes(1));
      const key = Object.keys(cache.remote).find((key) => key.startsWith('__mf_pending__'))!;
      const newer = Promise.resolve({ default: 'newer' });
      cache.remote[key] = newer;
      rejectFirst(failure);
      await rejection;
      expect(cache.remote[key]).toBe(newer);
    });
  });

  it('keeps default-only imports live until the remote resolves', async () => {
    const remoteDefault = { kind: 'default' };
    const runtime = {
      loadRemote: vi.fn(() => Promise.resolve({ default: remoteDefault, named: 'ready' })),
    };
    const exports = runGeneratedRemoteModule(
      generateRemotes('remote/Button', hostOptions, { isBundled: false }, true, 'server'),
      runtime
    );

    expect(exports.default).toBeUndefined();

    await exports.__mf_remote_pending;

    expect(runtime.loadRemote).toHaveBeenCalledWith(`${scopedName('remote')}/Button`);
    expect(exports.default).toBe(remoteDefault);
  });

  it('resolves named imports in SSR dev after remote dependency pending settles', async () => {
    const remoteModule = { default: 'default', named: 'named-value' };
    const runtime = {
      loadRemote: vi.fn(() => Promise.resolve(remoteModule)),
    };
    const exports = runGeneratedRemoteModule(
      generateRemotes('remote/Button', hostOptions, { isBundled: false }, true, 'server'),
      runtime
    );

    await exports.__mf_remote_pending;

    expect(exports.__moduleExports.named).toBe('named-value');
    expect(exports.__moduleExports).toBe(remoteModule);
  });

  it('rejects remote pending when dev loadRemote fails', async () => {
    const loadError = new Error('remote failed');
    const runtime = {
      loadRemote: vi.fn(() => Promise.reject(loadError)),
    };
    const exports = runGeneratedRemoteModule(
      generateRemotes('remote/Button', hostOptions, { isBundled: false }),
      runtime
    );

    await expect(Promise.resolve(exports.__mf_remote_pending)).rejects.toBe(loadError);
    expect(runtime.loadRemote).toHaveBeenCalledWith(`${scopedName('remote')}/Button`);
  });

  it('defers browser remote loading until use for loaded-first (non-React)', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain('__mfCreateDeferredRemoteProxy()');
    expect(code).toContain('runtime.registerRemotes([');
    expect(code).toContain(SERVER_ENV_GUARD);
    expect(code).not.toContain('__mfReact');
    expect(code).not.toContain('__mfCreateRemoteProxy');
    expect(code).not.toMatch(
      /process\.versions\.node[\s\S]*?} else \{\s*__mfRemotePending = __mfStartRemoteLoad\(\)/
    );
    expect(code).not.toContain('Promise.resolve(exportModule)');
    expect(code).toContain('export const __mf_remote_pending = {');
    expect(code).toContain(
      '__mfRemotePending = __mfStartRemoteLoad().then(__mfAssignRemoteModule)'
    );
  });

  it('runs a loaded-first remote imported for side effects', async () => {
    mockOptions.shareStrategy = 'loaded-first';
    const runtime = {
      registerRemotes: vi.fn(),
      loadRemote: vi.fn(() => Promise.resolve({})),
    };

    runGeneratedRemoteModule(
      generateRemotes('remote', hostOptions, { isBundled: false }, false, 'client'),
      runtime
    );
    await vi.waitFor(() => expect(runtime.loadRemote).toHaveBeenCalledWith(scopedName('remote')));
  });

  it('resolves the real remote on the server for loaded-first dev', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain(`if (${SERVER_ENV_GUARD})`);
    expect(code).toContain('__mfAssignRemoteModule');
    expect(code).not.toContain('await ');
  });

  describe('environment-split wrappers (loaded-first dev)', () => {
    beforeEach(() => {
      mockOptions.shareStrategy = 'loaded-first';
    });

    it('client wrapper uses proxy without typeof window', () => {
      const code = generateRemotes(
        'remote/Button',
        hostOptions,
        { isBundled: false },
        false,
        'client'
      );

      expect(code).toContain('__mfCreateDeferredRemoteProxy()');
      expect(code).not.toContain(SERVER_ENV_GUARD);
      expect(code).toContain('import("/virtual/hostInit.js")');
      expect(code).not.toContain('await ');
      expect(code).not.toContain('Promise.resolve(exportModule)');
      expect(code).toContain('export const __mf_remote_pending = {');
    });

    it('server wrapper resolves the real remote without proxy helpers', () => {
      const code = generateRemotes(
        'remote/Button',
        hostOptions,
        { isBundled: false },
        false,
        'server'
      );

      expect(code).toContain('__mfAssignRemoteModule');
      expect(code).not.toContain('await ');
      expect(code).not.toContain(SERVER_ENV_GUARD);
      expect(code).not.toContain('__mfCreateDeferredRemoteProxy');
      expect(code).not.toContain('import("/virtual/hostInit.js")');
    });

    it('client wrapper stays lazy when React is installed', () => {
      hasPackageDependencyMock.mockReturnValue(true);

      const code = generateRemotes(
        'remote/Button',
        hostOptions,
        { isBundled: false },
        false,
        'client'
      );

      expect(code).toContain('exportModule = __mfCreateDeferredRemoteProxy();');
      expect(code).not.toContain('__mfRemotePending = __mfStartRemoteLoad();');
      expect(code).not.toContain('__mfCreateRemoteProxy');
      expect(code).not.toContain('__mfReact');
      expect(code).not.toContain(SERVER_ENV_GUARD);
    });
  });

  it('defers remote loading when React is installed for loaded-first', () => {
    hasPackageDependencyMock.mockReturnValue(true);

    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain('exportModule = __mfCreateDeferredRemoteProxy();');
    expect(code).toContain('pendingPromise = __mfStartRemoteLoad();');
    expect(code).toContain('runtime.registerRemotes([');
    expect(code).not.toMatch(
      /process\.versions\.node[\s\S]*?} else \{\s*__mfRemotePending = __mfStartRemoteLoad\(\)/
    );
    expect(code).not.toContain('__mfCreateRemoteProxy');
    expect(code).not.toContain('__mfReact');
  });

  it('loads a scoped remote module using its full id', () => {
    const code = generateRemotes('@scope/remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain(`runtime.loadRemote("${scopedName('@scope/remote')}/Button")`);
  });

  it('loads a scoped remote referenced by its bare name', () => {
    const code = generateRemotes('@scope/remote', hostOptions, { isBundled: false });

    expect(code).toContain(`runtime.loadRemote("${scopedName('@scope/remote')}")`);
  });

  it('registers the scoped remote config for loaded-first', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('@scope/remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain('runtime.registerRemotes([');
    expect(code).toContain(`"name":"${scopedName('@scope/remote')}"`);
    expect(code).toContain('"entryGlobalName":"scope_remote"');
    expect(code).toContain('"entry":"http://localhost:4175/remoteEntry.js"');
  });

  it('registers the consumer alias separately from the remote container name', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('alias/Button', hostOptions, { isBundled: false });

    expect(code).toContain(`"name":"${scopedName('alias')}"`);
    expect(code).toContain('"alias":"alias"');
  });

  it('keeps the public alias when runtime names are owner-scoped', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const options = {
      internalName: '__mfe_internal__host',
      shareStrategy: 'loaded-first',
      remotes: {
        remote: {
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          entry: 'http://localhost:4174/remoteEntry.js',
        },
      },
    } as never;

    const code = generateRemotes('remote/Button', options, { isBundled: false }, false, 'client');

    expect(code).toMatch(/"name":"__mfe_internal__host__mf_owner__\d+__remote"/);
    expect(code).toContain('"alias":"remote"');
  });

  it('skips remote registration when a scoped id matches no configured remote', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('@scope/unknown/Button', hostOptions, { isBundled: false });

    expect(code).not.toContain('runtime.registerRemotes([');
    expect(code).toContain('runtime.loadRemote("@scope/unknown/Button")');
  });

  it('uses the most specific remote config when names overlap', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const code = generateRemotes('remote/sub/Button', hostOptions, { isBundled: false });

    expect(code).toContain('runtime.registerRemotes([');
    expect(code).toContain(`"name":"${scopedName('remote/sub')}"`);
    expect(code).toContain('"entryGlobalName":"remote_sub"');
    expect(code).toContain('"entry":"http://localhost:4176/remoteEntry.js"');
  });

  it('does not use a React-specific remote proxy when React is absent', () => {
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false }, true);

    expect(code).not.toContain('__mfCreateRemoteProxy');
    expect(code).not.toContain('__mfReact');
  });

  it('uses ESM remote wrapper exports in dev', () => {
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain('__mfCreateDeferredRemoteProxy()');
    expect(code).not.toContain('await ');
    expect(code).toContain(
      '.then((mod) => Promise.resolve(mod?.__mf_remote_dependency_pending).then(() => mod))'
    );
    expect(code).toContain('export { exportModule as __moduleExports };');
    expect(code).toContain('export { __mfDefaultExport as default };');
    expect(code).toContain('export let __mf_remote_pending =');
    expect(code).not.toContain('module.exports = exportModule');
  });

  it('starts host init for dev remote wrappers', () => {
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false });

    expect(code).toContain('import("/virtual/hostInit.js")');
    expect(code).toContain('.then((mod) => mod.hostInitPromise)');
    expect(code).toContain('.then(initResolve, initReject)');
  });

  it('can include SSR runtime init in dev wrappers', () => {
    const code = generateRemotes('remote/Button', hostOptions, { isBundled: false }, true);

    expect(code).toContain("import(/* @vite-ignore */ '@module-federation/vite/ssrEntryLoader')");
    expect(code).toContain('initResolve(runtime)');
  });

  it('uses build remote wrappers with unified remote resolution (version-first)', () => {
    const code = generateRemotes('remote/App', hostOptions, { isBundled: true });

    expect(code).toContain(SERVER_ENV_GUARD);
    expect(code).toContain('__mfCreateDeferredRemoteProxy()');
    expect(code).toContain('__mfAssignRemoteModule');
    expect(code).not.toContain('await ');
    expect(code).toContain('export { exportModule as __moduleExports };');
    expect(code).toContain('export { __mfDefaultExport as default };');
    expect(code).not.toContain('__mfCreateRemoteProxy');
    expect(code).toContain('__mfUnwrapRemoteDefault(exportModule)');
  });

  describe('loaded-first build', () => {
    beforeEach(() => {
      mockOptions.shareStrategy = 'loaded-first';
    });

    it('defers client build remotes until an export is read', () => {
      const code = generateRemotes('remote/App', hostOptions, { isBundled: true }, false, 'client');

      expect(code).toContain('__mfCreateDeferredRemoteProxy()');
      expect(code).not.toContain('__mfRemotePending = __mfStartRemoteLoad();');
      expect(code).not.toContain('await ');
      expect(code).toContain('export const __mf_remote_pending = {');
    });

    it('resolves the real remote for SSR build output', () => {
      const code = generateRemotes('remote/App', hostOptions, { isBundled: true }, false, 'server');

      expect(code).toContain(
        '__mfRemotePending = __mfStartRemoteLoad().then(__mfAssignRemoteModule)'
      );
      expect(code).not.toContain('await ');
      expect(code).not.toContain('__mfCreateDeferredRemoteProxy');
    });

    it('unified build keeps browser deferral and SSR promise chain via the Node guard', () => {
      const code = generateRemotes('remote/App', hostOptions, { isBundled: true });

      expect(code).toContain(SERVER_ENV_GUARD);
      expect(code).toContain('__mfCreateDeferredRemoteProxy()');
      expect(code).toContain('__mfAssignRemoteModule');
      expect(code).not.toContain('await ');
    });
  });

  it('caches client and server build wrappers separately', () => {
    mockOptions.shareStrategy = 'loaded-first';
    const client = getRemoteVirtualModule(
      'remote/Card',
      hostOptions,
      { isBundled: true },
      false,
      'client'
    );
    const server = getRemoteVirtualModule(
      'remote/Card',
      hostOptions,
      { isBundled: true },
      false,
      'server'
    );

    expect(client).not.toBe(server);
    expect(client.code).toContain('__mfCreateDeferredRemoteProxy');
    expect(server.code).not.toContain('__mfCreateDeferredRemoteProxy');
  });

  it('scopes wrappers and generated remote entries to explicit plugin options', () => {
    const optionsA = {
      internalName: 'shared_host_name',
      shareStrategy: 'loaded-first',
      remotes: {
        remote: {
          entryGlobalName: 'remote_a',
          name: 'remote-a',
          type: 'module',
          entry: 'https://tenant-a.invalid/remoteEntry.js',
          shareScope: 'default',
        },
      },
    } as never;
    const optionsB = {
      internalName: 'shared_host_name',
      shareStrategy: 'loaded-first',
      remotes: {
        remote: {
          entryGlobalName: 'remote_b',
          name: 'remote-b',
          type: 'module',
          entry: 'https://tenant-b.invalid/remoteEntry.js',
          shareScope: 'default',
        },
      },
    } as never;

    const wrapperA = getRemoteVirtualModule(
      'remote/Card',
      optionsA,
      { isBundled: false },
      true,
      'client'
    );
    const wrapperB = getRemoteVirtualModule(
      'remote/Card',
      optionsB,
      { isBundled: false },
      true,
      'client'
    );

    expect(wrapperA).not.toBe(wrapperB);
    expect(wrapperA.getImportId()).not.toBe(wrapperB.getImportId());
    expect(VirtualModule.findById(wrapperA.getImportId())).toBe(wrapperA);
    expect(VirtualModule.findById(wrapperB.getImportId())).toBe(wrapperB);
    expect(wrapperA.code).toContain('https://tenant-a.invalid/remoteEntry.js');
    expect(wrapperA.code).not.toContain('https://tenant-b.invalid/remoteEntry.js');
    expect(wrapperB.code).toContain('https://tenant-b.invalid/remoteEntry.js');
    expect(wrapperB.code).not.toContain('https://tenant-a.invalid/remoteEntry.js');
    expect(wrapperA.code).toContain(
      '/virtual/hostInit-https%3A%2F%2Ftenant-a.invalid%2FremoteEntry.js.js'
    );
    expect(wrapperA.code).not.toContain(
      '/virtual/hostInit-https%3A%2F%2Ftenant-b.invalid%2FremoteEntry.js.js'
    );
    expect(wrapperA.code).toMatch(
      /remotes: \[{"alias":"remote","entryGlobalName":"remote_a","name":"shared_host_name__mf_owner__\d+__remote","entry":"https:\/\/tenant-a\.invalid\/remoteEntry\.js","type":"module","shareScope":"default"}\]/
    );

    addUsedRemote('remote', 'remote/CardA', optionsA);
    addUsedRemote('remote', 'remote/CardB', optionsB);
    expect([...getUsedRemotesMap(optionsA).remote]).toEqual(['remote/CardA']);
    expect([...getUsedRemotesMap(optionsB).remote]).toEqual(['remote/CardB']);
  });

  it('registers a remote for init without treating the alias as an imported module', () => {
    const options = {
      internalName: 'host',
      remotes: {
        remote: {
          entryGlobalName: 'remote',
          name: 'remote',
          type: 'module',
          entry: 'http://localhost:4174/remoteEntry.js',
          shareScope: 'default',
        },
      },
    } as never;

    ensureUsedRemote('remote', options);
    expect(Object.keys(getUsedRemotesMap(options))).toEqual(['remote']);
    expect([...getUsedRemotesMap(options).remote]).toEqual([]);

    addUsedRemote('remote', 'remote/AppWebComponent', options);
    expect([...getUsedRemotesMap(options).remote]).toEqual(['remote/AppWebComponent']);
  });

  it('does not reuse pending or loaded remotes across federation instances', async () => {
    const makeOptions = (entry: string) =>
      ({
        internalName: 'shared_host_name',
        shareStrategy: 'version-first',
        remotes: {
          remote: {
            entryGlobalName: 'remote',
            name: 'remote',
            type: 'module',
            entry,
            shareScope: 'default',
          },
        },
      }) as never;
    const optionsA = makeOptions('https://tenant-a.invalid/remoteEntry.js');
    const optionsB = makeOptions('https://tenant-b.invalid/remoteEntry.js');
    const moduleCache = { remote: {}, share: {} };
    let resolveA: (value: { default: string }) => void = () => {};
    const runtimeA = {
      loadRemote: vi.fn(
        () =>
          new Promise<{ default: string }>((resolve) => {
            resolveA = resolve;
          })
      ),
    };
    const runtimeB = {
      loadRemote: vi.fn(() => Promise.resolve({ default: 'tenant-b' })),
    };

    const exportsA = runGeneratedRemoteModule(
      generateRemotes('remote/App', optionsA, { isBundled: false }, false, 'server'),
      runtimeA,
      moduleCache
    );
    const exportsB = runGeneratedRemoteModule(
      generateRemotes('remote/App', optionsB, { isBundled: false }, false, 'server'),
      runtimeB,
      moduleCache
    );

    await expect(exportsB.__mf_remote_pending).resolves.toEqual({ default: 'tenant-b' });
    const runtimeIdA = (runtimeA.loadRemote.mock.calls[0] as unknown as [string])[0];
    const runtimeIdB = (runtimeB.loadRemote.mock.calls[0] as unknown as [string])[0];
    expect(runtimeIdA).toMatch(/^shared_host_name__mf_owner__\d+__remote\/App$/);
    expect(runtimeIdB).toMatch(/^shared_host_name__mf_owner__\d+__remote\/App$/);
    expect(runtimeIdA).not.toBe(runtimeIdB);
    expect(
      Object.keys(moduleCache.remote).filter(
        (key) => !key.startsWith('__mf_pending__') && key.endsWith('::remote/App')
      )
    ).toHaveLength(1);

    resolveA({ default: 'tenant-a' });
    await expect(exportsA.__mf_remote_pending).resolves.toEqual({ default: 'tenant-a' });
    expect(
      Object.keys(moduleCache.remote).filter(
        (key) => !key.startsWith('__mf_pending__') && key.endsWith('::remote/App')
      )
    ).toHaveLength(2);
  });

  it('uses ESM remote wrappers in Rollup build mode', () => {
    const virtual = getRemoteVirtualModule('remote/Card', hostOptions, { isBundled: true });

    expect(virtual.getImportId()).toContain('.js');
  });

  describe('deferred proxy invariants', () => {
    it('ownKeys includes non-configurable target keys', () => {
      mockOptions.shareStrategy = 'loaded-first';
      const code = generateRemotes('remote/Proxy', hostOptions, { isBundled: false });

      expect(code).toContain('Reflect.ownKeys(proxyTarget)');
      expect(code).toContain('!d.configurable');
      expect(code).toContain('keys.add(k)');
    });

    it('getOwnPropertyDescriptor returns target descriptor for non-configurable props', () => {
      mockOptions.shareStrategy = 'loaded-first';
      const code = generateRemotes('remote/Proxy', hostOptions, { isBundled: false });

      expect(code).toContain('getOwnPropertyDescriptor(_target, prop)');
      expect(code).toContain('Object.getOwnPropertyDescriptor(proxyTarget, prop)');
      expect(code).toContain('if (targetDesc && !targetDesc.configurable) return targetDesc;');
    });

    it('proxy still delegates property access to the remote module', () => {
      mockOptions.shareStrategy = 'loaded-first';
      const code = generateRemotes('remote/Proxy', hostOptions, { isBundled: false });

      expect(code).toContain('const mod = getModule();');
      expect(code).toContain('return prop in mod ? mod[prop] : mod.default?.[prop];');
    });
  });
});
