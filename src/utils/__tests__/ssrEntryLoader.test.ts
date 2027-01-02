/**
 * ssrEntryLoader tests.
 *
 * ssrEntryLoader has module-level caches (ssrEntryCache, manifestFetchCache, tempFileCache).
 * We use vi.resetModules() + dynamic import in each test to get a fresh
 * module instance with empty caches.
 */
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SSR_ENTRY_LOADER_STATE_KEY } from '../ssrEntryLoader';

// The loader keeps its state on globalThis so separately bundled copies share
// it; a fresh module instance therefore also needs that state dropped.
function resetSharedLoaderState(): void {
  delete (globalThis as Record<symbol, unknown>)[SSR_ENTRY_LOADER_STATE_KEY];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type FetchEntry = {
  ok: boolean;
  status?: number;
  statusText?: string;
  text?: string;
  json?: unknown;
  headers?: Record<string, string>;
};

function makeFetchMock(responses: Record<string, FetchEntry>) {
  return vi.fn(async (url: string, _options?: { method?: string; signal?: AbortSignal }) => {
    const entry = responses[url] ?? { ok: false };
    return {
      ok: entry.ok,
      status: entry.status ?? (entry.ok ? 200 : 404),
      statusText: entry.statusText ?? (entry.ok ? 'OK' : 'Not Found'),
      text: async () => entry.text ?? (entry.json !== undefined ? JSON.stringify(entry.json) : ''),
      json: async () => entry.json ?? {},
      headers: {
        get: (h: string) => entry.headers?.[h.toLowerCase()] ?? entry.headers?.[h] ?? null,
      },
    };
  });
}

function expectFetchCalled(fetch: ReturnType<typeof vi.fn>, url: string): void {
  expect(fetch.mock.calls.some(([requestUrl]) => requestUrl === url)).toBe(true);
}

function expectFetchNotCalled(fetch: ReturnType<typeof vi.fn>, url: string): void {
  expect(fetch.mock.calls.some(([requestUrl]) => requestUrl === url)).toBe(false);
}

async function freshLoaderModule() {
  vi.resetModules();
  resetSharedLoaderState();
  vi.mock('path', () => ({
    default: {
      join: (...p: string[]) => p.join('/'),
      dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
    },
    join: (...p: string[]) => p.join('/'),
    dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
  }));
  vi.mock('fs', () => {
    const fs = {
      mkdirSync: vi.fn(),
      writeFileSync: vi.fn(),
      rmSync: vi.fn(),
      existsSync: vi.fn(),
      readFileSync: vi.fn(),
    };
    return { default: fs, ...fs };
  });
  vi.mock('crypto', () => {
    const hash = { update: vi.fn().mockReturnThis(), digest: vi.fn(() => 'abc123def456789') };
    return { default: { createHash: vi.fn(() => hash) }, createHash: vi.fn(() => hash) };
  });
  vi.mock('module', () => ({
    default: { createRequire: vi.fn() },
    createRequire: vi.fn(),
  }));
  return await import('../ssrEntryLoader');
}

async function freshLoader() {
  const { default: factory } = await freshLoaderModule();
  return factory;
}

beforeEach(() => {
  runnerFiles.clear();
  delete (globalThis as Record<string, unknown>).window;
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin factory', () => {
  it('is the default export and is a function', async () => {
    const factory = await freshLoader();
    expect(typeof factory).toBe('function');
  });

  it('returns a plugin with name and loadEntry hook', async () => {
    const factory = await freshLoader();
    const plugin = factory();
    expect(plugin.name).toBe('mf-vite:ssr-entry-loader');
    expect(typeof plugin.loadEntry).toBe('function');
  });
});

describe('ssrEntryLoaderPlugin — vm fallback', () => {
  it('warns once and falls back to temp-file when vm modules are unavailable', async () => {
    vi.doMock('../ssrVmStrategy', () => ({
      isVmStrategyAvailable: vi.fn(async () => false),
      loadViaVmStrategy: vi.fn(),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { default: factory } = await freshLoaderModule();
      const fsMock = await import('fs');
      const fetch = makeFetchMock({
        'http://localhost:5001/mf-manifest.json': {
          ok: true,
          json: {
            metaData: {
              ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
            },
          },
        },
        'http://localhost:5001/remoteEntry.ssr.js': {
          ok: true,
          headers: { 'content-type': 'application/javascript' },
          text: 'export async function init() {} export async function get() {}',
        },
      });
      global.fetch = fetch as unknown as typeof globalThis.fetch;
      const plugin = factory({ strategy: 'vm' });
      const remote = {
        remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
      };

      const first = await plugin.loadEntry!(remote);
      const second = await plugin.loadEntry!(remote);

      expect(first).toBeUndefined();
      expect(second).toBeUndefined();
      expect(fsMock.writeFileSync).toHaveBeenCalled();
      // fs is mocked, so the temp-file import fails too and reports its own fallback.
      const unavailable = warn.mock.calls.filter(([message]) =>
        String(message).includes('requires vm.SourceTextModule')
      );
      expect(unavailable).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('falling back'));
    } finally {
      warn.mockRestore();
      vi.doUnmock('../ssrVmStrategy');
    }
  });

  it('reports the vm failure before falling back to temp-file', async () => {
    const vmFailure = new TypeError('vm evaluation failed');
    vi.doMock('../ssrVmStrategy', () => ({
      isVmStrategyAvailable: vi.fn(async () => true),
      loadViaVmStrategy: vi.fn(async () => {
        throw vmFailure;
      }),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { default: factory } = await freshLoaderModule();
      global.fetch = makeFetchMock({
        'http://localhost:5001/remoteEntry.ssr.js': {
          ok: true,
          headers: { 'content-type': 'application/javascript' },
          text: 'export async function init() {} export async function get() {}',
        },
      }) as unknown as typeof globalThis.fetch;

      await factory({ strategy: 'vm' }).loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.ssr.js' },
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'strategy "vm" failed to load http://localhost:5001/remoteEntry.ssr.js; falling back to the temp-file strategy'
        ),
        vmFailure
      );
    } finally {
      warn.mockRestore();
      vi.doUnmock('../ssrVmStrategy');
    }
  });
});

// ---------------------------------------------------------------------------
// Browser guard
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — browser guard', () => {
  it('still intercepts on Node when a DOM shim defines window', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expectFetchCalled(fetch, 'http://localhost:5001/mf-manifest.json');
    delete (globalThis as Record<string, unknown>).window;
  });
});

// ---------------------------------------------------------------------------
// Manifest URL derivation
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — manifest URL derivation', () => {
  it.each(['?rev=1.2', '?next=/release/1.2#page/detail', '#route/card', '?next=/foo.ssr.js'])(
    'derives sibling URLs from the pathname when the entry ends with %s',
    async (suffix) => {
      const fetch = makeFetchMock({});
      global.fetch = fetch as unknown as typeof globalThis.fetch;
      const plugin = (await freshLoader())();
      const base = 'http://localhost:5001/shop/';
      await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: base + 'catalog.js' + suffix } });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        base + '__mf_server__/catalog.ssr.js',
        base + 'mf-manifest.json',
        base + 'catalog.ssr.js',
        base + '__mf_ssr__/catalog.ssr.js',
      ]);
    }
  );

  it('replaces the entry filename with mf-manifest.json', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expectFetchCalled(fetch, 'http://localhost:5001/mf-manifest.json');
  });
});

// ---------------------------------------------------------------------------
// URL convention fallback
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — URL convention fallback', () => {
  it('prefers the /__mf_server__/ SSR entry when available', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js',
    ]);
  });

  it('tries the .ssr.js convention when /__mf_server__/ is absent', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js',
      'http://localhost:5001/remoteEntry.ssr.js',
    ]);
  });

  it('falls back to the dev SSR middleware when root .ssr.js is HTML', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'text/html' },
      },
      'http://localhost:5001/__mf_ssr__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js',
      'http://localhost:5001/remoteEntry.ssr.js',
      'http://localhost:5001/__mf_ssr__/remoteEntry.ssr.js',
    ]);
  });

  it('rejects HTML fallback responses', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'text/html' },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const result = await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(result).toBeUndefined();
  });

  it('returns undefined when no SSR entry is discoverable', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const result = await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Manifest-as-entry (.json remote entry URL)
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — manifest-as-entry', () => {
  it('loads an already-resolved SSR entry URL directly', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.ssr.js' },
    });
    expectFetchCalled(fetch, 'http://localhost:5001/remoteEntry.ssr.js');
    expectFetchNotCalled(fetch, 'http://localhost:5001/mf-manifest.json');
  });

  it('fetches the manifest URL directly when entry is mf-manifest.json', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/mf-manifest.json' },
    });
    expectFetchCalled(fetch, 'http://localhost:5001/mf-manifest.json');
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).not.toContain(
      'http://localhost:5001/__mf_server__/mf-manifest.ssr.js'
    );
  });

  it('resolves ssrRemoteEntry from manifest-as-entry without probing mf-manifest.ssr.js', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/mf-manifest.json' },
    });
    const getCall = fetch.mock.calls.find(
      (c) => c[0] === 'http://localhost:5001/remoteEntry.ssr.js' && !c[1]?.method
    );
    expect(getCall).toBeDefined();
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).not.toContain(
      'http://localhost:5001/__mf_server__/mf-manifest.ssr.js'
    );
  });

  it('falls back to __mf_server__ using remoteEntry.name when manifest lacks ssrRemoteEntry', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { remoteEntry: { name: 'remoteEntry.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/mf-manifest.json' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js',
    ]);
  });

  it('uses manifest ssrRemoteEntry directly instead of probing fallbacks first', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            remoteEntry: { name: 'remoteEntry.js', path: '', type: 'module' },
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
          },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/mf-manifest.json' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([]);
    expectFetchCalled(fetch, 'http://localhost:5001/remoteEntry.ssr.js');
  });

  it('falls back to convention using remoteEntry.name when __mf_server__ is absent', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { remoteEntry: { name: 'remoteEntry.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/mf-manifest.json' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js',
      'http://localhost:5001/remoteEntry.ssr.js',
    ]);
  });

  it('respects remoteEntry.path when falling back from manifest metadata', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/assets/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { remoteEntry: { name: 'remoteEntry.js', path: 'chunks/', type: 'module' } },
        },
      },
      'http://localhost:5001/assets/chunks/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/assets/chunks/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/assets/mf-manifest.json' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/assets/chunks/__mf_server__/remoteEntry.ssr.js',
      'http://localhost:5001/assets/chunks/remoteEntry.ssr.js',
    ]);
  });

  it('caches SSR resolution per remote entry URL', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const plugin = factory();
    const entry = 'http://localhost:5001/mf-manifest.json';

    await plugin.loadEntry!({ remoteInfo: { name: 'manifest', entry } });
    await plugin.loadEntry!({ remoteInfo: { name: 'manifest', entry } });

    const manifestGets = fetch.mock.calls.filter(
      (c) => c[0] === 'http://localhost:5001/mf-manifest.json' && !c[1]?.method
    );
    expect(manifestGets).toHaveLength(1);
  });

  it('aborts stalled requests and retries them instead of caching the timeout', async () => {
    const manifestUrl = 'http://localhost:5001/mf-manifest.json';
    let manifestAttempts = 0;
    const fetch = vi.fn(
      async (url: string, options?: { method?: string; signal?: AbortSignal }) => {
        if (url === manifestUrl) {
          manifestAttempts++;
          if (manifestAttempts === 1) {
            return new Promise<never>((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
                once: true,
              });
            });
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              metaData: {
                ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
              },
            }),
            text: async () =>
              JSON.stringify({
                metaData: {
                  ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
                },
              }),
            headers: { get: (_header: string): string | null => 'application/json' },
          };
        }

        const isEntry = url === 'http://localhost:5001/remoteEntry.ssr.js' && !options?.method;
        return {
          ok: isEntry,
          status: isEntry ? 200 : 404,
          statusText: isEntry ? 'OK' : 'Not Found',
          json: async () => ({}),
          text: async () =>
            isEntry ? 'export async function init() {} export async function get() {}' : '',
          headers: {
            get: (_header: string): string | null => (isEntry ? 'application/javascript' : null),
          },
        };
      }
    );
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const plugin = factory({ fetchTimeoutMs: 5 });
    const remoteInfo = { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' };

    await plugin.loadEntry!({ remoteInfo });
    await plugin.loadEntry!({ remoteInfo });

    expect(manifestAttempts).toBe(2);
    const firstManifestRequest = fetch.mock.calls.find(([url]) => url === manifestUrl);
    expect(firstManifestRequest?.[1]?.signal?.aborted).toBe(true);
  });

  it('does not share in-flight caches between different fetch timeouts', async () => {
    const manifestUrl = 'http://localhost:5001/mf-manifest.json';
    let manifestAttempts = 0;
    const fetch = vi.fn(
      async (url: string, options?: { method?: string; signal?: AbortSignal }) => {
        if (url === manifestUrl) {
          manifestAttempts++;
          if (options?.signal) {
            return new Promise<never>((_resolve, reject) => {
              options.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
                once: true,
              });
            });
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              metaData: {
                ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
              },
            }),
            text: async () =>
              JSON.stringify({
                metaData: {
                  ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
                },
              }),
            headers: { get: (_header: string): string | null => 'application/json' },
          };
        }

        const isEntry = url === 'http://localhost:5001/remoteEntry.ssr.js' && !options?.method;
        return {
          ok: isEntry,
          status: isEntry ? 200 : 404,
          statusText: isEntry ? 'OK' : 'Not Found',
          json: async () => ({}),
          text: async () =>
            isEntry ? 'export async function init() {} export async function get() {}' : '',
          headers: {
            get: (_header: string): string | null => (isEntry ? 'application/javascript' : null),
          },
        };
      }
    );
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const remoteInfo = { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' };
    const timedOutPlugin = factory({ fetchTimeoutMs: 5 });
    const unboundedPlugin = factory({ fetchTimeoutMs: 0 });

    await Promise.all([
      timedOutPlugin.loadEntry!({ remoteInfo }),
      unboundedPlugin.loadEntry!({ remoteInfo }),
    ]);

    expect(manifestAttempts).toBe(2);
    expect(fetch.mock.calls.some(([url, options]) => url === manifestUrl && !options?.signal)).toBe(
      true
    );
  });

  it('dedupes manifest fetches across js and manifest entry URLs', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
      'http://localhost:5001/remoteEntry.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const plugin = factory();

    await plugin.loadEntry!({
      remoteInfo: { name: 'js', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    await plugin.loadEntry!({
      remoteInfo: { name: 'manifest', entry: 'http://localhost:5001/mf-manifest.json' },
    });

    const manifestGets = fetch.mock.calls.filter(
      (c) => c[0] === 'http://localhost:5001/mf-manifest.json' && !c[1]?.method
    );
    expect(manifestGets).toHaveLength(1);
  });

  it('supports a custom manifest fileName when used as the entry URL', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/dist/custom-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/dist/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/dist/custom-manifest.json' },
    });
    expectFetchCalled(fetch, 'http://localhost:5001/dist/custom-manifest.json');
    expectFetchNotCalled(fetch, 'http://localhost:5001/dist/mf-manifest.json');
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).not.toContain(
      'http://localhost:5001/dist/__mf_server__/custom-manifest.ssr.js'
    );
  });

  it('still defaults to mf-manifest.json when deriving from remoteEntry.js', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/dist/custom-manifest.json': { ok: false },
      'http://localhost:5001/dist/mf-manifest.json': { ok: false },
      'http://localhost:5001/dist/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/dist/remoteEntry.js' },
    });
    expectFetchCalled(fetch, 'http://localhost:5001/dist/mf-manifest.json');
    expectFetchNotCalled(fetch, 'http://localhost:5001/dist/custom-manifest.json');
  });
});

// ---------------------------------------------------------------------------
// Manifest SSR entry resolution
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — manifest SSR entry resolution', () => {
  it('uses ssrRemoteEntry from manifest after probing /__mf_server__', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.map((c) => c[0])).toEqual([
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js',
    ]);
    expectFetchCalled(fetch, 'http://localhost:5001/remoteEntry.ssr.js');
  });

  it('resolves SSR entry URL with path prefix from manifest', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: 'dist/', type: 'module' },
          },
        },
      },
      'http://localhost:5001/dist/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const getCall = fetch.mock.calls.find(
      (c) => c[0] === 'http://localhost:5001/dist/remoteEntry.ssr.js' && !c[1]?.method
    );
    expect(getCall).toBeDefined();
  });

  it('falls back to convention when manifest has no ssrRemoteEntry field', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: { metaData: { remoteEntry: { name: 'remoteEntry.js', path: '', type: 'module' } } },
      },
      'http://localhost:5001/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.length).toBeGreaterThan(0);
  });

  it('falls back to convention when manifest fetch fails', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.length).toBeGreaterThan(0);
  });

  it('ignores a JSON array posted as a manifest instead of treating it as an object', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: [{ metaData: { ssrRemoteEntry: { name: 'trap.ssr.js' } } }],
      },
      'http://localhost:5001/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expectFetchNotCalled(fetch, 'http://localhost:5001/trap.ssr.js');
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.length).toBeGreaterThan(0);
  });

  it('ignores ssrRemoteEntry.name when it is not a string', async () => {
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: { ssrRemoteEntry: { name: { nested: true }, path: '', type: 'module' } },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': { ok: false },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(fetch.mock.calls.some(([url]) => String(url).includes('[object Object]'))).toBe(false);
    const heads = fetch.mock.calls.filter((c) => c[1]?.method === 'HEAD');
    expect(heads.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Code transformation
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — code transformation', () => {
  it('evicts a timed-out module fetch so the next load can retry it', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const entryUrl = 'http://localhost:5001/remoteEntry.ssr.js';
    let attempts = 0;
    const fetch = vi.fn(async (_url: string, options?: { signal?: AbortSignal }) => {
      attempts++;
      if (attempts === 1) {
        return new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        });
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({}),
        text: async () => 'export async function init() {} export async function get() {}',
        headers: { get: () => 'application/javascript' },
      };
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    const plugin = factory({ fetchTimeoutMs: 5 });
    const remoteInfo = { name: 'r', entry: entryUrl };

    await plugin.loadEntry!({ remoteInfo });
    await plugin.loadEntry!({ remoteInfo });

    expect(attempts).toBe(2);
    expect(fsMock.writeFileSync).toHaveBeenCalled();
  });

  it('throws HTTP status details instead of importing a non-ok SSR entry response', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
          },
        },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() { return "loaded-from-404"; }',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await expect(
      factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:5001/mf-manifest.json' },
      })
    ).rejects.toThrow(
      'Failed to fetch SSR module "http://localhost:5001/remoteEntry.ssr.js": 404 Not Found'
    );
    expect(fsMock.writeFileSync).not.toHaveBeenCalled();
  });

  it('throws the missing transitive HTTP module URL when a nested import response is non-ok', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import { t } from "./assets/missing.js";export async function init() {}',
      },
      'http://localhost:5001/assets/missing.js': {
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'content-type': 'text/plain' },
        text: 'missing chunk',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await expect(
      factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
      })
    ).rejects.toThrow(
      'Failed to fetch SSR module "http://localhost:5001/assets/missing.js": 500 Internal Server Error'
    );
    expect(fsMock.writeFileSync).not.toHaveBeenCalled();
  });

  it('reports the original error when a non-HTTP failure falls back to the runtime loader', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const dropped = new TypeError('fetch failed');
    global.fetch = vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:5001/assets/chunk.js') throw dropped;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => 'import "./assets/chunk.js"; export async function init() {}',
        headers: { get: () => 'application/javascript' },
      };
    }) as unknown as typeof globalThis.fetch;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const factory = await freshLoader();
      const result = await factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://127.0.0.1:5001/remoteEntry.ssr.js' },
      });

      // Non-HTTP failures still fall back to the runtime instead of throwing.
      expect(result).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'strategy "temp-file" failed to load http://127.0.0.1:5001/remoteEntry.ssr.js'
        ),
        dropped
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('fetches transitive relative imports', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: `import { t } from "./assets/helper.js";export async function init() {}`,
      },
      'http://localhost:5001/assets/helper.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const t = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(fetch.mock.calls.some((c) => c[0] === 'http://localhost:5001/assets/helper.js')).toBe(
      true
    );
  });

  it('finishes fetching circular relative import graphs', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const written: string[] = [];
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_path: unknown, code: unknown) => {
        written.push(String(code));
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import "./assets/cycle.js"; export async function init() {}',
      },
      'http://localhost:5001/assets/cycle.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import "../remoteEntry.ssr.js"; export const cycle = true;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    const result = await Promise.race([
      factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.ssr.js' },
      }).then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 100)),
    ]);

    expect(result).toBe('settled');
    expectFetchCalled(fetch, 'http://localhost:5001/remoteEntry.ssr.js');
    expectFetchCalled(fetch, 'http://localhost:5001/assets/cycle.js');
    expect(fsMock.writeFileSync).toHaveBeenCalledTimes(2);
    // Every generated edge must use the same cache-busting URL as the root
    // import. Otherwise a cycle back to the root evaluates it a second time.
    expect(written).toHaveLength(2);
    expect(written.every((code) => code.includes('?v=unversioned'))).toBe(true);
  });

  it('fetches a zero-whitespace relative side-effect import', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += `${code as string}\n`;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        // Minified Vite/Rolldown output commonly drops the space between the
        // `import` keyword and the specifier string on side-effect imports.
        text: 'import"./assets/chunk.js";export async function init() {}',
      },
      'http://localhost:5001/assets/chunk.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const chunk = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(fetch.mock.calls.some((c) => c[0] === 'http://localhost:5001/assets/chunk.js')).toBe(
      true
    );
    expect(written).not.toContain('import"http://localhost:5001/assets/chunk.js"');
  });

  it('writes ESM temp files as .mjs so Node skips module syntax detection', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const written: string[] = [];
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation((path: unknown) => {
      written.push(String(path));
    });
    global.fetch = makeFetchMock({
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import "./assets/chunk.js"; export async function init() {}',
      },
      'http://localhost:5001/assets/chunk.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const chunk = 1;',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.ssr.js' },
    });

    expect(written).toHaveLength(2);
    expect(written.every((path) => path.endsWith('.mjs'))).toBe(true);
  });

  it.each([
    ['a manifest ssrRemoteEntry', 'http://localhost:5001/mf-manifest.json', undefined],
    ['a direct .ssr.js entry', 'http://localhost:5001/ssr/remoteEntry.ssr.js', 'commonjs-module'],
  ])('writes .cjs temp files for CommonJS entries from %s', async (_, entry, type) => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const written: string[] = [];
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation((path: unknown) => {
      written.push(String(path));
    });
    global.fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: 'ssr', type: 'commonjs-module' },
          },
        },
      },
      'http://localhost:5001/ssr/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'module.exports = { init: async function init() {} };',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({ remoteInfo: { name: 'r', entry, type } });

    expect(written).toHaveLength(1);
    expect(written[0].endsWith('.cjs')).toBe(true);
  });

  it('rejects oversized SSR module bodies before writing temp files', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const entryUrl = 'http://localhost:5001/remoteEntry.ssr.js';
    const fetch = makeFetchMock({
      [entryUrl]: {
        ok: true,
        headers: {
          'content-type': 'application/javascript',
          'content-length': '2048',
        },
        text: 'export async function init() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await expect(
      factory({ fetchMaxBytes: 1024 }).loadEntry!({
        remoteInfo: { name: 'r', entry: entryUrl },
      })
    ).rejects.toThrow(/exceeds the 1024-byte limit/);
    expect(fsMock.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects oversized SSR manifest bodies instead of falling through', async () => {
    const fetch = makeFetchMock({
      // Server-build probe runs before the manifest fetch; keep it unavailable.
      'http://localhost:5001/__mf_server__/remoteEntry.ssr.js': { ok: false },
      'http://localhost:5001/mf-manifest.json': {
        ok: true,
        headers: { 'content-length': '2048' },
        json: { metaData: { name: 'r' } },
      },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await expect(
      factory({ fetchMaxBytes: 1024 }).loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
      })
    ).rejects.toThrow(/exceeds the 1024-byte limit/);
    expectFetchNotCalled(fetch, 'http://localhost:5001/remoteEntry.ssr.js');
  });

  it('does not reuse SSR caches across different fetchMaxBytes limits', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const entryUrl = 'http://localhost:5001/remoteEntry.ssr.js';
    const fetch = makeFetchMock({
      [entryUrl]: {
        ok: true,
        headers: {
          'content-type': 'application/javascript',
          'content-length': '2048',
        },
        text: 'export async function init() {} export async function get() {}',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    // One module instance so process-level caches are shared across options.
    const factory = await freshLoader();

    await factory({ fetchMaxBytes: 0 }).loadEntry!({
      remoteInfo: { name: 'r', entry: entryUrl },
    });

    await expect(
      factory({ fetchMaxBytes: 1024 }).loadEntry!({
        remoteInfo: { name: 'r', entry: entryUrl },
      })
    ).rejects.toThrow(/exceeds the 1024-byte limit/);
  });

  it('fetches loader-wrapped template literal dynamic imports', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += `${code as string}\n`;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'var mod = preload(() => import(`./assets/exposes.js`), []);export async function init() {}',
      },
      'http://localhost:5001/assets/exposes.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const exposed = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(fetch.mock.calls.some((c) => c[0] === 'http://localhost:5001/assets/exposes.js')).toBe(
      true
    );
    expect(written).not.toContain('import(`http://localhost:5001/assets/exposes.js`)');
  });

  it('ignores import-like text inside comments and strings', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += `${code as string}\n`;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        // Bundled CommonJS dependencies keep their JSDoc, e.g. `has-symbols`
        // annotates with `/** @type {import('./shams')} */`.
        text: [
          "/** @type {import('./assets/type-only.js')} */",
          '// copied from "./assets/line-comment.js"',
          'const hint = "call import(\'./assets/in-string.js\') to load it";',
          'import { t } from "./assets/helper.js";',
          'export async function init() {}',
        ].join('\n'),
      },
      'http://localhost:5001/assets/helper.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const t = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    expectFetchCalled(fetch, 'http://localhost:5001/assets/helper.js');
    expectFetchNotCalled(fetch, 'http://localhost:5001/assets/type-only.js');
    expectFetchNotCalled(fetch, 'http://localhost:5001/assets/line-comment.js');
    expectFetchNotCalled(fetch, 'http://localhost:5001/assets/in-string.js');
    expect(written).toContain('const hint = "call import(\'./assets/in-string.js\') to load it";');
  });

  it('rewrites nested imports without changing matching URLs in strings', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += `${code as string}\n`;
      }
    );
    const helperUrl = 'http://localhost:5001/assets/helper.js';
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: [
          `const helperUrl = ${JSON.stringify(helperUrl)};`,
          'import { t } from "./assets/helper.js";',
          'export const marker = helperUrl + t;',
          'export async function init() {}',
        ].join('\n'),
      },
      [helperUrl]: {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const t = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    expect(written).toContain(`const helperUrl = ${JSON.stringify(helperUrl)};`);
    expect(written).not.toContain(`const helperUrl = "file://`);
    expect(written).toContain('import { t } from "file:///');
    expect(written).not.toContain(`from "${helperUrl}"`);
  });

  it('rewrites absolute HTTP import specifiers from the temp-file URL map', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += `${code as string}\n`;
      }
    );
    const helperUrl = 'http://localhost:5001/assets/helper.js';
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: [
          'import { t as relativeT } from "./assets/helper.js";',
          `export { t as absoluteT } from ${JSON.stringify(helperUrl)};`,
          'export const marker = relativeT + absoluteT;',
          'export async function init() {}',
        ].join('\n'),
      },
      [helperUrl]: {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const t = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    expect(written).not.toContain(`from "${helperUrl}"`);
    expect(written).toContain('import { t as relativeT } from "file:///');
    expect(written).toContain('export { t as absoluteT } from "file:///');
  });

  it('fetches dynamic imports with a comment before the specifier', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += `${code as string}\n`;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        // Magic comments from pre-bundled libraries survive into Vite/Rolldown output.
        text: 'const load = () => import(/* webpackChunkName: "chunk" */ "./assets/chunk.js");export async function init() {}',
      },
      'http://localhost:5001/assets/chunk.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export const chunk = 1;',
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    expectFetchCalled(fetch, 'http://localhost:5001/assets/chunk.js');
    expect(written).not.toContain('"./assets/chunk.js"');
  });

  it('replaces Vite preload-helper import with server no-op', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += code as string;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: `import { t as e } from "./assets/preload-helper-ABC.js";export async function init() {}`,
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(written).toContain('const e = (fn) => fn();');
    expect(written).not.toContain('preload-helper');
  });

  it('replaces __vite__mapDeps with empty array', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += code as string;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: `const deps = __vite__mapDeps([0,1]);export async function init() {}`,
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(written).toContain('const deps = [];');
    expect(written).not.toContain('__vite__mapDeps');
  });

  it('rewrites shared bare package specifiers to file:// paths', async () => {
    let written = '';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written += code as string;
      }
    );
    const fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: `import{useState as e}from"react";export async function init() {}`,
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();
    // resolvedShared is pre-populated at build time by index.ts — simulate that here.
    await factory({ resolvedShared: { react: '/abs/node_modules/react/index.js' } }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });
    expect(written).toContain('file:///abs/node_modules/react/index.js');
    expect(written).not.toMatch(/from\s*["']react["']/);
  });

  it('imports the ESM entry of a dual shared package but keeps require on its CJS entry', async () => {
    const files = new Map<string, string>();
    const packageJson = '/abs/node_modules/@scope/router/package.json';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.existsSync as ReturnType<typeof vi.fn>).mockImplementation(
      (path: unknown) => path === packageJson || /\/dist\/esm\/index\.js$/.test(String(path))
    );
    (fsMock.readFileSync as ReturnType<typeof vi.fn>).mockImplementation(() =>
      JSON.stringify({
        exports: { '.': { import: './dist/esm/index.js', require: './dist/cjs/index.cjs' } },
      })
    );
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (path: unknown, code: unknown) => {
        files.set(String(path), String(code));
      }
    );
    global.fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import { createRequire } from "node:module"; import { Link } from "@scope/router"; export const Router = createRequire(import.meta.url)("@scope/router"); export { Link };',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory({
      resolvedShared: { '@scope/router': '/abs/node_modules/@scope/router/dist/cjs/index.cjs' },
    }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    const shimPath = [...files.keys()].find((path) => /\/node-module-[^/]+\.mjs$/.test(path))!;
    expect(files.get(shimPath)).toContain('"/abs/node_modules/@scope/router/dist/cjs/index.cjs"');
    const remoteCode = [...files].find(([path]) => path !== shimPath)![1];
    // The mocked path.join does not normalize `./`.
    expect(remoteCode).toMatch(
      /from "file:\/\/\/abs\/node_modules\/@scope\/router\/(\.\/)?dist\/esm\/index\.js"/
    );
  });

  it('keeps the host path of a shared package when its ESM entry was not deployed', async () => {
    // Deploy tracers such as Nitro copy only the files the host loads, so the
    // package.json can name an ESM entry that is missing from the server output.
    const files = new Map<string, string>();
    const packageJson = '/abs/node_modules/@scope/router/package.json';
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.existsSync as ReturnType<typeof vi.fn>).mockImplementation(
      (path: unknown) => path === packageJson
    );
    (fsMock.readFileSync as ReturnType<typeof vi.fn>).mockImplementation(() =>
      JSON.stringify({
        exports: { '.': { import: './dist/esm/index.js', require: './dist/cjs/index.cjs' } },
      })
    );
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (path: unknown, code: unknown) => {
        files.set(String(path), String(code));
      }
    );
    global.fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import { Link } from "@scope/router"; export { Link };',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory({
      resolvedShared: { '@scope/router': '/abs/node_modules/@scope/router/dist/cjs/index.cjs' },
    }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    const remoteCode = [...files.values()].find((code) => code.includes('Link'))!;
    expect(remoteCode).toContain(
      'from "file:///abs/node_modules/@scope/router/dist/cjs/index.cjs"'
    );
  });

  it('routes createRequire through a node:module shim that honors resolvedShared', async () => {
    const files = new Map<string, string>();
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (path: unknown, code: unknown) => {
        files.set(String(path), String(code));
      }
    );
    global.fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        // Rolldown's runtime helper for bundled CommonJS that requires an external.
        text: 'import { createRequire } from "node:module"; var __require = createRequire(import.meta.url); export const React = __require("react");',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory({ resolvedShared: { react: '/abs/node_modules/react/index.js' } }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    const shimPath = [...files.keys()].find((path) => /\/node-module-[^/]+\.mjs$/.test(path));
    expect(shimPath).toBeDefined();
    expect(files.get(shimPath!)).toContain('"/abs/node_modules/react/index.js"');
    const remoteCode = [...files].find(([path]) => path !== shimPath)![1];
    expect(remoteCode).toContain(`from "file://${shimPath}"`);
    expect(remoteCode).not.toContain('"node:module"');
  });

  it('leaves node:module untouched without resolvedShared', async () => {
    const files = new Map<string, string>();
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (path: unknown, code: unknown) => {
        files.set(String(path), String(code));
      }
    );
    global.fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      'http://localhost:5001/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import { createRequire } from "node:module"; export const r = createRequire(import.meta.url);',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:5001/remoteEntry.js' },
    });

    expect(files.size).toBe(1);
    expect([...files.values()][0]).toContain('from "node:module"');
  });

  it('partitions transformed temp-file cache entries by host shares and scope', async () => {
    const written: string[] = [];
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_p: unknown, code: unknown) => {
        written.push(code as string);
      }
    );
    const entryUrl = 'http://localhost:5001/remoteEntry.ssr.js';
    global.fetch = makeFetchMock({
      'http://localhost:5001/mf-manifest.json': { ok: false },
      [entryUrl]: {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'import { v } from "shared-lib"; export const value = v;',
      },
    }) as unknown as typeof globalThis.fetch;
    const factory = await freshLoader();

    await factory({
      resolvedShared: { 'shared-lib': '/host-a/shared.mjs' },
      shareScopeName: 'scope-a',
    }).loadEntry!({ remoteInfo: { name: 'a', entry: 'http://localhost:5001/remoteEntry.js' } });
    await factory({
      resolvedShared: { 'shared-lib': '/host-b/shared.mjs' },
      shareScopeName: 'scope-b',
    }).loadEntry!({ remoteInfo: { name: 'b', entry: 'http://localhost:5001/remoteEntry.js' } });

    expect(written).toHaveLength(2);
    expect(written[0]).toContain('file:///host-a/shared.mjs');
    expect(written[1]).toContain('file:///host-b/shared.mjs');
  });

  it('uses a process-scoped temp-file cache directory and cleanup target', async () => {
    const fsMock = await import('fs');
    (fsMock.mkdirSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {});
    const processOnce = vi.spyOn(process, 'once');
    const entryUrl = 'http://localhost:5001/remoteEntry.ssr.js';
    global.fetch = makeFetchMock({
      [entryUrl]: {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: 'export async function init() {}',
      },
    }) as unknown as typeof globalThis.fetch;

    let exitHandler: (() => void) | undefined;
    try {
      const factory = await freshLoader();
      await factory().loadEntry!({
        remoteInfo: { name: 'r', entry: entryUrl },
      });

      const cacheDir = join(process.cwd(), 'node_modules', '.ssr-cache', String(process.pid));
      expect(fsMock.mkdirSync).toHaveBeenCalledWith(cacheDir, { recursive: true });

      const exitCall = processOnce.mock.calls.find(([event]) => event === 'exit');
      expect(exitCall).toBeDefined();
      exitHandler = exitCall?.[1] as (() => void) | undefined;
      exitHandler?.();
      expect(fsMock.rmSync).toHaveBeenCalledWith(cacheDir, {
        recursive: true,
        force: true,
      });
    } finally {
      if (exitHandler) process.removeListener('exit', exitHandler);
      processOnce.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Vite 8+ ModuleRunner dev-mode path
// ---------------------------------------------------------------------------

/**
 * freshLoaderWithRunner — like freshLoader but configures Node's createRequire
 * so per-test ModuleRunner behaviour can be injected.
 */
type RunnerOptions = {
  transport: {
    invoke: (payload: unknown) => Promise<unknown>;
  };
};

/** In-memory files the runner-path `fs` mock serves (package.json lookups). */
const runnerFiles = new Map<string, string>();

async function freshLoaderWithRunner(
  runnerFactory: (
    options: RunnerOptions
  ) => { import: (id: string) => Promise<unknown>; clearCache?: () => void } | null
) {
  vi.resetModules();
  resetSharedLoaderState();
  const runnerModule = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ModuleRunner: vi.fn(function (this: any, options: RunnerOptions) {
      const impl = runnerFactory(options);
      if (impl === null) throw new Error('module not found');
      return impl;
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ESModulesEvaluator: vi.fn(function (this: any) {
      return {};
    }),
  };
  vi.doMock('vite/module-runner', () => {
    throw new Error('the transformed dynamic import must not be used');
  });
  vi.doMock('path', () => ({
    default: {
      join: (...p: string[]) => p.join('/'),
      dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
    },
    join: (...p: string[]) => p.join('/'),
    dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
  }));
  const existsSync = (file: string) => runnerFiles.has(file);
  const readFileSync = (file: string) => {
    const content = runnerFiles.get(file);
    if (content === undefined) throw new Error(`ENOENT: ${file}`);
    return content;
  };
  vi.doMock('fs', () => ({
    default: {
      mkdirSync: vi.fn(),
      writeFileSync: vi.fn(),
      rmSync: vi.fn(),
      existsSync,
      readFileSync,
    },
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    rmSync: vi.fn(),
    existsSync,
    readFileSync,
  }));
  vi.doMock('crypto', () => {
    const hash = { update: vi.fn().mockReturnThis(), digest: vi.fn(() => 'abc123def456789') };
    return { default: { createHash: vi.fn(() => hash) }, createHash: vi.fn(() => hash) };
  });
  const createRequire = vi.fn(() => {
    const require = Object.assign(
      (id: string) => {
        if (id !== 'vite/module-runner') throw new Error('module not found');
        return runnerModule;
      },
      {
        resolve: (id: string) => {
          if (id === '@scope/ui/button') return '/host/node_modules/@scope/ui/button.js';
          throw new Error('module not found');
        },
      }
    );
    return require;
  });
  vi.doMock('module', () => ({ default: { createRequire }, createRequire }));
  const { default: factory, revalidate } = await import('../ssrEntryLoader');
  return { factory, revalidate };
}

describe('ssrEntryLoaderPlugin — Vite 8+ ModuleRunner dev-mode path', () => {
  it('uses ModuleRunner when URL contains /__mf_ssr__/ and vite/module-runner is available', async () => {
    const mockMod = { init: vi.fn(), get: vi.fn() };
    const mockImport = vi.fn().mockResolvedValue(mockMod);

    const { factory } = await freshLoaderWithRunner(() => ({ import: mockImport }));

    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    const result = await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(mockImport).toHaveBeenCalledWith('/__mf_ssr__/remoteEntry.ssr.js');
    expect(result).toBe(mockMod);
  });

  it('clears the matching ModuleRunner cache on explicit revalidation', async () => {
    let marker = 'v1';
    let cachedModule: { init: unknown; get: unknown; marker: string } | undefined;
    const runner = {
      import: vi.fn(async () => {
        cachedModule ??= { init: vi.fn(), get: vi.fn(), marker };
        return cachedModule;
      }),
      clearCache: vi.fn(() => {
        cachedModule = undefined;
      }),
    };
    const { factory, revalidate } = await freshLoaderWithRunner(() => runner);

    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    const plugin = factory();
    const first = await plugin.loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    marker = 'v2';
    revalidate('http://localhost:4175/remoteEntry.js');
    await vi.waitFor(() => expect(runner.clearCache).toHaveBeenCalledOnce());
    const second = await plugin.loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect((first as unknown as { marker: string }).marker).toBe('v1');
    expect((second as unknown as { marker: string }).marker).toBe('v2');
  });

  it('clears the ModuleRunner cache when maxAgeMs detects a manifest version change', async () => {
    let marker = 'v1';
    let cachedModule: { init: unknown; get: unknown; marker: string } | undefined;
    const runner = {
      import: vi.fn(async () => {
        cachedModule ??= { init: vi.fn(), get: vi.fn(), marker };
        return cachedModule;
      }),
      clearCache: vi.fn(() => {
        cachedModule = undefined;
      }),
    };
    const { factory } = await freshLoaderWithRunner(() => runner);

    const responses = {
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            buildInfo: { buildVersion: '1.0.0' },
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js': {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
      },
    };
    global.fetch = makeFetchMock(responses) as unknown as typeof globalThis.fetch;

    const plugin = factory({ maxAgeMs: 0 });
    const first = await plugin.loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    marker = 'v2';
    responses['http://localhost:4175/mf-manifest.json'] = {
      ok: true,
      json: {
        metaData: {
          buildInfo: { buildVersion: '2.0.0' },
          ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
        },
      },
    };
    const second = await plugin.loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(runner.clearCache).toHaveBeenCalledOnce();
    expect((first as unknown as { marker: string }).marker).toBe('v1');
    expect((second as unknown as { marker: string }).marker).toBe('v2');
  });

  it('preserves remote module resolution and isolates runners by host', async () => {
    const hostReactPaths = [
      '/host-a/node_modules/react/index.js',
      '/host-b/node_modules/react/index.js',
    ];
    const sharedFetchResults: unknown[] = [];

    const { factory } = await freshLoaderWithRunner((runnerOptions) => ({
      import: vi.fn(async () => {
        sharedFetchResults.push(
          await runnerOptions.transport.invoke({
            type: 'custom',
            event: 'vite:invoke',
            data: {
              name: 'fetchModule',
              data: ['react', '/__mf_ssr__/remoteEntry.ssr.js', { cached: false, startOffset: 2 }],
            },
          })
        );
        return { init: vi.fn(), get: vi.fn() };
      }),
    }));

    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_runner__': {
        ok: true,
        json: {
          result: {
            externalize: 'file:///remote/node_modules/react/index.js',
            type: 'module',
          },
        },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    for (const hostReactPath of hostReactPaths) {
      await factory({ resolvedShared: { react: hostReactPath } }).loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
      });
    }

    expect(sharedFetchResults).toEqual(
      hostReactPaths.map(() => ({
        result: {
          externalize: 'file:///remote/node_modules/react/index.js',
          type: 'module',
        },
      }))
    );
    expectFetchCalled(fetch, 'http://localhost:4175/__mf_runner__');
  });

  it.each([
    ['remote resolution fails', { error: { message: 'unresolved' } }],
    [
      'the remote shares the package',
      {
        result: { externalize: 'file:///remote/node_modules/react/index.js', type: 'commonjs' },
        shared: true,
      },
    ],
  ])('uses the host shared module when %s', async (_case, runnerResponse) => {
    const sharedFetchResults: unknown[] = [];
    const { factory } = await freshLoaderWithRunner((runnerOptions) => ({
      import: vi.fn(async () => {
        sharedFetchResults.push(
          await runnerOptions.transport.invoke({
            type: 'custom',
            event: 'vite:invoke',
            data: { name: 'fetchModule', data: ['react'] },
          })
        );
        return { init: vi.fn(), get: vi.fn() };
      }),
    }));
    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_runner__': {
        ok: true,
        json: runnerResponse,
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    await factory({ resolvedShared: { react: '/host/node_modules/react/index.js' } }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(sharedFetchResults).toEqual([
      {
        result: {
          externalize: 'file:///host/node_modules/react/index.js',
          type: 'module',
        },
      },
    ]);
  });

  it('uses the ESM entry of a dual package the remote shares', async () => {
    // The host map holds the require.resolve (CJS) path. Importing it next to
    // the ESM copy the host app runs would create a second package instance.
    runnerFiles.set('/host/node_modules/@scope/router/./dist/esm/index.js', '');
    runnerFiles.set(
      '/host/node_modules/@scope/router/package.json',
      JSON.stringify({
        exports: { '.': { import: './dist/esm/index.js', require: './dist/cjs/index.cjs' } },
      })
    );
    const sharedFetchResults: unknown[] = [];
    const { factory } = await freshLoaderWithRunner((runnerOptions) => ({
      import: vi.fn(async () => {
        sharedFetchResults.push(
          await runnerOptions.transport.invoke({
            type: 'custom',
            event: 'vite:invoke',
            data: { name: 'fetchModule', data: ['@scope/router'] },
          })
        );
        return { init: vi.fn(), get: vi.fn() };
      }),
    }));
    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_runner__': {
        ok: true,
        json: {
          result: {
            externalize: 'file:///remote/node_modules/@scope/router/dist/esm/index.js',
            type: 'module',
          },
          shared: true,
        },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    await factory({
      resolvedShared: { '@scope/router': '/host/node_modules/@scope/router/dist/cjs/index.cjs' },
    }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(sharedFetchResults).toEqual([
      {
        result: {
          externalize: 'file:///host/node_modules/@scope/router/dist/esm/index.js',
          type: 'module',
        },
      },
    ]);
  });

  it('uses the host shared module for Vite-encoded package ids', async () => {
    const sharedFetchResults: unknown[] = [];
    const { factory } = await freshLoaderWithRunner((runnerOptions) => ({
      import: vi.fn(async () => {
        sharedFetchResults.push(
          await runnerOptions.transport.invoke({
            type: 'custom',
            event: 'vite:invoke',
            data: { name: 'fetchModule', data: ['/@id/react'] },
          })
        );
        return { init: vi.fn(), get: vi.fn() };
      }),
    }));
    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_runner__': {
        ok: true,
        json: {
          result: { externalize: 'file:///remote/node_modules/react/index.js', type: 'module' },
          shared: true,
        },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    await factory({ resolvedShared: { react: '/host/node_modules/react/index.js' } }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(sharedFetchResults).toEqual([
      {
        result: {
          externalize: 'file:///host/node_modules/react/index.js',
          type: 'module',
        },
      },
    ]);
  });

  it('uses the host shared module for a concrete subpath matched by a wildcard key', async () => {
    const sharedFetchResults: unknown[] = [];
    const { factory } = await freshLoaderWithRunner((runnerOptions) => ({
      import: vi.fn(async () => {
        sharedFetchResults.push(
          await runnerOptions.transport.invoke({
            type: 'custom',
            event: 'vite:invoke',
            data: { name: 'fetchModule', data: ['@scope/ui/button'] },
          })
        );
        return { init: vi.fn(), get: vi.fn() };
      }),
    }));
    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_runner__': {
        ok: true,
        json: {
          result: {
            externalize: 'file:///remote/node_modules/@scope/ui/button.js',
            type: 'module',
          },
          shared: true,
        },
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    await factory({
      resolvedShared: { '@scope/ui/': '/host/node_modules/@scope/ui/index.js' },
    }).loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(sharedFetchResults).toEqual([
      {
        result: {
          externalize: 'file:///host/node_modules/@scope/ui/button.js',
          type: 'module',
        },
      },
    ]);
  });

  it('does not throw when the runner endpoint returns a JSON primitive', async () => {
    const sharedFetchResults: unknown[] = [];
    const { factory } = await freshLoaderWithRunner((runnerOptions) => ({
      import: vi.fn(async () => {
        sharedFetchResults.push(
          await runnerOptions.transport.invoke({
            type: 'custom',
            event: 'vite:invoke',
            data: { name: 'fetchModule', data: ['react'] },
          })
        );
        return { init: vi.fn(), get: vi.fn() };
      }),
    }));
    const fetch = makeFetchMock({
      'http://localhost:4175/mf-manifest.json': {
        ok: true,
        json: {
          metaData: {
            ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
          },
        },
      },
      'http://localhost:4175/__mf_runner__': {
        ok: true,
        json: null,
      },
    });
    global.fetch = fetch as unknown as typeof globalThis.fetch;

    await factory().loadEntry!({
      remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
    });

    expect(sharedFetchResults).toEqual([{ error: { message: 'Invalid runner response' } }]);
  });

  it('returns null when ModuleRunner import throws (no silent fallback)', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    vi.resetModules();
    resetSharedLoaderState();
    try {
      const failingRunner = { import: vi.fn().mockRejectedValue(new Error('runner failed')) };
      vi.doMock('vite/module-runner', () => ({
        ModuleRunner: vi.fn(function (this: unknown) {
          return failingRunner;
        }),
        ESModulesEvaluator: vi.fn(function (this: unknown) {
          return {};
        }),
      }));
      vi.doMock('path', () => ({
        default: {
          join: (...p: string[]) => p.join('/'),
          dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
        },
        join: (...p: string[]) => p.join('/'),
        dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
      }));
      vi.doMock('fs', () => ({
        default: { mkdirSync: vi.fn(), writeFileSync: vi.fn(), rmSync: vi.fn() },
        mkdirSync: vi.fn(),
        writeFileSync: vi.fn(),
        rmSync: vi.fn(),
      }));
      vi.doMock('module', () => ({ default: { createRequire: vi.fn() }, createRequire: vi.fn() }));

      const { default: factory } = await import('../ssrEntryLoader');

      const fetch = makeFetchMock({
        'http://localhost:4175/mf-manifest.json': {
          ok: true,
          json: {
            metaData: {
              ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
            },
          },
        },
        'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js': {
          ok: true,
          headers: { 'content-type': 'application/javascript' },
        },
      });
      global.fetch = fetch as unknown as typeof globalThis.fetch;

      const result = await factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
      });

      expect(result).toBeUndefined();
      expectFetchNotCalled(fetch, 'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js');
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it('returns undefined when vite/module-runner is unavailable (Vite < 8)', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    vi.resetModules();
    resetSharedLoaderState();
    try {
      // Simulate Vite < 8 — dev-mode SSR is not supported on older Vite versions.
      vi.doMock('vite/module-runner', () => {
        throw new Error('module not found');
      });
      vi.doMock('path', () => ({
        default: {
          join: (...p: string[]) => p.join('/'),
          dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
        },
        join: (...p: string[]) => p.join('/'),
        dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
      }));
      vi.doMock('fs', () => ({
        default: { mkdirSync: vi.fn(), writeFileSync: vi.fn(), rmSync: vi.fn() },
        mkdirSync: vi.fn(),
        writeFileSync: vi.fn(),
        rmSync: vi.fn(),
      }));
      vi.doMock('module', () => ({ default: { createRequire: vi.fn() }, createRequire: vi.fn() }));

      const { default: factory } = await import('../ssrEntryLoader');

      const fetch = makeFetchMock({
        'http://localhost:4175/mf-manifest.json': {
          ok: true,
          json: {
            metaData: {
              ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
            },
          },
        },
        'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js': {
          ok: true,
          headers: { 'content-type': 'application/javascript' },
        },
      });
      global.fetch = fetch as unknown as typeof globalThis.fetch;

      const result = await factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
      });

      expect(result).toBeUndefined();
      expectFetchNotCalled(fetch, 'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js');
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it('falls back to temp-file import for production preview /__mf_ssr__/ entries', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    vi.resetModules();
    resetSharedLoaderState();
    vi.doMock('vite/module-runner', () => {
      throw new Error('module not found');
    });
    vi.doUnmock('path');
    vi.doUnmock('fs');
    vi.doUnmock('module');

    try {
      const { default: factory } = await import('../ssrEntryLoader');

      const fetch = makeFetchMock({
        'http://localhost:4175/mf-manifest.json': {
          ok: true,
          json: {
            metaData: {
              ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '__mf_ssr__/', type: 'module' },
            },
          },
        },
        'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js': {
          ok: true,
          headers: { 'content-type': 'application/javascript' },
          text: 'export async function init() {} export async function get() {}',
        },
      });
      global.fetch = fetch as unknown as typeof globalThis.fetch;

      const result = await factory().loadEntry!({
        remoteInfo: { name: 'r', entry: 'http://localhost:4175/remoteEntry.js' },
      });

      expect(typeof result?.init).toBe('function');
      expect(typeof result?.get).toBe('function');
      expectFetchCalled(fetch, 'http://localhost:4175/__mf_ssr__/remoteEntry.ssr.js');
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Revalidation — maxAgeMs and revalidate()
// ---------------------------------------------------------------------------

describe('ssrEntryLoaderPlugin — revalidation', () => {
  const entryUrl = 'http://localhost:5001/remoteEntry.js';
  const manifestUrl = 'http://localhost:5001/mf-manifest.json';
  const ssrEntryUrl = 'http://localhost:5001/remoteEntry.ssr.js';

  // The ModuleRunner describe above doUnmocks path/fs/module, which removes
  // the vi.mock registrations for every later dynamic import — re-register
  // with doMock per test here so the loader (and the fs assertions) see mocks.
  async function freshMockedLoaderModule() {
    vi.resetModules();
    resetSharedLoaderState();
    vi.doMock('path', () => ({
      default: {
        join: (...p: string[]) => p.join('/'),
        dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
      },
      join: (...p: string[]) => p.join('/'),
      dirname: (p: string) => p.replace(/\/[^/]+$/, ''),
    }));
    vi.doMock('fs', () => ({
      default: { mkdirSync: vi.fn(), writeFileSync: vi.fn(), rmSync: vi.fn() },
      mkdirSync: vi.fn(),
      writeFileSync: vi.fn(),
      rmSync: vi.fn(),
    }));
    vi.doMock('module', () => ({
      default: { createRequire: vi.fn() },
      createRequire: vi.fn(),
    }));
    return await import('../ssrEntryLoader');
  }

  function makeManifest(buildVersion: string) {
    return {
      metaData: {
        buildInfo: { buildVersion },
        ssrRemoteEntry: { name: 'remoteEntry.ssr.js', path: '', type: 'module' },
      },
    };
  }

  function makeResponses(buildVersion: string, entryBody: string): Record<string, FetchEntry> {
    return {
      [manifestUrl]: { ok: true, json: makeManifest(buildVersion) },
      [ssrEntryUrl]: {
        ok: true,
        headers: { 'content-type': 'application/javascript' },
        text: entryBody,
      },
    };
  }

  it('shares each in-flight manifest check even with maxAgeMs zero', async () => {
    const mod = { init: vi.fn(), get: vi.fn() };
    const { factory } = await freshLoaderWithRunner(() => ({ import: async () => mod }));
    const manifest = makeManifest('1.0.0');
    manifest.metaData.ssrRemoteEntry.path = '__mf_ssr__/';
    const fetch = makeFetchMock({ [manifestUrl]: { ok: true, json: manifest } });
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const plugin = factory({ maxAgeMs: 0 });
    const load = () => plugin.loadEntry!({ remoteInfo: { name: 'r', entry: manifestUrl } });

    for (const count of [1, 2]) {
      expect(await Promise.all([load(), load()])).toEqual([mod, mod]);
      expect(fetch.mock.calls.filter(([url]) => url === manifestUrl)).toHaveLength(count);
    }
  });

  it('re-fetches the manifest when the cached resolution is older than maxAgeMs', async () => {
    const responses = makeResponses('1.0.0', 'export async function init() {}');
    const fetch = makeFetchMock(responses);
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const { default: factory } = await freshMockedLoaderModule();
    const plugin = factory({ maxAgeMs: 0 });

    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    const manifestFetches = fetch.mock.calls.filter(([url]) => url === manifestUrl);
    expect(manifestFetches.length).toBeGreaterThanOrEqual(2);
  });

  it('does not re-fetch the SSR entry when the manifest version is unchanged', async () => {
    const responses = makeResponses('1.0.0', 'export async function init() {}');
    global.fetch = makeFetchMock(responses) as unknown as typeof globalThis.fetch;
    const { default: factory } = await freshMockedLoaderModule();
    const fsMock = await import('fs');
    const plugin = factory({ maxAgeMs: 0 });

    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });
    const writesAfterFirst = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls.length;
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    expect((fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      writesAfterFirst
    );
  });

  it('re-fetches the SSR entry when the manifest version changes', async () => {
    const responses = makeResponses('1.0.0', 'export const marker = "v1";');
    global.fetch = makeFetchMock(responses) as unknown as typeof globalThis.fetch;
    const { default: factory } = await freshMockedLoaderModule();
    const fsMock = await import('fs');
    const plugin = factory({ maxAgeMs: 0 });

    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    Object.assign(responses, makeResponses('2.0.0', 'export const marker = "v2";'));
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    const writes = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(String(writes[writes.length - 1][1])).toContain('v2');
  });

  it('revalidate() from a separately bundled copy clears the caches the runtime plugin uses', async () => {
    // Vite + Nitro emits this module twice: the injected runtime plugin uses
    // one copy, app server routes import `revalidate` from another.
    const responses = makeResponses('1.0.0', 'export const marker = "v1";');
    const fetch = makeFetchMock(responses);
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const pluginCopy = await freshMockedLoaderModule();
    const fsMock = await import('fs');
    const plugin = pluginCopy.default();

    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    // A second, independent module instance (no shared module-level state).
    vi.resetModules();
    const appCopy = await import('../ssrEntryLoader');
    expect(appCopy).not.toBe(pluginCopy);
    expect(appCopy.revalidate).not.toBe(pluginCopy.revalidate);

    Object.assign(responses, makeResponses('2.0.0', 'export const marker = "v2";'));
    // Without revalidation the plugin keeps serving its cached release.
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });
    const manifestFetchesBefore = fetch.mock.calls.filter(([url]) => url === manifestUrl).length;
    const writesBefore = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls.length;

    appCopy.revalidate();
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    expect(fetch.mock.calls.filter(([url]) => url === manifestUrl).length).toBeGreaterThan(
      manifestFetchesBefore
    );
    const writes = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes.length).toBeGreaterThan(writesBefore);
    expect(String(writes[writes.length - 1][1])).toContain('v2');
  });

  it('scoped revalidate(url) from a separately bundled copy clears that remote', async () => {
    const responses = makeResponses('1.0.0', 'export const marker = "v1";');
    global.fetch = makeFetchMock(responses) as unknown as typeof globalThis.fetch;
    const pluginCopy = await freshMockedLoaderModule();
    const fsMock = await import('fs');
    const plugin = pluginCopy.default();
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    vi.resetModules();
    const appCopy = await import('../ssrEntryLoader');

    Object.assign(responses, makeResponses('2.0.0', 'export const marker = "v2";'));
    appCopy.revalidate(entryUrl);
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    const writes = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[writes.length - 1][1])).toContain('v2');
  });

  it('revalidate() drops caches so the next load re-resolves', async () => {
    const responses = makeResponses('1.0.0', 'export const marker = "v1";');
    global.fetch = makeFetchMock(responses) as unknown as typeof globalThis.fetch;
    const loader = await freshMockedLoaderModule();
    const fsMock = await import('fs');
    const plugin = loader.default();

    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    Object.assign(responses, makeResponses('2.0.0', 'export const marker = "v2";'));
    // Without revalidation the loader would reuse its cached resolution.
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });
    const writesBefore = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls.length;

    loader.revalidate(entryUrl);
    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    const writes = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes.length).toBeGreaterThan(writesBefore);
    expect(String(writes[writes.length - 1][1])).toContain('v2');
  });

  it('revalidate() also schedules scoped VM cache cleanup', async () => {
    vi.doMock('../ssrVmStrategy', () => ({
      isVmStrategyAvailable: vi.fn(async () => true),
      loadViaVmStrategy: vi.fn(async () => ({ init: vi.fn(), get: vi.fn() })),
      clearVmStrategyCaches: vi.fn(),
    }));

    try {
      global.fetch = makeFetchMock(
        makeResponses('1.0.0', 'export const marker = "v1";')
      ) as unknown as typeof globalThis.fetch;
      const loader = await freshMockedLoaderModule();
      const vmStrategy = await import('../ssrVmStrategy');
      const plugin = loader.default({ strategy: 'vm' });

      await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

      loader.revalidate(entryUrl);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(vmStrategy.clearVmStrategyCaches).toHaveBeenCalledWith(entryUrl);
    } finally {
      vi.doUnmock('../ssrVmStrategy');
    }
  });

  it('revalidate() without arguments clears everything and resets runtime module caches', async () => {
    const responses = makeResponses('1.0.0', 'export const marker = "v1";');
    const fetch = makeFetchMock(responses);
    global.fetch = fetch as unknown as typeof globalThis.fetch;
    const loader = await freshMockedLoaderModule();
    const plugin = loader.default();

    await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });
    const manifestFetchesBefore = fetch.mock.calls.filter(([url]) => url === manifestUrl).length;

    const moduleCache = new Map([['remote', {}]]);
    (globalThis as Record<string, unknown>).__FEDERATION__ = {
      __INSTANCES__: [{ moduleCache }],
    };
    try {
      loader.revalidate();
      expect(moduleCache.size).toBe(0);

      await plugin.loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });
      const manifestFetchesAfter = fetch.mock.calls.filter(([url]) => url === manifestUrl).length;
      expect(manifestFetchesAfter).toBeGreaterThan(manifestFetchesBefore);
    } finally {
      delete (globalThis as Record<string, unknown>).__FEDERATION__;
    }
  });

  it('carries the manifest version key to every module of a temp-file graph', async () => {
    const responses = makeResponses(
      '3.1.4',
      'import "./assets/cycle.js"; export async function init() {}'
    );
    responses['http://localhost:5001/assets/cycle.js'] = {
      ok: true,
      headers: { 'content-type': 'application/javascript' },
      text: 'import "../remoteEntry.ssr.js"; export const cycle = true;',
    };
    global.fetch = makeFetchMock(responses) as unknown as typeof globalThis.fetch;
    const { default: factory } = await freshMockedLoaderModule();
    const fsMock = await import('fs');

    await factory().loadEntry!({ remoteInfo: { name: 'r', entry: entryUrl } });

    const written = (fsMock.writeFileSync as ReturnType<typeof vi.fn>).mock.calls.map(([, code]) =>
      String(code)
    );
    // The transitive module's edge back to the root must use the same version
    // query as the root, or the cycle evaluates a second copy of the root.
    expect(written).toHaveLength(2);
    expect(written.every((code) => code.includes('?v=3.1.4-'))).toBe(true);
  });
});
