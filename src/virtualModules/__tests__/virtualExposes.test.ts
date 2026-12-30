import { describe, expect, it, vi } from 'vitest';
import {
  generateExposes,
  getExposesCssMapPlaceholder,
  getVirtualExposesId,
} from '../virtualExposes';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';

function toRunnableModule(code: string) {
  const transformed = code
    .replace('export default', 'return')
    .split('import.meta.url')
    .join('__importMetaUrl')
    .replace(/import\((".*?")\)/g, '__dynamicImport($1)');

  const factory = new Function(
    'document',
    'URL',
    '__dynamicImport',
    '__importMetaUrl',
    `return (async () => {${transformed}\n})();`
  ) as (
    document: any,
    URLCtor: typeof URL,
    dynamicImport: (id: string) => Promise<unknown>,
    importMetaUrl: string
  ) => Promise<Record<string, () => Promise<unknown>>>;

  return factory;
}

async function flushMicrotasks() {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  await Promise.resolve();
}

describe('virtualExposes', () => {
  it('scopes virtual id by name and filename and sanitizes invalid chars', () => {
    expect(
      getVirtualExposesId({
        internalName: '__mfe_internal__@scope/remote.app',
        filename: 'nested/remoteEntry.js?x=1',
      } as any)
    ).toBe('virtual:mf-exposes:__mfe_internal___scope_remote_app__nested_remoteEntry_js_x_1');
  });

  it('omits the CSS injector when Vite handles all expose styles', () => {
    const noCssBundleCode = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './Button': { import: './src/Button.ts' } as any,
        },
        bundleAllCSS: false as any,
      }),
      { isBundled: true }
    );
    const cssBundleCode = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './Button': { import: './src/Button.ts' } as any,
        },
        bundleAllCSS: true as any,
      }),
      { isBundled: true }
    );

    expect(noCssBundleCode).not.toContain('cssAssetMap');
    expect(noCssBundleCode).not.toContain('injectCssAssets');
    expect(cssBundleCode).toContain('await injectCssAssets(exposeKey)');
    expect(cssBundleCode).toContain(`const cssAssetMap = "${getExposesCssMapPlaceholder()}";`);
  });

  it('publishes CSS URLs on window only for cssInjection manual exposes', () => {
    const code = generateExposes(
      getDefaultMockOptions({
        name: 'remote',
        exposes: {
          './Button': { import: './src/Button.ts', cssInjection: 'manual' },
          './Card': { import: './src/Card.ts', cssInjection: 'head' },
        },
      }),
      { isBundled: true }
    );

    expect(code).toContain(`const cssAssetMap = "${getExposesCssMapPlaceholder()}";`);
    expect(code).toContain('if (["./Button"].includes(exposeKey)) {');
    expect(code).toContain('window["css__remote__" + exposeKey] = cssAssets.map(');
    // Without bundleAllCSS, `head` exposes keep Vite's own CSS loading.
    expect(code).toMatch(/return;\n      }\n      return;\n/);
  });

  it('adds a lazy browser hydration capability without changing the default export', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './Button': { import: './Button.tsx' },
          './Plain': { import: './Plain.js' },
        },
      }),
      { isBundled: true },
      {},
      new Set(['./Button'])
    );
    const hydrateRoot = vi.fn(() => ({ hydrated: true }));
    const dynamicImport = vi.fn((id: string) => {
      if (id === './Plain.js') return Promise.resolve({ default: 'Plain' });
      if (id === './Button.tsx') return Promise.resolve({ default: 'Button' });
      if (id === 'react') return Promise.resolve({ createElement: vi.fn(() => 'element') });
      if (id === 'react-dom/client') return Promise.resolve({ hydrateRoot });
      return Promise.reject(new Error(`unexpected import: ${id}`));
    });
    const exposes = await toRunnableModule(code)(
      undefined,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );
    const module = (await exposes['./Button']()) as any;

    expect(await exposes['./Plain']()).not.toHaveProperty('__mf_island');
    expect(code.match(/Object.defineProperty\(exportModule/g)).toHaveLength(1);
    expect(module.default).toBe('Button');
    expect(module.__mf_island.version).toBe(1);
    const root = {
      hasAttribute: () => true,
      getAttribute: () => encodeURIComponent(JSON.stringify({ fromServer: true })),
    };
    await module.__mf_island.hydrate(root, { fromClient: true });
    expect(hydrateRoot).toHaveBeenCalledWith(root, 'element');
    expect(code.trimStart()).toMatch(/^const\s/);
  });

  it('injects css once and evaluates independent exposes concurrently', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './one': { import: './one.js' } as any,
          './two': { import: './two.js' } as any,
        },
        bundleAllCSS: true as any,
      }),
      { isBundled: true }
    ).replace(
      `"${getExposesCssMapPlaceholder()}"`,
      JSON.stringify({
        './one': ['./style.css'],
        './two': ['./style.css'],
      })
    );

    const appendedHrefs: string[] = [];
    const links = new Map<string, any>();
    const document = {
      head: {
        appendChild: vi.fn((link: any) => {
          links.set(link.href, link);
          appendedHrefs.push(link.href);
          queueMicrotask(() => link.onload());
        }),
      },
      querySelector: vi.fn((selector: string) => {
        const href = selector.match(/href="([^"]+)"/)?.[1];
        return href ? (links.get(href) ?? null) : null;
      }),
      createElement: vi.fn(() => ({
        setAttribute(name: string, value: string) {
          (this as any)[name] = value;
        },
      })),
    };

    const dynamicImportStarts: string[] = [];
    const importResolvers = new Map<string, () => void>();
    const dynamicImport = vi.fn(
      (id: string) =>
        new Promise((resolve) => {
          dynamicImportStarts.push(id);
          importResolvers.set(id, () => resolve({ default: id }));
        })
    );

    const exposes = await toRunnableModule(code)(
      document,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );

    const firstLoad = exposes['./one']();
    const secondLoad = exposes['./two']();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(appendedHrefs).toEqual(['file:///repo/style.css']);
    expect(dynamicImportStarts).toHaveLength(2);
    expect(dynamicImportStarts).toContain('./one.js');
    expect(dynamicImportStarts).toContain('./two.js');

    dynamicImportStarts.forEach((id) => importResolvers.get(id)?.());
    const [firstModule, secondModule] = await Promise.all([firstLoad, secondLoad]);

    expect(firstModule).toMatchObject({ default: './one.js' });
    expect(secondModule).toMatchObject({ default: './two.js' });
    expect(dynamicImport).toHaveBeenCalledTimes(2);
    expect(document.head.appendChild).toHaveBeenCalledTimes(1);
  });

  it('deduplicates the same expose and permits retry after a failed load', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './one': { import: './one.js' } as any,
        },
      }),
      { isBundled: true }
    );
    const error = new Error('expose failed');
    let attempts = 0;
    const dynamicImport = vi.fn(() => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(error) : Promise.resolve({ default: './one.js' });
    });

    const exposes = await toRunnableModule(code)(
      undefined,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );

    const first = exposes['./one']();
    const second = exposes['./one']();
    await Promise.resolve();
    expect(dynamicImport).not.toHaveBeenCalled();
    await expect(first).rejects.toBe(error);
    await expect(second).rejects.toBe(error);

    await expect(exposes['./one']()).resolves.toMatchObject({ default: './one.js' });
    expect(dynamicImport).toHaveBeenCalledTimes(2);
  });

  it('waits for remote dependency pending before resolving an exposed module', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './one': { import: './one.js' } as any,
        },
      }),
      { isBundled: true }
    );

    let resolveDependency!: () => void;
    const dependencyPending = new Promise<void>((resolve) => {
      resolveDependency = resolve;
    });
    const dynamicImport = vi.fn(() =>
      Promise.resolve({
        default: './one.js',
        __mf_remote_dependency_pending: dependencyPending,
      })
    );

    const exposes = await toRunnableModule(code)(
      undefined,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );

    let settled = false;
    const load = exposes['./one']().then((mod) => {
      settled = true;
      return mod;
    });
    await flushMicrotasks();

    expect(settled).toBe(false);

    resolveDependency();
    await expect(load).resolves.toMatchObject({ default: './one.js' });
    expect(settled).toBe(true);
  });

  it('rejects expose loading when remote dependency pending rejects', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './one': { import: './one.js' } as any,
        },
      }),
      { isBundled: true }
    );

    const dependencyError = new Error('remote dependency failed');
    const dynamicImport = vi.fn(() =>
      Promise.resolve({
        default: './one.js',
        __mf_remote_dependency_pending: Promise.reject(dependencyError),
      })
    );

    const exposes = await toRunnableModule(code)(
      undefined,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );

    await expect(exposes['./one']()).rejects.toBe(dependencyError);
  });

  it('rejects when a css asset fails to load before importing module', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './one': { import: './one.js' } as any,
        },
        bundleAllCSS: true as any,
      }),
      { isBundled: true }
    ).replace(
      `"${getExposesCssMapPlaceholder()}"`,
      JSON.stringify({
        './one': ['./broken.css'],
      })
    );

    const document = {
      head: {
        appendChild: vi.fn((link: any) => {
          queueMicrotask(() => link.onerror());
        }),
      },
      querySelector: vi.fn(() => null),
      createElement: vi.fn(() => ({
        setAttribute(name: string, value: string) {
          (this as any)[name] = value;
        },
        remove: vi.fn(),
      })),
    };
    const dynamicImport = vi.fn();

    const exposes = await toRunnableModule(code)(
      document,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );

    await expect(exposes['./one']()).rejects.toThrow(
      '[Module Federation] Failed to load CSS asset: file:///repo/broken.css'
    );
    expect(dynamicImport).not.toHaveBeenCalled();
  });

  it('allows a failed css asset to be retried on a later expose load', async () => {
    const code = generateExposes(
      getDefaultMockOptions({
        exposes: {
          './one': { import: './one.js' } as any,
        },
        bundleAllCSS: true as any,
      }),
      { isBundled: true }
    ).replace(
      `"${getExposesCssMapPlaceholder()}"`,
      JSON.stringify({
        './one': ['./retry.css'],
      })
    );

    let appendCount = 0;
    let activeLink: any;
    const document = {
      head: {
        appendChild: vi.fn((link: any) => {
          appendCount += 1;
          activeLink = link;
          queueMicrotask(() => (appendCount === 1 ? link.onerror() : link.onload()));
        }),
      },
      querySelector: vi.fn(() => activeLink ?? null),
      createElement: vi.fn(() => {
        const link: any = {
          setAttribute(name: string, value: string) {
            this[name] = value;
          },
          remove: vi.fn(() => {
            activeLink = undefined;
          }),
        };
        return link;
      }),
    };
    const dynamicImport = vi.fn(() => Promise.resolve({ default: './one.js' }));

    const exposes = await toRunnableModule(code)(
      document,
      URL,
      dynamicImport,
      'file:///repo/remoteEntry.js'
    );

    await expect(exposes['./one']()).rejects.toThrow('Failed to load CSS asset');
    await expect(exposes['./one']()).resolves.toMatchObject({ default: './one.js' });
    expect(document.head.appendChild).toHaveBeenCalledTimes(2);
    expect(dynamicImport).toHaveBeenCalledTimes(1);
  });
});
