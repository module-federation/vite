import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin, ResolvedConfig, Rollup } from 'vite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempProject } from '../../utils/__tests__/tempProject';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';

const { getIsRolldownMock, hasPackageDependencyMock, isNuxtProjectRootMock } = vi.hoisted(() => ({
  getIsRolldownMock: vi.fn<(ctx: unknown) => boolean>(() => false),
  hasPackageDependencyMock: vi.fn<(pkg: string, cwd?: string) => boolean>(() => false),
  isNuxtProjectRootMock: vi.fn<(root: string) => boolean>(() => false),
}));

vi.mock('../../utils/packageUtils', () => ({
  localSourcePackages: new Set(),
  getIsRolldown: getIsRolldownMock,
  hasPackageDependency: hasPackageDependencyMock,
  isNuxtProjectRoot: isNuxtProjectRootMock,
  getPackageDetectionCwd: vi.fn(() => '/mock/cwd'),
  setPackageDetectionCwd: vi.fn(),
  resolveImportPath: vi.fn((specifier: string) => `/mock/cwd/node_modules/${specifier}/index.js`),
  getPackageName: vi.fn((s: string) => s.split('/')[0]),
  getPackageNameFromNodeModulePath: vi.fn(),
  packageNameEncode: vi.fn((s: string) => s),
  packageNameDecode: vi.fn((s: string) => s),
  getInstalledPackageJson: vi.fn(),
  getInstalledPackageEntry: vi.fn(),
}));

vi.mock('../../virtualModules/virtualExposesSSR', () => ({
  generateExposesSSR: vi.fn(() => 'export default {}'),
  getVirtualExposesSSRId: vi.fn(
    (opts: { internalName: string }) => `virtual:mf-exposes-ssr:${opts.internalName}`
  ),
}));

vi.mock('../../virtualModules/virtualRemoteEntrySSR', async () => {
  const actual = await vi.importActual<typeof import('../../virtualModules/virtualRemoteEntrySSR')>(
    '../../virtualModules/virtualRemoteEntrySSR'
  );
  return {
    ...actual,
    generateRemoteEntrySSR: vi.fn(() => 'export { init, get }'),
    getRemoteEntrySSRId: vi.fn(
      (opts: { internalName: string; filename: string }) =>
        `virtual:mf-REMOTE_ENTRY_SSR_ID:${opts.internalName}__${opts.filename.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    ),
  };
});

import { generateRemoteEntrySSR } from '../../virtualModules/virtualRemoteEntrySSR';
import { pluginSSRRemoteEntry } from '../pluginSSRRemoteEntry';

const testRequire = createRequire(import.meta.url);

function makeOptions(overrides: Record<string, unknown> = {}) {
  return normalizeModuleFederationOptions({
    name: 'remote',
    filename: 'remoteEntry.js',
    exposes: { './Widget': './src/Widget.tsx' },
    shared: { react: { singleton: true } },
    ...overrides,
  });
}

function makePluginMeta(rolldown = false): Rollup.PluginContext['meta'] {
  return {
    rollupVersion: '4.0.0',
    ...(rolldown ? { viteVersion: '8.0.0', rolldownVersion: '1.0.0' } : {}),
    watchMode: false,
  } as Rollup.PluginContext['meta'];
}

function makeEmitFile() {
  return vi.fn<Rollup.PluginContext['emitFile']>();
}

function createMockRequest(method: string, payload?: unknown, rawPayload?: string) {
  const req = new EventEmitter() as EventEmitter & {
    method: string;
    url: string;
  };
  req.method = method;
  req.url = '/__mf_runner__';
  queueMicrotask(() => {
    if (rawPayload !== undefined) req.emit('data', Buffer.from(rawPayload));
    else if (payload !== undefined) req.emit('data', Buffer.from(JSON.stringify(payload)));
    req.emit('end');
  });
  return req;
}

function createMockResponse() {
  return {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: '',
    writableEnded: false,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(message = '') {
      this.writableEnded = true;
      this.body = message;
    },
  };
}

async function invokeRunnerMiddleware(
  payload: unknown,
  env: {
    fetchModule?: unknown;
    hot?: { handleInvoke?: (payload: unknown) => Promise<unknown> };
  },
  rawPayload?: string,
  serverConfig: Record<string, unknown> = { root: '/mock/cwd' },
  method = 'POST'
) {
  const plugins = pluginSSRRemoteEntry(makeOptions());
  const mainPlugin = plugins[1];
  const handlers: {
    path: string;
    handler: (req: unknown, res: unknown) => unknown;
  }[] = [];

  callHook(
    mainPlugin.configResolved,
    {} as Rollup.PluginContext,
    {
      base: '/',
      root: '/mock/cwd',
    } as unknown as ResolvedConfig
  );
  callHook(
    mainPlugin.configureServer,
    {} as Rollup.PluginContext,
    {
      config: serverConfig,
      environments: { ssr: env },
      middlewares: {
        use(pathOrHandler: string | ((req: unknown, res: unknown) => unknown), handler?: unknown) {
          if (typeof pathOrHandler === 'string') {
            handlers.push({
              path: pathOrHandler,
              handler: handler as (req: unknown, res: unknown) => unknown,
            });
          }
        },
      },
    } as never
  );

  const runner = handlers.find((entry) => entry.path === '/__mf_runner__')?.handler;
  expect(runner).toBeDefined();

  const req = createMockRequest(method, payload, rawPayload);
  const res = createMockResponse();
  await runner!(req, res);
  return res;
}

describe('pluginSSRRemoteEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getIsRolldownMock.mockReturnValue(false);
    hasPackageDependencyMock.mockReturnValue(false);
    isNuxtProjectRootMock.mockReturnValue(false);
  });

  it('returns two plugins with correct names and enforce', () => {
    const plugins = pluginSSRRemoteEntry(makeOptions());
    expect(plugins).toHaveLength(2);
    expect(plugins[0].name).toBe('mf:ssr-remote-entry:pre');
    expect(plugins[0].enforce).toBe('pre');
    // apply is intentionally absent — resolveId/load must run in both serve and build
    // so the Vite dev server can respond to virtual SSR module requests.
    expect(plugins[0].apply).toBeUndefined();
    callHook(
      plugins[0].configResolved,
      {} as Rollup.PluginContext,
      { command: 'serve' } as ResolvedConfig
    );
    expect(plugins[0].applyToEnvironment!({ name: 'client' } as never)).toBe(true);
    expect(plugins[1].name).toBe('mf:ssr-remote-entry');
    expect(plugins[1].sharedDuringBuild).toBe(true);
    expect(plugins[1].apply).toBeUndefined();
  });

  describe('pre-plugin — configResolved', () => {
    it('maps alias replacement path to bare package name', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];

      const config = {
        resolve: {
          alias: [
            {
              find: '@module-federation/runtime',
              replacement: '/abs/path/to/runtime.js',
            },
          ],
        },
      } as unknown as ResolvedConfig;

      callHook(prePlugin.configResolved, {} as Rollup.PluginContext, config);

      // After configResolved, resolveId should re-externalise the abs path
      const result = callHook(
        prePlugin.resolveId,
        { resolve: vi.fn() } as unknown as Rollup.PluginContext,
        '/abs/path/to/runtime.js',
        `virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js`,
        { isEntry: false }
      );

      expect(result).toEqual({
        id: '@module-federation/runtime',
        external: true,
      });
    });

    it('handles regex aliases', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];

      const config = {
        resolve: {
          alias: [
            {
              find: /^@module-federation\/runtime$/,
              replacement: '/abs/path/to/runtime.js',
            },
          ],
        },
      } as unknown as ResolvedConfig;

      callHook(prePlugin.configResolved, {} as Rollup.PluginContext, config);

      const result = callHook(
        prePlugin.resolveId,
        { resolve: vi.fn() } as unknown as Rollup.PluginContext,
        '/abs/path/to/runtime.js',
        `virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js`,
        { isEntry: false }
      );

      expect(result).toEqual({
        id: '@module-federation/runtime',
        external: true,
      });
    });
  });

  describe('pre-plugin — resolveId', () => {
    it('returns virtual SSR remote entry ID as-is', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      const result = callHook(prePlugin.resolveId, {} as Rollup.PluginContext, ssrId, undefined, {
        isEntry: false,
      });

      expect(result).toBe(ssrId);
    });

    it('returns virtual exposes SSR ID as-is', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const exposesId = 'virtual:mf-exposes-ssr:__mfe_internal__remote';

      const result = callHook(
        prePlugin.resolveId,
        {} as Rollup.PluginContext,
        exposesId,
        undefined,
        { isEntry: false }
      );

      expect(result).toBe(exposesId);
    });

    it('returns undefined when importer is not in SSR graph', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];

      const result = callHook(
        prePlugin.resolveId,
        {} as Rollup.PluginContext,
        '@module-federation/runtime',
        '/some/browser/file.js',
        { isEntry: false }
      );

      expect(result).toBeUndefined();
    });

    it('externalises SSR-only bare specifiers when importer is in SSR graph', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      const result = callHook(
        prePlugin.resolveId,
        {} as Rollup.PluginContext,
        '@module-federation/runtime',
        ssrId,
        { isEntry: false }
      );

      expect(result).toEqual({
        id: '@module-federation/runtime',
        external: true,
      });
    });

    it('externalises @module-federation/runtime-core and sdk', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      expect(
        callHook(
          prePlugin.resolveId,
          {} as Rollup.PluginContext,
          '@module-federation/runtime-core',
          ssrId,
          { isEntry: false }
        )
      ).toEqual({ id: '@module-federation/runtime-core', external: true });

      expect(
        callHook(prePlugin.resolveId, {} as Rollup.PluginContext, '@module-federation/sdk', ssrId, {
          isEntry: false,
        })
      ).toEqual({ id: '@module-federation/sdk', external: true });
    });

    it('keeps MF runtime packages bundled when Vite noExternal opts them in', async () => {
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';
      const resolve = (prePlugin: Plugin, id: string) =>
        callHook(
          prePlugin.resolveId,
          { resolve: vi.fn(async () => null) } as unknown as Rollup.PluginContext,
          id,
          ssrId,
          { isEntry: false }
        );
      const configure = (prePlugin: Plugin, config: Record<string, unknown>) =>
        callHook(
          prePlugin.configResolved,
          {} as Rollup.PluginContext,
          {
            resolve: {
              alias: [{ find: '@module-federation/runtime', replacement: '/abs/runtime.js' }],
            },
            ...config,
          } as unknown as ResolvedConfig
        );

      // `noExternal: true` (environments.ssr.resolve) bundles every MF package,
      // including the aliased absolute path, but not user ssrExternals.
      let prePlugin = pluginSSRRemoteEntry(makeOptions({ ssrExternals: ['server-only'] }))[0];
      configure(prePlugin, { environments: { ssr: { resolve: { noExternal: true } } } });
      expect(resolve(prePlugin, '@module-federation/runtime')).toBeUndefined();
      expect(resolve(prePlugin, '@module-federation/runtime-core/dist/x.js')).toBeUndefined();
      expect(resolve(prePlugin, '@module-federation/sdk')).toBeUndefined();
      await expect(resolve(prePlugin, '/abs/runtime.js')).resolves.toBeNull();
      expect(resolve(prePlugin, 'server-only')).toEqual({ id: 'server-only', external: true });

      // Legacy `ssr.noExternal` list: only the matched packages are bundled.
      prePlugin = pluginSSRRemoteEntry(makeOptions())[0];
      configure(prePlugin, { ssr: { noExternal: ['@module-federation/runtime', /sdk$/] } });
      expect(resolve(prePlugin, '@module-federation/runtime')).toBeUndefined();
      await expect(resolve(prePlugin, '/abs/runtime.js')).resolves.toBeNull();
      expect(resolve(prePlugin, '@module-federation/sdk')).toBeUndefined();
      expect(resolve(prePlugin, '@module-federation/runtime-core')).toEqual({
        id: '@module-federation/runtime-core',
        external: true,
      });
    });

    it('externalises user-provided ssrExternals', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions({ ssrExternals: ['my-server-only-pkg'] }));
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      expect(
        callHook(prePlugin.resolveId, {} as Rollup.PluginContext, 'my-server-only-pkg', ssrId, {
          isEntry: false,
        })
      ).toEqual({ id: 'my-server-only-pkg', external: true });

      expect(
        callHook(
          prePlugin.resolveId,
          {} as Rollup.PluginContext,
          'my-server-only-pkg/subpath',
          ssrId,
          { isEntry: false }
        )
      ).toEqual({ id: 'my-server-only-pkg/subpath', external: true });
    });

    it('does not externalise unconfigured packages by default', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      const result = callHook(
        prePlugin.resolveId,
        {} as Rollup.PluginContext,
        'my-server-only-pkg',
        ssrId,
        { isEntry: false }
      );

      expect(result).toBeUndefined();
    });

    it('does not track bare specifiers into the SSR graph', () => {
      const resolveMock = vi.fn();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      callHook(
        prePlugin.resolveId,
        { resolve: resolveMock } as unknown as Rollup.PluginContext,
        'react',
        ssrId,
        { isEntry: false }
      );

      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('tracks relative imports into the SSR graph', async () => {
      const resolved = { id: '/abs/path/to/dep.js' };
      const resolveMock = vi.fn().mockResolvedValue(resolved);
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const prePlugin = plugins[0];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      await callHook(
        prePlugin.resolveId,
        { resolve: resolveMock } as unknown as Rollup.PluginContext,
        './assets/helper.js',
        ssrId,
        { isEntry: false }
      );

      expect(resolveMock).toHaveBeenCalledWith('./assets/helper.js', ssrId, {
        skipSelf: true,
      });
    });
  });

  describe('main plugin — resolveId', () => {
    it('returns virtual SSR remote entry ID as-is', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      expect(
        callHook(mainPlugin.resolveId, {} as Rollup.PluginContext, ssrId, undefined, {
          isEntry: false,
        })
      ).toBe(ssrId);
    });

    it('returns virtual exposes SSR ID as-is', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const exposesId = 'virtual:mf-exposes-ssr:__mfe_internal__remote';

      expect(
        callHook(mainPlugin.resolveId, {} as Rollup.PluginContext, exposesId, undefined, {
          isEntry: false,
        })
      ).toBe(exposesId);
    });
  });

  describe('main plugin — load', () => {
    it('returns SSR remote entry code for SSR entry ID', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const ssrId = 'virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js';

      const result = callHook(mainPlugin.load, {} as Rollup.PluginContext, ssrId);
      const secondResult = callHook(mainPlugin.load, {} as Rollup.PluginContext, ssrId);

      expect(result).toBe('export { init, get }');
      expect(secondResult).toBe(result);
      expect(generateRemoteEntrySSR).toHaveBeenCalledTimes(1);
      expect(generateRemoteEntrySSR).toHaveBeenCalledWith(
        expect.objectContaining({
          internalName: '__mfe_internal__remote',
          name: 'remote',
        })
      );
    });

    it('returns SSR exposes map for exposes ID', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const exposesId = 'virtual:mf-exposes-ssr:__mfe_internal__remote';

      const result = callHook(mainPlugin.load, {} as Rollup.PluginContext, exposesId);

      expect(result).toBe('export default {}');
    });

    it('returns undefined for unknown IDs', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      expect(
        callHook(mainPlugin.load, {} as Rollup.PluginContext, '/some/other/file.js')
      ).toBeUndefined();
    });
  });

  describe('main plugin — configureServer SSR entry', () => {
    it('reuses the generated SSR entry source across requests', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const handlers: { path: string; handler: (req: unknown, res: unknown) => unknown }[] = [];

      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        { base: '/', root: '/mock/cwd' } as unknown as ResolvedConfig
      );
      callHook(
        mainPlugin.configureServer,
        {} as Rollup.PluginContext,
        {
          config: { root: '/mock/cwd' },
          environments: {},
          middlewares: {
            use(
              pathOrHandler: string | ((req: unknown, res: unknown) => unknown),
              handler?: unknown
            ) {
              if (typeof pathOrHandler === 'string') {
                handlers.push({
                  path: pathOrHandler,
                  handler: handler as (req: unknown, res: unknown) => unknown,
                });
              }
            },
          },
        } as never
      );

      const entryHandler = handlers.find(
        (entry) => entry.path === '/__mf_ssr__/remoteEntry.ssr.js'
      )?.handler;
      expect(entryHandler).toBeDefined();

      const firstResponse = createMockResponse();
      const secondResponse = createMockResponse();
      entryHandler!({}, firstResponse);
      entryHandler!({}, secondResponse);

      expect(secondResponse.body).toBe(firstResponse.body);
      expect(generateRemoteEntrySSR).toHaveBeenCalledTimes(1);
    });

    it('serves hashed-filename SSR exposes without a literal [hash] placeholder', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions({ filename: 'remoteEntry-[hash]' }));
      const mainPlugin = plugins[1];
      const handlers: { path: string }[] = [];

      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        { base: '/', root: '/mock/cwd' } as unknown as ResolvedConfig
      );
      callHook(
        mainPlugin.configureServer,
        {} as Rollup.PluginContext,
        {
          config: { root: '/mock/cwd' },
          environments: {},
          middlewares: {
            use(
              pathOrHandler: string | ((req: unknown, res: unknown) => unknown),
              handler?: unknown
            ) {
              if (typeof pathOrHandler === 'string') {
                handlers.push({ path: pathOrHandler });
              }
              void handler;
            },
          },
        } as never
      );

      const exposesPath = handlers.find((entry) => entry.path.includes('exposes.js'))?.path;
      expect(exposesPath).toBe('/__mf_ssr__/remoteEntry.exposes.js');
      expect(exposesPath).not.toContain('[hash');
    });

    it('resolves hashed-filename SSR exposes without a literal [hash] placeholder', () => {
      const plugins = pluginSSRRemoteEntry(makeOptions({ filename: 'remoteEntry-[hash]' }));
      const mainPlugin = plugins[1];
      const exposesId = 'virtual:mf-exposes-ssr:__mfe_internal__remote';

      expect(
        callHook(
          mainPlugin.resolveId,
          {} as Rollup.PluginContext,
          '/__mf_ssr__/remoteEntry.exposes.js',
          undefined,
          { isEntry: false }
        )
      ).toBe(exposesId);
      expect(
        callHook(
          mainPlugin.resolveId,
          {} as Rollup.PluginContext,
          '/__mf_ssr__/remoteEntry-[hash].exposes.js',
          undefined,
          { isEntry: false }
        )
      ).toBeUndefined();
    });
  });

  describe('main plugin — configureServer runner endpoint', () => {
    it('delegates supported Vite runner invokes to the environment hot channel', async () => {
      const payload = {
        type: 'custom',
        event: 'vite:invoke',
        data: {
          id: 'send',
          name: 'fetchModule',
          data: ['virtual:some-plugin-module', null, { cached: false }],
        },
      };
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'export default 1' } });

      const res = await invokeRunnerMiddleware(payload, {
        fetchModule: vi.fn(),
        hot: { handleInvoke },
      });

      expect(handleInvoke).toHaveBeenCalledWith(payload);
      expect(res.statusCode).toBe(200);
      expect(res.headers['Content-Type']).toBe('application/json');
      expect(res.headers['Access-Control-Allow-Origin']).toBeUndefined();
      expect(JSON.parse(res.body)).toEqual({
        result: { code: 'export default 1' },
      });
    });

    it('leaves CORS and preflight policy to Vite middleware', async () => {
      const handleInvoke = vi.fn();
      const res = await invokeRunnerMiddleware(
        undefined,
        { fetchModule: vi.fn(), hot: { handleInvoke } },
        undefined,
        { root: '/mock/cwd' },
        'OPTIONS'
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(405);
      expect(res.headers['Access-Control-Allow-Origin']).toBeUndefined();
      expect(res.headers['Access-Control-Allow-Methods']).toBeUndefined();
    });

    it.each([
      { startOffset: -1 },
      { startOffset: 1.5 },
      { startOffset: Number.MAX_SAFE_INTEGER },
      { startOffset: '10' },
      { cached: 'yes' },
      { inlineSourceMap: 1 },
      { unknown: true },
    ])('rejects unsafe fetchModule options: %j', async (opts) => {
      const handleInvoke = vi.fn();
      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: ['virtual:safe', null, opts],
          },
        },
        { fetchModule: vi.fn(), hot: { handleInvoke } }
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('accepts bounded supported fetchModule options', async () => {
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'export default 1' } });
      const payload = {
        type: 'custom',
        event: 'vite:invoke',
        data: {
          id: 'send',
          name: 'fetchModule',
          data: [
            'virtual:safe',
            null,
            { cached: false, inlineSourceMap: true, startOffset: 1024 * 1024 },
          ],
        },
      };

      const res = await invokeRunnerMiddleware(payload, {
        fetchModule: vi.fn(),
        hot: { handleInvoke },
      });

      expect(handleInvoke).toHaveBeenCalledWith(payload);
      expect(res.statusCode).toBe(200);
    });

    it('marks Vite-encoded package ids as shared packages', async () => {
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'export default 1' } });
      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: ['/@id/react'],
          },
        },
        { fetchModule: vi.fn(), hot: { handleInvoke } }
      );

      expect(JSON.parse(res.body)).toEqual({
        result: { code: 'export default 1' },
        shared: true,
      });
    });

    it('resolves Vite-encoded bare package ids through the remote fallback', async () => {
      const handleInvoke = vi.fn().mockResolvedValue({ error: { message: 'unresolved' } });
      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: ['/@id/@module-federation/runtime'],
          },
        },
        { fetchModule: vi.fn(), hot: { handleInvoke } },
        undefined,
        { root: process.cwd() }
      );

      expect(JSON.parse(res.body)).toEqual({
        result: {
          externalize: pathToFileURL(testRequire.resolve('@module-federation/runtime')).href,
          type: 'module',
        },
      });
    });

    it('rejects malformed or unsupported runner invokes before calling Vite', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware(
        { name: 'fetchModule', data: ['/src/App.tsx'] },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('rejects invalid runner argument shapes before calling Vite', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: { id: 'send', name: 'fetchModule', data: [123] },
        },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('rejects filesystem escape module ids before calling Vite', async () => {
      const outsideRoot = path.join(createTempProject({ 'secret.txt': 'secret' }), 'secret.txt');
      const unsafeIds = [
        `${pathToFileURL(outsideRoot).href}?raw`,
        `/@fs/${outsideRoot}?raw`,
        `${outsideRoot}?raw`,
      ];

      for (const id of unsafeIds) {
        const handleInvoke = vi.fn();
        const res = await invokeRunnerMiddleware(
          {
            type: 'custom',
            event: 'vite:invoke',
            data: { id: 'send', name: 'fetchModule', data: [id] },
          },
          {
            fetchModule: vi.fn(),
            hot: { handleInvoke },
          }
        );

        expect(handleInvoke).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body)).toEqual({
          error: { message: 'Invalid runner invoke' },
        });
      }
    });

    it('allows filesystem ids inside Vite fs.allow before calling Vite', async () => {
      const allowedDir = createTempProject({ 'Widget.tsx': 'export default function Widget() {}' });
      const allowedFile = path.join(allowedDir, 'Widget.tsx');
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'export default 1' } });

      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: [`/@fs/${allowedFile}`],
          },
        },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        },
        undefined,
        { root: '/mock/cwd', server: { fs: { allow: [allowedDir] } } }
      );

      expect(handleInvoke).toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        result: { code: 'export default 1' },
      });
    });

    it('rejects percent-encoded relative traversal before calling Vite', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: ['..%2F..%2Foutside-root.txt'],
          },
        },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('rejects relative traversal module ids before calling Vite', async () => {
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'escaped' } });

      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: ['../../outside-root.txt'],
          },
        },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      // `../` specifiers should be rejected by this endpoint instead of being
      // forwarded to Vite, otherwise path traversal validation depends on Vite.
      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it.each([
      '/@id/__x00__/../../etc/passwd',
      '/@id/__x00__../../etc/passwd',
      '/@id/__x00__..%2F..%2Fetc%2Fpasswd',
    ])('rejects traversal hidden behind a Vite-encoded null prefix: %s', async (unsafeId) => {
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'escaped' } });

      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: {
            id: 'send',
            name: 'fetchModule',
            data: [unsafeId],
          },
        },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('preserves legitimate Vite-encoded internal module ids', async () => {
      const handleInvoke = vi.fn().mockResolvedValue({ result: { code: 'export default 1' } });
      const payload = {
        type: 'custom',
        event: 'vite:invoke',
        data: {
          id: 'send',
          name: 'fetchModule',
          data: ['/@id/__x00__vite/internal-helper'],
        },
      };

      const res = await invokeRunnerMiddleware(payload, {
        fetchModule: vi.fn(),
        hot: { handleInvoke },
      });

      expect(handleInvoke).toHaveBeenCalledWith(payload);
      expect(res.statusCode).toBe(200);
    });

    describe('file names with a space or percent sign', () => {
      function fetchModule(id: string, root: string) {
        const handleInvoke = vi.fn(async () => ({ result: { code: '' } }));
        const payload = {
          type: 'custom',
          event: 'vite:invoke',
          data: { id: 'send', name: 'fetchModule', data: [id] },
        };
        return invokeRunnerMiddleware(
          payload,
          { fetchModule: vi.fn(), hot: { handleInvoke } },
          undefined,
          { root }
        ).then((res) => ({
          status: res.statusCode,
          forwarded: handleInvoke.mock.calls.length > 0,
        }));
      }

      it.each(['my file.js', '100%.js', 'a%zz.js', 'a%20b.js', '50%20%.js'])(
        'allows %j',
        async (file) => {
          const root = createTempProject({ [file]: '' });

          for (const id of [`/${file}`, `/@fs/${path.join(root, file)}`]) {
            expect(await fetchModule(id, root)).toEqual({ status: 200, forwarded: true });
          }
        }
      );

      it.each(['100%.js', 'a%20b.js', '50%20%.js'])('rejects %j outside the root', async (file) => {
        const outside = path.join(createTempProject({ [file]: '' }), file);
        const root = createTempProject();

        for (const id of [outside, `/@fs/${outside}`]) {
          expect(await fetchModule(id, root)).toEqual({ status: 400, forwarded: false });
        }
      });

      it.each(['../%.js', '/%2e%2e/%.js', '..%2F%.js', '/%ff%2F%2E%2E%5c%.js'])(
        'rejects traversal in %j',
        async (id) => {
          const root = createTempProject();
          expect(await fetchModule(id, root)).toEqual({ status: 400, forwarded: false });
        }
      );
    });

    it('returns 400 for malformed encoded /@fs/ ids before calling Vite', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware(
        {
          type: 'custom',
          event: 'vite:invoke',
          data: { id: 'send', name: 'fetchModule', data: ['/@fs/%'] },
        },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      // Malformed URI encoding should stay on the validation failure path.
      // If decodeURIComponent throws into the outer catch, this becomes a 200.
      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('rejects getBuiltins invokes without the Vite invoke envelope', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware(
        { data: { id: 'send', name: 'getBuiltins', data: [] } },
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        }
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid runner invoke' },
      });
    });

    it('returns 400 for invalid JSON before calling Vite', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware(
        undefined,
        {
          fetchModule: vi.fn(),
          hot: { handleInvoke },
        },
        '{bad json'
      );

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toEqual({
        error: { message: 'Invalid JSON' },
      });
    });

    it('rejects oversized runner invoke bodies before calling Vite', async () => {
      const handleInvoke = vi.fn();

      const res = await invokeRunnerMiddleware('x'.repeat(1024 * 1024), {
        fetchModule: vi.fn(),
        hot: { handleInvoke },
      });

      expect(handleInvoke).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(413);
      expect(res.body).toBe('Payload too large');
    });
  });

  describe('main plugin — buildStart', () => {
    function configureLegacySsrBuild(plugin: Plugin) {
      callHook(
        plugin.configResolved,
        {} as Rollup.PluginContext,
        {
          command: 'build',
          build: { ssr: true },
        } as ResolvedConfig
      );
    }

    it('emits SSR entry as a post-generated ESM asset for Rollup', () => {
      getIsRolldownMock.mockReturnValue(false);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      configureLegacySsrBuild(mainPlugin);

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(false),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );
      // The asset is generated later; buildStart only emits the exposes chunk it imports.
      expect(emitFile).toHaveBeenCalledTimes(1);
      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chunk',
          id: 'virtual:mf-exposes-ssr:__mfe_internal__remote',
        })
      );

      callHook(
        mainPlugin.generateBundle,
        { emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        {} as Rollup.OutputBundle,
        false
      );

      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'asset',
          fileName: 'remoteEntry.ssr.js',
        })
      );
    });

    it('emits SSR entry chunk for Rolldown (ESM output)', () => {
      getIsRolldownMock.mockReturnValue(true);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      configureLegacySsrBuild(mainPlugin);

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(true),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );
      callHook(
        mainPlugin.generateBundle,
        { emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        {} as Rollup.OutputBundle,
        false
      );

      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chunk',
          name: 'ssrRemoteEntry',
          fileName: 'remoteEntry.ssr.js',
        })
      );
    });

    it('emits a stable SSR entry for a hashed browser filename', () => {
      getIsRolldownMock.mockReturnValue(true);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions({ filename: 'remoteEntry-[hash]' }));
      const mainPlugin = plugins[1];
      configureLegacySsrBuild(mainPlugin);

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(true),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chunk',
          fileName: 'remoteEntry.ssr.js',
        })
      );
    });

    it('skips emit when no exposes are configured', () => {
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions({ exposes: {} }));
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });

    it('emits in the ssr environment when environments.ssr is configured', () => {
      getIsRolldownMock.mockReturnValue(true);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const configResolved = mainPlugin.configResolved as (config: ResolvedConfig) => void;
      configResolved?.({
        environments: { client: {}, ssr: {} },
      } as unknown as ResolvedConfig);

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(true),
          emitFile,
          environment: { name: 'ssr' },
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chunk',
          fileName: 'remoteEntry.ssr.js',
        })
      );
    });

    it('skips emit in the client environment when environments.ssr is configured', () => {
      getIsRolldownMock.mockReturnValue(true);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const configResolved = mainPlugin.configResolved as (config: ResolvedConfig) => void;
      configResolved?.({
        environments: { client: {}, ssr: {} },
      } as unknown as ResolvedConfig);

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(true),
          emitFile,
          environment: { name: 'client' },
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });

    it('skips the client environment for Nuxt when environments.ssr is configured', () => {
      isNuxtProjectRootMock.mockReturnValue(true);
      getIsRolldownMock.mockReturnValue(true);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const configResolved = mainPlugin.configResolved as (config: ResolvedConfig) => void;
      configResolved?.({
        root: '/app',
        environments: { client: {}, ssr: {} },
      } as unknown as ResolvedConfig);

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(true),
          emitFile,
          environment: { name: 'client' },
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });
    it.each([
      ['SSR starts before client', 'ssr-first'],
      ['client starts before SSR', 'client-first'],
    ])('keeps SSR emission scoped to its environment (%s)', (_label, order) => {
      getIsRolldownMock.mockReturnValue(false);
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const configResolved = mainPlugin.configResolved as (config: ResolvedConfig) => void;
      configResolved?.({
        command: 'build',
        environments: { client: {}, ssr: {} },
      } as unknown as ResolvedConfig);

      const ssrEmitFile = makeEmitFile();
      const clientEmitFile = makeEmitFile();
      const ssrContext = {
        emitFile: ssrEmitFile,
        meta: makePluginMeta(false),
        environment: { name: 'ssr' },
      } as unknown as Rollup.PluginContext;
      const clientContext = {
        emitFile: clientEmitFile,
        meta: makePluginMeta(false),
        environment: { name: 'client' },
      } as unknown as Rollup.PluginContext;

      const startContexts =
        order === 'ssr-first' ? [ssrContext, clientContext] : [clientContext, ssrContext];
      for (const context of startContexts) {
        callHook(mainPlugin.buildStart, context, {} as Rollup.NormalizedInputOptions);
      }

      callHook(
        mainPlugin.generateBundle,
        ssrContext,
        {} as Rollup.NormalizedOutputOptions,
        {} as Rollup.OutputBundle,
        false
      );
      callHook(
        mainPlugin.generateBundle,
        clientContext,
        {} as Rollup.NormalizedOutputOptions,
        {} as Rollup.OutputBundle,
        false
      );

      expect(ssrEmitFile).toHaveBeenCalledTimes(2);
      expect(ssrEmitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chunk',
          id: 'virtual:mf-exposes-ssr:__mfe_internal__remote',
        })
      );
      expect(ssrEmitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'asset',
          fileName: 'remoteEntry.ssr.js',
        })
      );
      expect(clientEmitFile).not.toHaveBeenCalled();
    });

    it('skips emit in the ssr environment when only a client environment exists', () => {
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(),
          emitFile,
          environment: { name: 'ssr' },
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });

    it('skips client environment', () => {
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(),
          emitFile,
          environment: { name: 'client' },
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });

    it('skips browser build when environment name is absent (Rollup)', () => {
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });
  });

  describe('main plugin — buildStart (Rollup ESM asset generation)', () => {
    function getEmittedAssetSource() {
      getIsRolldownMock.mockReturnValue(false);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        {
          command: 'build',
          build: { ssr: true },
        } as ResolvedConfig
      );

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(false),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );
      callHook(
        mainPlugin.generateBundle,
        { emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        {} as Rollup.OutputBundle,
        false
      );

      const call = emitFile.mock.calls
        .map(([file]) => file as { type?: string; source?: string })
        .find((file) => file.type === 'asset');
      return call?.source ?? '';
    }

    it('emits asset with ESM export syntax from mock ESM source', () => {
      const source = getEmittedAssetSource();
      expect(source).toBe(`export { init, get }`);
    });
  });

  describe('main plugin — generateBundle', () => {
    it('leaves Rolldown (ESM) bundle unchanged', () => {
      getIsRolldownMock.mockReturnValue(true);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(true),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      const originalCode = `import { init } from "@module-federation/runtime"; export { init };`;
      const chunk = {
        type: 'chunk' as const,
        code: originalCode,
        fileName: 'remoteEntry.ssr.js',
      };
      const bundle = { 'remoteEntry.ssr.js': chunk };

      callHook(
        mainPlugin.generateBundle,
        {} as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        bundle as unknown as Rollup.OutputBundle,
        false
      );

      expect(chunk.code).toBe(originalCode);
    });

    it('does not throw when SSR chunk is not in bundle', () => {
      getIsRolldownMock.mockReturnValue(false);
      const emitFile = makeEmitFile();
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(false),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(() =>
        callHook(
          mainPlugin.generateBundle,
          {} as Rollup.PluginContext,
          {} as Rollup.NormalizedOutputOptions,
          {} as unknown as Rollup.OutputBundle,
          false
        )
      ).not.toThrow();
    });

    it('rewrites Nuxt Rollup SSR asset to import the emitted _nuxt exposes chunk', () => {
      getIsRolldownMock.mockReturnValue(false);
      vi.mocked(generateRemoteEntrySSR).mockReturnValueOnce(
        'const map = import("virtual:mf-exposes-ssr:remote");'
      );
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        {
          command: 'build',
          base: '/_nuxt/',
          build: { ssr: true },
        } as ResolvedConfig
      );
      const emitFile = makeEmitFile();
      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(false),
          emitFile,
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      const exposesChunk = {
        type: 'chunk' as const,
        fileName: '_nuxt/virtualExposes-abc.js',
        code: 'export default {"./Widget": () => import("./Widget.js")}',
      };
      const bundle = {
        '_nuxt/virtualExposes-abc.js': exposesChunk,
      };

      callHook(
        mainPlugin.generateBundle,
        { emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        bundle as unknown as Rollup.OutputBundle,
        false
      );

      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'const map = import("./_nuxt/virtualExposes-abc.js");',
        })
      );
    });

    it('points the Rollup SSR entry at the emitted exposes chunk outside Nuxt', () => {
      getIsRolldownMock.mockReturnValue(false);
      vi.mocked(generateRemoteEntrySSR).mockReturnValueOnce(
        'const map = import("virtual:mf-exposes-ssr:__mfe_internal__remote");'
      );
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        { command: 'build', build: { ssr: true } } as ResolvedConfig
      );
      const emitFile = makeEmitFile();
      callHook(
        mainPlugin.buildStart,
        { meta: makePluginMeta(false), emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );
      callHook(
        mainPlugin.generateBundle,
        { emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        {
          'assets/ssrExposes-abc.js': {
            type: 'chunk',
            fileName: 'assets/ssrExposes-abc.js',
            facadeModuleId: 'virtual:mf-exposes-ssr:__mfe_internal__remote',
            code: 'export default {"./Widget": () => import("./Widget.js")}',
          },
        } as unknown as Rollup.OutputBundle,
        false
      );

      expect(emitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'asset',
          source: 'const map = import("./assets/ssrExposes-abc.js");',
        })
      );
    });

    it.each([
      [{ filename: 'assets/remoteEntry.js' }, 'assets/remoteEntry.ssr.js', './ssrExposes-abc.js'],
      [
        { ssrFilename: 'server/remoteEntry.js' },
        'server/remoteEntry.js',
        '../assets/ssrExposes-abc.js',
      ],
    ])(
      'imports the exposes chunk relative to a nested Rollup SSR entry (%o)',
      (overrides, entryFileName, exposesImport) => {
        getIsRolldownMock.mockReturnValue(false);
        vi.mocked(generateRemoteEntrySSR).mockReturnValueOnce(
          'const map = import("virtual:mf-exposes-ssr:__mfe_internal__remote");'
        );
        const plugins = pluginSSRRemoteEntry(makeOptions(overrides));
        const mainPlugin = plugins[1];
        callHook(
          mainPlugin.configResolved,
          {} as Rollup.PluginContext,
          { command: 'build', build: { ssr: true } } as ResolvedConfig
        );
        const emitFile = makeEmitFile();
        const exposesFileName = 'assets/ssrExposes-abc.js';
        callHook(
          mainPlugin.generateBundle,
          { emitFile } as unknown as Rollup.PluginContext,
          {} as Rollup.NormalizedOutputOptions,
          {
            [exposesFileName]: {
              type: 'chunk',
              fileName: exposesFileName,
              facadeModuleId: 'virtual:mf-exposes-ssr:__mfe_internal__remote',
              code: 'export default {}',
            },
          } as unknown as Rollup.OutputBundle,
          false
        );

        expect(emitFile).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'asset',
            fileName: entryFileName,
            source: `const map = import("${exposesImport}");`,
          })
        );
      }
    );

    it('leaves the exposes chunk to Nuxt in Nuxt projects', () => {
      getIsRolldownMock.mockReturnValue(false);
      isNuxtProjectRootMock.mockReturnValue(true);
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        { command: 'build', build: { ssr: true } } as ResolvedConfig
      );
      const emitFile = makeEmitFile();
      callHook(
        mainPlugin.buildStart,
        { meta: makePluginMeta(false), emitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      expect(emitFile).not.toHaveBeenCalled();
    });

    it('caches the base SSR entry across outputs while rewriting Nuxt imports per output', () => {
      getIsRolldownMock.mockReturnValue(false);
      vi.mocked(generateRemoteEntrySSR).mockReturnValueOnce(
        'const map = import("virtual:mf-exposes-ssr:remote");'
      );
      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];

      callHook(
        mainPlugin.configResolved,
        {} as Rollup.PluginContext,
        { command: 'build', base: '/_nuxt/', build: { ssr: true } } as ResolvedConfig
      );
      callHook(
        mainPlugin.buildStart,
        { meta: makePluginMeta(false) } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      const firstEmitFile = makeEmitFile();
      callHook(
        mainPlugin.generateBundle,
        { emitFile: firstEmitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        {
          '_nuxt/virtualExposes-first.js': {
            type: 'chunk',
            fileName: '_nuxt/virtualExposes-first.js',
            code: 'export default {"./Widget": () => import("./Widget.js")}',
          },
        } as unknown as Rollup.OutputBundle,
        false
      );

      const secondEmitFile = makeEmitFile();
      callHook(
        mainPlugin.generateBundle,
        { emitFile: secondEmitFile } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        {
          '_nuxt/virtualExposes-second.js': {
            type: 'chunk',
            fileName: '_nuxt/virtualExposes-second.js',
            code: 'export default {"./Widget": () => import("./Widget.js")}',
          },
        } as unknown as Rollup.OutputBundle,
        false
      );

      expect(generateRemoteEntrySSR).toHaveBeenCalledTimes(1);
      expect(firstEmitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'const map = import("./_nuxt/virtualExposes-first.js");',
        })
      );
      expect(secondEmitFile).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'const map = import("./_nuxt/virtualExposes-second.js");',
        })
      );
    });
  });

  describe('main plugin — writeBundle', () => {
    function prepareSsrPublish(
      mainPlugin: NonNullable<ReturnType<typeof pluginSSRRemoteEntry>[1]>,
      root: string,
      clientDir: string
    ) {
      const configResolved = mainPlugin.configResolved as (config: ResolvedConfig) => void;
      configResolved?.({
        root,
        environments: { client: { build: { outDir: clientDir } } },
      } as unknown as ResolvedConfig);
      callHook(
        mainPlugin.buildStart,
        {
          meta: makePluginMeta(false),
          emitFile: makeEmitFile(),
          environment: { name: 'ssr' },
        } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedInputOptions
      );

      const outputBundle = {
        'remoteEntry.ssr.js': {
          type: 'chunk',
          fileName: 'remoteEntry.ssr.js',
          imports: ['mf-assets/exposes-map.js', 'mf-assets/ssr-only.js', 'mf-assets/shared.js'],
          dynamicImports: [],
          implicitlyLoadedBefore: [],
          referencedFiles: [],
        },
        'mf-assets/exposes-map.js': {
          type: 'asset',
          fileName: 'mf-assets/exposes-map.js',
          source: 'export default { Widget: () => import("./Widget.js") };',
        },
        'mf-assets/ssr-only.js': {
          type: 'chunk',
          fileName: 'mf-assets/ssr-only.js',
        },
        'mf-assets/Widget.js': {
          type: 'chunk',
          fileName: 'mf-assets/Widget.js',
        },
        'mf-assets/shared.js': {
          type: 'chunk',
          fileName: 'mf-assets/shared.js',
        },
      } as unknown as Rollup.OutputBundle;
      callHook(
        mainPlugin.generateBundle,
        { environment: { name: 'ssr' } } as unknown as Rollup.PluginContext,
        {} as Rollup.NormalizedOutputOptions,
        outputBundle,
        true
      );

      return outputBundle;
    }

    it('publishes the SSR entry graph without exposing unrelated server files', () => {
      const root = createTempProject({
        'dist/ssr/remoteEntry.ssr.js': 'ssr entry',
        'dist/ssr/mf-assets/exposes-map.js': 'exposes map',
        'dist/ssr/mf-assets/ssr-only.js': 'ssr asset',
        'dist/ssr/mf-assets/Widget.js': 'exposed widget',
        'dist/ssr/mf-assets/shared.js': 'ssr shared',
        'dist/ssr/server-only.js': 'private server code',
        'dist/client/mf-assets/shared.js': 'client shared',
      });
      const ssrDir = path.join(root, 'dist', 'ssr');
      const clientDir = path.join(root, 'dist', 'client');

      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const outputBundle = prepareSsrPublish(mainPlugin, root, clientDir);
      callHook(
        mainPlugin.writeBundle,
        { environment: { name: 'ssr' } } as unknown as Rollup.PluginContext,
        { dir: ssrDir } as Rollup.NormalizedOutputOptions,
        outputBundle
      );

      expect(fs.readFileSync(path.join(clientDir, 'remoteEntry.ssr.js'), 'utf8')).toBe('ssr entry');
      expect(fs.readFileSync(path.join(clientDir, 'mf-assets', 'ssr-only.js'), 'utf8')).toBe(
        'ssr asset'
      );
      expect(fs.readFileSync(path.join(clientDir, 'mf-assets', 'Widget.js'), 'utf8')).toBe(
        'exposed widget'
      );
      expect(fs.readFileSync(path.join(clientDir, 'mf-assets', 'shared.js'), 'utf8')).toBe(
        'client shared'
      );
      expect(fs.existsSync(path.join(clientDir, 'server-only.js'))).toBe(false);
    });

    it('defers SSR graph publication until the client output directory is available', () => {
      const root = createTempProject({
        'dist/ssr/remoteEntry.ssr.js': 'ssr entry',
        'dist/ssr/mf-assets/exposes-map.js': 'exposes map',
        'dist/ssr/mf-assets/ssr-only.js': 'ssr asset',
        'dist/ssr/mf-assets/Widget.js': 'exposed widget',
        'dist/ssr/mf-assets/shared.js': 'ssr shared',
      });
      const ssrDir = path.join(root, 'dist', 'ssr');
      const clientDir = path.join(root, 'dist', 'client');

      const plugins = pluginSSRRemoteEntry(makeOptions());
      const mainPlugin = plugins[1];
      const outputBundle = prepareSsrPublish(mainPlugin, root, clientDir);

      callHook(
        mainPlugin.writeBundle,
        { environment: { name: 'ssr' } } as unknown as Rollup.PluginContext,
        { dir: ssrDir } as Rollup.NormalizedOutputOptions,
        outputBundle
      );
      fs.rmSync(clientDir, { recursive: true, force: true });

      callHook(
        mainPlugin.writeBundle,
        {
          environment: { name: 'client' },
        } as unknown as Rollup.PluginContext,
        { dir: clientDir } as Rollup.NormalizedOutputOptions,
        outputBundle
      );

      expect(fs.readFileSync(path.join(clientDir, 'remoteEntry.ssr.js'), 'utf8')).toBe('ssr entry');
      expect(fs.readFileSync(path.join(clientDir, 'mf-assets', 'Widget.js'), 'utf8')).toBe(
        'exposed widget'
      );
    });
  });
});
