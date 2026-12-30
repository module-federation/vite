import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ResolvedConfig,
  MinimalPluginContextWithoutEnvironment,
  ConfigPluginContext,
  ConfigEnv,
  UserConfig,
  ViteDevServer,
  Rollup,
} from 'vite';
import { createTempProject } from '../../utils/__tests__/tempProject';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import { callHook } from '../../utils/__tests__/viteHookHelpers';

const hasPackageDependency = vi.hoisted(() => vi.fn(() => false));
const networkInterfaces = vi.hoisted(() => vi.fn());
const consumeTypesAPI = vi.hoisted(() => vi.fn());
const devWorker = vi.hoisted(() => ({
  connect: vi.fn(),
  process: { send: vi.fn() },
  terminate: vi.fn(),
  id: 'test-worker',
}));

vi.mock('../../utils/packageUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/packageUtils')>();
  return {
    ...actual,
    hasPackageDependency,
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mockedOs = { ...actual, networkInterfaces };
  return { ...mockedOs, default: mockedOs };
});

vi.mock('@module-federation/dts-plugin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@module-federation/dts-plugin')>()),
  consumeTypesAPI,
}));

vi.mock('@module-federation/dts-plugin/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@module-federation/dts-plugin/core')>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      createRpcWorker: () => devWorker,
    },
  };
});

import {
  createDevDtsAssetMiddleware,
  getDevDtsAssetPaths,
  resolveDtsPluginOptions,
} from '../pluginDts';
import pluginDts from '../pluginDts';

function runConfigResolved(
  plugin: NonNullable<ReturnType<typeof pluginDts>[number]>,
  config: ResolvedConfig
) {
  callHook(plugin.configResolved, {} as MinimalPluginContextWithoutEnvironment, config);
}

function runGenerateBundle(plugin: NonNullable<ReturnType<typeof pluginDts>[number]>) {
  return callHook(
    plugin.generateBundle,
    {} as Rollup.PluginContext,
    {} as Rollup.NormalizedOutputOptions,
    {} as Rollup.OutputBundle,
    false
  );
}

function runConfig(plugin: NonNullable<ReturnType<typeof pluginDts>[number]>, config: UserConfig) {
  callHook(plugin.config, {} as ConfigPluginContext, config, {} as ConfigEnv);
  return config;
}

function createMockResponse() {
  const headers = new Map<string, string>();
  const response = new PassThrough() as PassThrough &
    Partial<ServerResponse> & {
      body: () => string;
      headers: Map<string, string>;
      statusCode: number;
    };
  const chunks: Buffer[] = [];

  response.statusCode = 0;
  response.headers = headers;
  response.setHeader = (name, value) => {
    headers.set(name, String(value));
    return response as unknown as ServerResponse<IncomingMessage>;
  };
  response.on('data', (chunk) => {
    chunks.push(Buffer.from(chunk));
  });
  response.body = () => Buffer.concat(chunks).toString('utf8');

  return response;
}

describe('pluginDts build', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPackageDependency.mockReturnValue(false);
  });

  it('does not throw when dts options are invalid', async () => {
    const normalized = normalizeModuleFederationOptions({
      name: 'test-module',
      shareStrategy: 'loaded-first',
    });
    normalized.dts = {
      displayErrorInTerminal: false,
      consumeTypes: 123,
    } as unknown as typeof normalized.dts;

    const plugins = pluginDts(normalized);
    const buildPlugin = plugins.find((plugin) => plugin.name === 'module-federation-dts-build');
    expect(buildPlugin).toBeTruthy();
    if (!buildPlugin) throw new Error('build plugin missing');

    const config = {
      root: process.cwd(),
      build: { outDir: 'dist' },
    } as ResolvedConfig;

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runConfigResolved(buildPlugin, config);
    await expect(runGenerateBundle(buildPlugin)).resolves.toBeUndefined();
    expect(consoleSpy).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('defaults vue remotes to vue-tsc and API type generation', () => {
    hasPackageDependency.mockReturnValue(true);

    const normalized = normalizeModuleFederationOptions({
      name: 'remote',
      shareStrategy: 'loaded-first',
      exposes: {
        './remote-app': './src/App.vue',
      },
    });

    expect(resolveDtsPluginOptions(true, normalized, '/repo')).toEqual({
      generateTypes: {
        compilerInstance: 'vue-tsc',
        generateAPITypes: true,
      },
    });
  });

  it('serves dev dts assets from stable public paths', async () => {
    const root = createTempProject({
      'dist/.dev-server.d.ts': 'export type RemoteKeys = never;\n',
    });

    const middleware = createDevDtsAssetMiddleware(
      getDevDtsAssetPaths({
        root,
        outputDir: 'dist',
        publicTypesFolder: '@mf-types',
        base: '/foo/',
      })
    );

    const req = {
      method: 'GET',
      url: '/foo/@mf-types.d.ts',
    } as IncomingMessage;
    const res = createMockResponse();
    const finished = new Promise((resolve) => res.on('finish', resolve));
    const next = vi.fn();

    middleware(req, res as unknown as ServerResponse, next);
    await finished;

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/typescript');
    expect(res.body()).toContain('RemoteKeys');
  });

  it('serves dev dts assets under the path of a URL base', () => {
    const paths = getDevDtsAssetPaths({
      root: '/project',
      outputDir: 'dist',
      publicTypesFolder: '@mf-types',
      base: 'https://cdn.example.com/foo/',
    });

    expect(paths.apiRequestPath).toBe('/foo/@mf-types.d.ts');
    expect(paths.zipRequestPath).toBe('/foo/@mf-types.zip');
  });

  it('returns 404 for missing public dev dts assets instead of falling through', () => {
    const root = createTempProject();
    const middleware = createDevDtsAssetMiddleware(
      getDevDtsAssetPaths({
        root,
        outputDir: 'dist',
        publicTypesFolder: '@mf-types',
        base: '/',
      })
    );

    const req = {
      method: 'GET',
      url: '/@mf-types.zip',
    } as IncomingMessage;
    const res = createMockResponse();
    const next = vi.fn();

    middleware(req, res as unknown as ServerResponse, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
  });
});

describe('pluginDts dev FEDERATION_IPV4', () => {
  const originalFederationIpv4 = process.env['FEDERATION_IPV4'];

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['FEDERATION_IPV4'];
  });

  afterEach(() => {
    if (originalFederationIpv4 === undefined) {
      delete process.env['FEDERATION_IPV4'];
    } else {
      process.env['FEDERATION_IPV4'] = originalFederationIpv4;
    }
  });

  function getDevPlugin() {
    const normalized = normalizeModuleFederationOptions({
      name: 'test-module',
      shareStrategy: 'loaded-first',
    });
    const devPlugin = pluginDts(normalized).find(
      (plugin) => plugin.name === 'module-federation-dts-dev'
    );
    if (!devPlugin) throw new Error('dev plugin missing');
    return devPlugin;
  }

  it('uses the first non-loopback IPv4 address found on the network', () => {
    networkInterfaces.mockReturnValue({
      eth0: [
        {
          address: '192.168.1.42',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '192.168.1.42/24',
        },
      ],
    });

    const config = runConfig(getDevPlugin(), {});

    expect(config.define?.['FEDERATION_IPV4']).toBe(JSON.stringify('192.168.1.42'));
  });

  it('falls back to 127.0.0.1 when no IPv4 interface is found', () => {
    networkInterfaces.mockReturnValue({});

    const config = runConfig(getDevPlugin(), {});

    expect(config.define?.['FEDERATION_IPV4']).toBe(JSON.stringify('127.0.0.1'));
  });

  it('keeps a user-provided define.FEDERATION_IPV4 untouched', () => {
    networkInterfaces.mockReturnValue({
      eth0: [
        {
          address: '192.168.1.42',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '192.168.1.42/24',
        },
      ],
    });

    const config = runConfig(getDevPlugin(), {
      define: { FEDERATION_IPV4: JSON.stringify('10.10.10.10') },
    });

    expect(config.define?.['FEDERATION_IPV4']).toBe(JSON.stringify('10.10.10.10'));
    expect(networkInterfaces).not.toHaveBeenCalled();
  });
});

describe('pluginDts dev updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function startDevServer(dts: { generateTypes: boolean; consumeTypes: boolean }) {
    const normalized = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './button': './src/button.ts' },
      dts,
    });
    const devPlugin = pluginDts(normalized).find(
      (plugin) => plugin.name === 'module-federation-dts-dev'
    );
    if (!devPlugin) throw new Error('dev plugin missing');

    runConfig(devPlugin, {});
    runConfigResolved(devPlugin, {
      root: process.cwd(),
      base: '/',
      build: { outDir: 'dist' },
    } as ResolvedConfig);

    const watcher = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) });
    callHook(
      devPlugin.configureServer,
      {} as MinimalPluginContextWithoutEnvironment,
      {
        watcher,
        middlewares: { use: vi.fn() },
      } as unknown as ViteDevServer
    );
    return watcher;
  }

  it('starts no worker when the server closes while it fetches types', async () => {
    const watcher = startDevServer({ generateTypes: true, consumeTypes: true });
    await watcher.close();
    const [, resolveTypes] = consumeTypesAPI.mock.lastCall!;
    resolveTypes({});
    await vi.runAllTimersAsync();
    expect(devWorker.connect).not.toHaveBeenCalled();
  });

  it('logs why the worker cannot generate types', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('Can not get effective rootDir');
    devWorker.connect.mockRejectedValueOnce(error);

    startDevServer({ generateTypes: true, consumeTypes: false });
    await vi.runAllTimersAsync();

    expect(logError).toHaveBeenCalledWith(expect.anything(), error);
  });

  it('logs nothing when the server closes while the worker generates types', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    devWorker.connect.mockReturnValueOnce(
      new Promise((_, reject) => {
        devWorker.terminate.mockImplementationOnce(() => reject(new Error('Process 1 exited')));
      })
    );

    const watcher = startDevServer({ generateTypes: true, consumeTypes: false });
    await watcher.close();
    await vi.runAllTimersAsync();

    expect(devWorker.terminate).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  it('debounces watcher events and clears the pending update on close', async () => {
    const watcher = startDevServer({ generateTypes: true, consumeTypes: false });

    watcher.emit('change', 'one.ts');
    watcher.emit('add', 'two.ts');
    watcher.emit('unlink', 'three.ts');
    vi.advanceTimersByTime(299);
    expect(devWorker.process.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(devWorker.process.send).toHaveBeenCalledTimes(1);

    watcher.emit('change', 'four.ts');
    await watcher.close();
    vi.advanceTimersByTime(300);
    expect(devWorker.process.send).toHaveBeenCalledTimes(1);
    expect(devWorker.terminate).toHaveBeenCalledTimes(1);
  });
});
