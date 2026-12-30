import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'http';
import type { HtmlTagDescriptor, MinimalPluginContextWithoutEnvironment } from 'vite';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import pluginDevRemoteHmr, { shouldIgnoreFile } from '../pluginDevRemoteHmr';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import { callHook } from '../../utils/__tests__/viteHookHelpers';

const REACT_EXAMPLE_ROOT = path.join(process.cwd(), 'examples/vite-vite/vite-remote');
const { mfWarn } = vi.hoisted(() => ({
  mfWarn: vi.fn(),
}));

vi.mock('../../utils/logger', () => ({
  mfWarn,
}));

type WatcherEvent = 'change' | 'add' | 'unlink';

type Middleware = (
  req: IncomingMessage,
  res: ServerResponse<IncomingMessage>,
  next: () => void
) => void;

type MockServer = {
  config: {
    base: string;
    root: string;
    webSocketToken: string;
    plugins: Array<{ name: string }>;
    server: {
      host: string;
      port: number;
      https: boolean;
      hmr:
        | undefined
        | {
            host?: string;
            clientPort?: number;
            path?: string;
          };
    };
  };
  middlewares: {
    use: ReturnType<typeof vi.fn<(handler: Middleware) => void>>;
  };
  watcher: {
    on: ReturnType<typeof vi.fn<(event: WatcherEvent, handler: (file: string) => void) => void>>;
    off: ReturnType<typeof vi.fn<(event: WatcherEvent, handler: (file: string) => void) => void>>;
    close: () => Promise<void>;
  };
  ws: {
    send: ReturnType<typeof vi.fn>;
  };
};

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

function runConfigResolved(
  plugin: ReturnType<typeof pluginDevRemoteHmr>,
  server: MockServer
): void {
  // Vite invokes `configResolved` before any other hook; the plugin now caches
  // adapter/strategy state there, so tests must mirror that ordering.
  callHook(
    plugin.configResolved,
    {} as MinimalPluginContextWithoutEnvironment,
    server.config as unknown as import('vite').ResolvedConfig
  );
}

function runConfigureServer(
  plugin: ReturnType<typeof pluginDevRemoteHmr>,
  server: MockServer
): void {
  runConfigResolved(plugin, server);
  callHook(
    plugin.configureServer,
    {} as MinimalPluginContextWithoutEnvironment,
    server as unknown as import('vite').ViteDevServer
  );
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static CLOSING = 2;
  static CLOSED = 3;

  readonly CLOSING = MockWebSocket.CLOSING;
  readonly CLOSED = MockWebSocket.CLOSED;
  readonly close = vi.fn(() => {
    this.readyState = this.CLOSED;
  });

  readyState = 1;
  onmessage?: (event: { data: unknown }) => void;
  onopen?: () => void;
  onerror?: (error: unknown) => void;
  onclose?: () => void;

  constructor(
    readonly url: string,
    readonly protocol: string
  ) {
    MockWebSocket.instances.push(this);
  }
}

function createServer(overrides: DeepPartial<MockServer> = {}) {
  const watcherHandlers = new Map<WatcherEvent, Set<(file: string) => void>>();
  const middlewares: Middleware[] = [];

  const server: MockServer = {
    config: {
      base: overrides.config?.base ?? '/',
      root: overrides.config?.root ?? process.cwd(),
      webSocketToken: overrides.config?.webSocketToken ?? 'dev-token',
      plugins:
        overrides.config?.plugins?.filter((plugin): plugin is { name: string } => !!plugin?.name) ??
        [],
      server: {
        host: overrides.config?.server?.host ?? 'localhost',
        port: overrides.config?.server?.port ?? 5173,
        https: overrides.config?.server?.https ?? false,
        hmr:
          overrides.config?.server?.hmr === undefined
            ? undefined
            : {
                host: overrides.config.server.hmr.host,
                clientPort: overrides.config.server.hmr.clientPort,
                path: overrides.config.server.hmr.path,
              },
      },
    },
    middlewares: {
      use: vi.fn((handler: Middleware) => {
        middlewares.push(handler);
      }),
    },
    watcher: {
      on: vi.fn((event: WatcherEvent, handler: (file: string) => void) => {
        const handlers = watcherHandlers.get(event) || new Set();
        handlers.add(handler);
        watcherHandlers.set(event, handlers);
      }),
      off: vi.fn((event: WatcherEvent, handler: (file: string) => void) => {
        watcherHandlers.get(event)?.delete(handler);
      }),
      close: async () => {},
    },
    ws: {
      send: vi.fn(),
    },
  };

  return {
    server,
    middlewares,
    emit(event: WatcherEvent, file: string) {
      watcherHandlers.get(event)?.forEach((handler) => handler(file));
    },
    close() {
      void server.watcher.close();
    },
  };
}

describe('pluginDevRemoteHmr', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
  });

  it('identifies generated and dependency files that should not trigger remote HMR', () => {
    const options = normalizeModuleFederationOptions({
      name: 'remote-app',
      exposes: {},
      remotes: {},
      virtualModuleDir: '__mf__virtual',
    });

    expect(shouldIgnoreFile('/repo/node_modules/react/index.js', options)).toBe(true);
    expect(shouldIgnoreFile('/repo/src/__mf__virtual/loadShare.js', options)).toBe(true);
    expect(shouldIgnoreFile('/repo/.vite/deps/react.js', options)).toBe(true);
    expect(shouldIgnoreFile('/repo/dist/mf-manifest.json', options)).toBe(true);
    expect(shouldIgnoreFile('/repo/src/Button.tsx', options)).toBe(false);
  });

  it('serves remote metadata and broadcasts non-ignored file changes', () => {
    const { server, middlewares, emit, close } = createServer({
      config: {
        base: 'https://remote.example/app/',
        webSocketToken: 'token-123',
        server: {
          host: '0.0.0.0',
          port: 4173,
          https: true,
          hmr: {
            host: 'hmr.example',
            clientPort: 24678,
            path: '/hmr',
          },
        },
      },
    });

    const plugin = pluginDevRemoteHmr(
      normalizeModuleFederationOptions({
        name: 'remote-app',
        dev: { remoteHmr: true },
        exposes: { './Button': { import: './src/Button.tsx' } },
        remotes: {},
        virtualModuleDir: '__mf__virtual',
      })
    );

    runConfigureServer(plugin, server);

    expect(middlewares).toHaveLength(1);

    const res = {
      setHeader: vi.fn(),
      end: vi.fn(),
    };
    const next = vi.fn();
    middlewares[0](
      { url: '/app/__mf_hmr?x=1' } as IncomingMessage,
      res as unknown as ServerResponse<IncomingMessage>,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');
    expect(res.setHeader).toHaveBeenCalledWith('Access-Control-Allow-Origin', '*');
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      remote: 'remote-app',
      event: 'mf:remote-update',
      wsUrl: 'wss://hmr.example:24678/app/hmr?token=token-123',
    });

    emit('change', '/src/Button.tsx');
    emit('change', '/node_modules/react/index.js');
    emit('add', '/src/other.tsx');
    emit('unlink', '/src/__mf__virtual/chunk.js');

    expect(server.ws.send).toHaveBeenCalledTimes(2);
    expect(server.ws.send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'custom',
        event: 'mf:remote-update',
        data: expect.objectContaining({ remote: 'remote-app', file: '/src/Button.tsx' }),
      })
    );

    close();
    expect(server.watcher.off).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['', 'ws://localhost:4173/?token=dev-token'],
    ['::', 'ws://localhost:4173/?token=dev-token'],
    ['::1', 'ws://[::1]:4173/?token=dev-token'],
  ] as const)('advertises a valid HMR WebSocket URL when server.host is %s', (host, wsUrl) => {
    const { server, middlewares } = createServer({
      config: {
        server: {
          host,
          port: 4173,
        },
      },
    });

    const plugin = pluginDevRemoteHmr(
      normalizeModuleFederationOptions({
        name: 'remote-app',
        dev: { remoteHmr: true },
        exposes: { './Button': { import: './src/Button.tsx' } },
        remotes: {},
        virtualModuleDir: '__mf__virtual',
      })
    );

    runConfigureServer(plugin, server);

    const res = {
      setHeader: vi.fn(),
      end: vi.fn(),
    };
    middlewares[0](
      { url: '/__mf_hmr' } as IncomingMessage,
      res as unknown as ServerResponse<IncomingMessage>,
      vi.fn()
    );

    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      remote: 'remote-app',
      event: 'mf:remote-update',
      wsUrl,
    });
  });

  describe('react-refresh proxy middleware', () => {
    function makeRemotePlugin(opts: {
      exposes?: Record<string, string | { import: string }>;
      remoteHmr?: boolean;
    }) {
      return pluginDevRemoteHmr(
        normalizeModuleFederationOptions({
          name: 'test-app',
          dev: opts.remoteHmr ? { remoteHmr: true } : undefined,
          exposes: opts.exposes ?? {},
          remotes: {},
          virtualModuleDir: '__mf__virtual',
        })
      );
    }

    function createReactRemoteServer() {
      return createServer({
        config: {
          root: REACT_EXAMPLE_ROOT,
          plugins: [{ name: 'vite:react-refresh' }],
        },
      });
    }

    it('should intercept /@react-refresh on remote dev servers', () => {
      const { server, middlewares } = createReactRemoteServer();
      const plugin = makeRemotePlugin({
        exposes: { './Foo': { import: './src/Foo.tsx' } },
        remoteHmr: true,
      });
      runConfigureServer(plugin, server);

      const res = { setHeader: vi.fn(), end: vi.fn() };
      const next = vi.fn();
      middlewares[0](
        { url: '/@react-refresh' } as IncomingMessage,
        res as unknown as ServerResponse<IncomingMessage>,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Type',
        'application/javascript; charset=utf-8'
      );
      expect(res.setHeader).toHaveBeenCalledWith('Access-Control-Allow-Origin', '*');
      expect(res.end).toHaveBeenCalledWith(expect.stringContaining('window.location.origin'));
      expect(res.end).toHaveBeenCalledWith(expect.stringContaining('/@mf-react-refresh-local'));
    });

    it('should serve local react-refresh runtime for standalone remotes', () => {
      const { server, middlewares } = createReactRemoteServer();
      const plugin = makeRemotePlugin({
        exposes: { './Foo': { import: './src/Foo.tsx' } },
        remoteHmr: true,
      });
      runConfigureServer(plugin, server);

      const res = { setHeader: vi.fn(), end: vi.fn() };
      const next = vi.fn();
      middlewares[0](
        { url: '/@mf-react-refresh-local' } as IncomingMessage,
        res as unknown as ServerResponse<IncomingMessage>,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Type',
        'application/javascript; charset=utf-8'
      );
      expect(res.setHeader).toHaveBeenCalledWith('Access-Control-Allow-Origin', '*');
      expect(res.end).toHaveBeenCalledWith(expect.stringContaining('injectIntoGlobalHook'));
    });

    it('should pass through non-/@react-refresh requests', () => {
      const { server, middlewares } = createReactRemoteServer();
      const plugin = makeRemotePlugin({
        exposes: { './Foo': { import: './src/Foo.tsx' } },
        remoteHmr: true,
      });
      runConfigureServer(plugin, server);

      const res = { setHeader: vi.fn(), end: vi.fn() };
      const next = vi.fn();
      middlewares[0](
        { url: '/some-other-path' } as IncomingMessage,
        res as unknown as ServerResponse<IncomingMessage>,
        next
      );

      expect(next).toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    });

    it('should strip query strings when matching /@react-refresh', () => {
      const { server, middlewares } = createReactRemoteServer();
      const plugin = makeRemotePlugin({
        exposes: { './Foo': { import: './src/Foo.tsx' } },
        remoteHmr: true,
      });
      runConfigureServer(plugin, server);

      const res = { setHeader: vi.fn(), end: vi.fn() };
      const next = vi.fn();
      middlewares[0](
        { url: '/@react-refresh?v=123' } as IncomingMessage,
        res as unknown as ServerResponse<IncomingMessage>,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledWith(expect.stringContaining('window.location.origin'));
    });

    it('should not intercept /@react-refresh when not a remote', () => {
      const { server, middlewares } = createServer();
      const plugin = makeRemotePlugin({
        exposes: {},
        remoteHmr: true,
      });
      runConfigureServer(plugin, server);

      expect(middlewares).toHaveLength(0);
    });

    it('should not install /@react-refresh middleware when only Vue plugin is present', () => {
      const { server, middlewares } = createServer({
        config: { plugins: [{ name: 'vite:vue' }] },
      });
      const plugin = pluginDevRemoteHmr(
        normalizeModuleFederationOptions({
          name: 'remote-app',
          dev: { remoteHmr: true },
          exposes: { './Button': { import: './src/Button.vue' } },
          remotes: {},
          shared: { vue: { singleton: true } },
          virtualModuleDir: '__mf__virtual',
        })
      );
      runConfigureServer(plugin, server);

      // Only the __mf_hmr metadata middleware is installed, no react-refresh proxy.
      expect(middlewares).toHaveLength(1);
    });
  });

  it('connects host to remote hmr websocket and triggers full reload', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        event: 'mf:remote-update',
        wsUrl: 'ws://remote.example:4174/app?token=abc',
      }),
    }));

    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

    const { server, close } = createServer({
      config: {
        base: '/',
        webSocketToken: 'host-token',
        server: {
          host: '127.0.0.1',
          port: 5173,
          https: false,
          hmr: undefined,
        },
      },
    });

    const options = normalizeModuleFederationOptions({
      name: 'host-app',
      dev: { remoteHmr: true },
      exposes: {},
      remotes: {
        remoteApp: 'remoteApp@http://remote.example/assets/remoteEntry.js?x=1#hash',
        // Runs in another host, so this one has to connect to it.
        otherHostApp: 'otherHostApp@http://other.example/__mf_remote__/app/remoteEntry.js',
        localApp: 'localApp@http://local.example/remoteEntry.js',
      },
      virtualModuleDir: '__mf__virtual',
    });
    options.remotes.localApp.isLocal = true;
    const plugin = pluginDevRemoteHmr(options);

    runConfigureServer(plugin, server);

    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('http://remote.example/assets/__mf_hmr')
    );
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(fetchMock).toHaveBeenCalledWith('http://other.example/__mf_remote__/app/__mf_hmr');
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('local.example'));

    const socket = MockWebSocket.instances[0];
    expect(socket.url).toBe('ws://remote.example:4174/app?token=abc');
    expect(socket.protocol).toBe('vite-hmr');

    socket.onmessage?.({
      data: JSON.stringify({
        type: 'custom',
        event: 'mf:remote-update',
        data: { file: '/src/Button.tsx' },
      }),
    });

    expect(server.ws.send).toHaveBeenCalledWith({ type: 'full-reload' });

    close();
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an error', new Response('Not Found', { status: 404 })],
    ['a page', new Response('<html></html>')],
  ])('warns once about a remote without HMR that answers with %s', async (_answer, response) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const fetchMock = vi.fn(async () => response.clone());
    vi.stubGlobal('fetch', fetchMock);
    const { server, close } = createServer();

    runConfigureServer(
      pluginDevRemoteHmr(
        normalizeModuleFederationOptions({
          name: 'host-app',
          dev: { remoteHmr: true },
          exposes: {},
          remotes: { remoteApp: 'remoteApp@http://remote.example/remoteEntry.js' },
        })
      ),
      server
    );
    await vi.advanceTimersByTimeAsync(5000);
    close();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mfWarn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Remote "remoteApp" does not announce its edits')
    );
  });

  it('triggers full reload for host local file changes', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        event: 'mf:remote-update',
        wsUrl: 'ws://remote.example:4174/app?token=abc',
      }),
    }));

    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

    const { server, emit } = createServer();

    const plugin = pluginDevRemoteHmr(
      normalizeModuleFederationOptions({
        name: 'host-app',
        dev: { remoteHmr: true },
        exposes: {},
        remotes: {
          remoteApp: 'remoteApp@http://remote.example/assets/remoteEntry.js',
        },
        virtualModuleDir: '__mf__virtual',
      })
    );

    runConfigureServer(plugin, server);

    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));

    emit('change', '/src/components/Counter.vue');
    emit('change', '/node_modules/vue/index.js');
    emit('change', '/src/__mf__virtual/chunk.js');

    expect(server.ws.send).toHaveBeenCalledWith({ type: 'full-reload' });
    expect(server.ws.send).toHaveBeenCalledTimes(1);
  });

  it('should ignore .mf output directory files', () => {
    const plugin = pluginDevRemoteHmr(
      normalizeModuleFederationOptions({
        name: 'remote-app',
        filename: 'remoteEntry.js',
        exposes: { './Button': './src/Button.tsx' },
        virtualModuleDir: '__mf__virtual',
      })
    );

    const { server, emit } = createServer();
    runConfigureServer(plugin, server);

    emit('change', '/project/.mf/diagnostics/latest.json');
    emit('change', 'C:\\project\\.mf\\diagnostics\\latest.json');

    expect(server.ws.send).not.toHaveBeenCalled();
  });

  it('should ignore mf-manifest.json and mf-stats.json', () => {
    const plugin = pluginDevRemoteHmr(
      normalizeModuleFederationOptions({
        name: 'remote-app',
        filename: 'remoteEntry.js',
        exposes: { './Button': './src/Button.tsx' },
        virtualModuleDir: '__mf__virtual',
      })
    );

    const { server, emit } = createServer();
    runConfigureServer(plugin, server);

    emit('change', '/project/mf-manifest.json');
    emit('change', 'C:\\project\\mf-manifest.json');
    emit('change', '/project/mf-stats.json');
    emit('change', 'C:\\project\\mf-stats.json');

    expect(server.ws.send).not.toHaveBeenCalled();
  });

  describe('remoteHmr strategy', () => {
    const remoteOpts = {
      name: 'remote-app',
      exposes: { './Button': { import: './src/Button.tsx' } },
      remotes: {},
      virtualModuleDir: '__mf__virtual',
    } as const;

    it('broadcasts without reloading the page when React plugin is detected', () => {
      const { server, emit } = createServer({
        config: { plugins: [{ name: 'vite:react-refresh' }] },
      });
      runConfigureServer(
        pluginDevRemoteHmr(
          normalizeModuleFederationOptions({ ...remoteOpts, dev: { remoteHmr: true } })
        ),
        server
      );
      emit('change', '/src/Button.tsx');
      expect(server.ws.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: 'mf:remote-native-update' })
      );
    });

    it('broadcasts when no React plugin is detected', () => {
      const { server, emit } = createServer();
      runConfigureServer(
        pluginDevRemoteHmr(
          normalizeModuleFederationOptions({ ...remoteOpts, dev: { remoteHmr: true } })
        ),
        server
      );
      emit('change', '/src/Button.tsx');
      expect(server.ws.send).toHaveBeenCalled();
    });

    it('explicit full-reload overrides auto-detection', () => {
      const { server, emit } = createServer({
        config: { plugins: [{ name: 'vite:react-refresh' }] },
      });
      runConfigureServer(
        pluginDevRemoteHmr(
          normalizeModuleFederationOptions({
            ...remoteOpts,
            dev: { remoteHmr: 'full-reload' },
          })
        ),
        server
      );
      emit('change', '/src/Button.tsx');
      expect(server.ws.send).toHaveBeenCalled();
    });

    it('broadcasts without reloading the page when Vue plugin is detected', () => {
      const { server, emit } = createServer({
        config: { plugins: [{ name: 'vite:vue' }] },
      });
      runConfigureServer(
        pluginDevRemoteHmr(
          normalizeModuleFederationOptions({
            ...remoteOpts,
            dev: { remoteHmr: true },
          })
        ),
        server
      );
      emit('change', '/src/Button.vue');
      expect(server.ws.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: 'mf:remote-native-update' })
      );
    });

    it('broadcasts without reloading the page when Vue JSX plugin is detected', () => {
      const { server, emit } = createServer({
        config: { plugins: [{ name: 'vite:vue-jsx' }] },
      });
      runConfigureServer(
        pluginDevRemoteHmr(
          normalizeModuleFederationOptions({
            ...remoteOpts,
            dev: { remoteHmr: true },
          })
        ),
        server
      );
      emit('change', '/src/Button.tsx');
      expect(server.ws.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: 'mf:remote-native-update' })
      );
    });
  });

  describe('host HTML injection', () => {
    type TransformIndexHtmlHook = (
      this: unknown,
      html: string,
      ctx: { server?: import('vite').ViteDevServer }
    ) => HtmlTagDescriptor[] | undefined;

    function getHtmlHandler(
      plugin: ReturnType<typeof pluginDevRemoteHmr>,
      server: MockServer
    ): TransformIndexHtmlHook {
      // Plugin caches adapters in configResolved; run it before the html hook
      // so the cache reflects the server's plugin pipeline.
      runConfigResolved(plugin, server);
      const hook = plugin.transformIndexHtml;
      if (!hook || typeof hook !== 'object' || typeof hook.handler !== 'function') {
        throw new Error('expected an object-form transformIndexHtml hook');
      }
      return hook.handler as TransformIndexHtmlHook;
    }

    function makeHostPlugin(opts: { remoteHmr?: boolean | 'full-reload' }) {
      return pluginDevRemoteHmr(
        normalizeModuleFederationOptions({
          name: 'host-app',
          dev: opts.remoteHmr ? { remoteHmr: opts.remoteHmr } : undefined,
          exposes: {},
          remotes: { remoteApp: 'remoteApp@http://remote.example/remoteEntry.js' },
          virtualModuleDir: '__mf__virtual',
        })
      );
    }

    it('injects the federation moduleCache clear script for a host', () => {
      const { server } = createServer();
      const tags = getHtmlHandler(makeHostPlugin({ remoteHmr: true }), server).call(
        null,
        '<html></html>',
        { server: server as unknown as import('vite').ViteDevServer }
      );
      expect(Array.isArray(tags)).toBe(true);
      const cacheClear = tags?.find(
        (t) => typeof t.children === 'string' && t.children.includes('moduleCache')
      );
      expect(cacheClear).toBeDefined();
      expect(cacheClear?.attrs?.type).toBe('module');
      expect(cacheClear?.injectTo).toBe('head');
    });

    it('injects host tags when the bundledDev html hook has no ctx.server', () => {
      const { server } = createServer();
      const plugin = makeHostPlugin({ remoteHmr: true });
      runConfigureServer(plugin, server);
      const tags = getHtmlHandler(plugin, server).call(null, '<html></html>', {});
      expect(
        tags?.some((t) => typeof t.children === 'string' && t.children.includes('moduleCache'))
      ).toBe(true);
    });

    it('injects the Vue HMR runtime guard when vite:vue is in the host pipeline', () => {
      const { server } = createServer({
        config: { plugins: [{ name: 'vite:vue' }] },
      });
      const tags = getHtmlHandler(makeHostPlugin({ remoteHmr: true }), server).call(
        null,
        '<html></html>',
        { server: server as unknown as import('vite').ViteDevServer }
      );
      const guard = tags?.find(
        (t) => typeof t.children === 'string' && t.children.includes('__VUE_HMR_RUNTIME__')
      );
      expect(guard).toBeDefined();
      expect(guard?.injectTo).toBe('head-prepend');
      // Guard must be a plain script: runs before module scripts evaluate.
      expect(guard?.attrs?.type).toBeUndefined();
    });

    it('does not inject the Vue guard when no Vue plugin is present', () => {
      const { server } = createServer({
        config: { plugins: [{ name: 'vite:react-refresh' }] },
      });
      const tags = getHtmlHandler(makeHostPlugin({ remoteHmr: true }), server).call(
        null,
        '<html></html>',
        { server: server as unknown as import('vite').ViteDevServer }
      );
      const guard = tags?.find(
        (t) => typeof t.children === 'string' && t.children.includes('__VUE_HMR_RUNTIME__')
      );
      expect(guard).toBeUndefined();
    });

    it('skips injection when remoteHmr is disabled', () => {
      const { server } = createServer();
      const result = getHtmlHandler(makeHostPlugin({}), server).call(null, '<html></html>', {
        server: server as unknown as import('vite').ViteDevServer,
      });
      expect(result).toBeUndefined();
    });

    it('skips injection when current process is not a host', () => {
      const { server } = createServer();
      const remotePlugin = pluginDevRemoteHmr(
        normalizeModuleFederationOptions({
          name: 'remote-app',
          dev: { remoteHmr: true },
          exposes: { './Button': { import: './src/Button.vue' } },
          remotes: {},
          virtualModuleDir: '__mf__virtual',
        })
      );
      const result = getHtmlHandler(remotePlugin, server).call(null, '<html></html>', {
        server: server as unknown as import('vite').ViteDevServer,
      });
      expect(result).toBeUndefined();
    });
  });
});

describe('pluginDevRemoteHmr reconnect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    MockWebSocket.instances = [];
  });

  // Relays from earlier tests stay alive and retry through the stubbed fetch, so this
  // test answers only its own remote's endpoint and counts only its own sockets.
  const RECONNECT_WS_URL = 'ws://reconnect.example:4174/app?token=abc';
  const ownSockets = () => MockWebSocket.instances.filter((ws) => ws.url === RECONNECT_WS_URL);

  it('keeps reconnecting after more closes than the retry cap when each socket opened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url !== 'http://reconnect.example/assets/__mf_hmr') throw new Error('unrelated');
          return {
            ok: true,
            json: async () => ({ event: 'mf:remote-update', wsUrl: RECONNECT_WS_URL }),
          };
        })
      );
      vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

      const { server, close } = createServer();
      const plugin = pluginDevRemoteHmr(
        normalizeModuleFederationOptions({
          name: 'host-app',
          dev: { remoteHmr: true },
          exposes: {},
          remotes: { remoteApp: 'remoteApp@http://reconnect.example/assets/remoteEntry.js' },
          virtualModuleDir: '__mf__virtual',
        })
      );
      runConfigureServer(plugin, server);
      await vi.waitFor(() => expect(ownSockets()).toHaveLength(1));

      // Each cycle is a healthy connection that later drops, so none of them is a failed attempt.
      for (let cycle = 1; cycle <= 11; cycle++) {
        const socket = ownSockets()[cycle - 1];
        socket.onopen?.();
        socket.onclose?.();
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(ownSockets()).toHaveLength(cycle + 1));
      }

      close();
    } finally {
      vi.useRealTimers();
    }
  });
});
