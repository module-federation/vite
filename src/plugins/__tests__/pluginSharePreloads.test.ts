import type { ResolvedConfig, Rollup } from 'vite';
import { describe, expect, it } from 'vitest';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import {
  normalizeModuleFederationOptions,
  type ModuleFederationOptions,
} from '../../utils/normalizeModuleFederationOptions';
import {
  addUsedShares,
  getExposePreloadsPlaceholder,
  getSharePreloadsPlaceholder,
} from '../../virtualModules/virtualRemoteEntry';
import pluginSharePreloads from '../pluginSharePreloads';

function chunk(fileName: string, overrides: Partial<Rollup.RenderedChunk> = {}) {
  return {
    type: 'chunk',
    fileName,
    moduleIds: [],
    modules: {},
    imports: [],
    dynamicImports: [],
    ...overrides,
  };
}

function createInstance(
  name: string,
  shared: ModuleFederationOptions['shared'] = { alpha: {} },
  build: Partial<ResolvedConfig['build']> = {}
) {
  const options = normalizeModuleFederationOptions({ name, shared });
  addUsedShares('alpha', options);

  const plugin = pluginSharePreloads(options);
  callHook(plugin.configResolved, {} as never, { build } as ResolvedConfig);

  return { plugin, code: `const p = "${getSharePreloadsPlaceholder(options)}";` };
}

async function render(
  { plugin, code }: ReturnType<typeof createInstance>,
  entry: ReturnType<typeof chunk>,
  others: ReturnType<typeof chunk>[],
  { providerId = '/alpha.js', format = 'es', environment = undefined as object | undefined } = {}
) {
  const context = { environment, resolve: async () => ({ id: providerId }) };
  const chunks = Object.fromEntries([entry, ...others].map((file) => [file.fileName, file]));

  const result = await callHook(
    plugin.renderChunk,
    context as unknown as Rollup.PluginContext,
    code,
    entry as unknown as Rollup.RenderedChunk,
    { format } as Rollup.NormalizedOutputOptions,
    { chunks } as never
  );

  return (result as { code: string }).code;
}

describe('pluginSharePreloads', () => {
  it('lists the static imports of a provider that the entry has not loaded, relative to the entry', async () => {
    const code = await render(
      createInstance('remote'),
      chunk('remote/entry.js', { imports: ['assets/common.js'] }),
      [
        chunk('assets/common.js'),
        chunk('assets/alpha.js', {
          moduleIds: ['/alpha.js'],
          imports: ['assets/common.js', 'remote/alpha-core.js'],
        }),
        chunk('remote/alpha-core.js'),
      ]
    );

    expect(code).toBe('const p = {"alpha":["../assets/alpha.js","alpha-core.js"]};');
  });

  it('skips chunks that only hold extracted CSS', async () => {
    const code = await render(createInstance('remote'), chunk('entry.js'), [
      chunk('alpha.js', { moduleIds: ['/alpha.js'], imports: ['style.js', 'tokens.js'] }),
      chunk('style.js', {
        moduleIds: ['/style.css'],
        modules: { '/style.css': { renderedLength: 0 } as Rollup.RenderedModule },
      }),
      chunk('tokens.js', {
        moduleIds: ['/tokens.module.css'],
        modules: { '/tokens.module.css': { renderedLength: 20 } as Rollup.RenderedModule },
      }),
    ]);

    expect(code).toBe('const p = {"alpha":["alpha.js","tokens.js"]};');
  });

  it('does not walk the bundle for a consume-only share', async () => {
    const unrelated = chunk('unrelated.js');
    Object.defineProperty(unrelated, 'moduleIds', {
      get() {
        throw new Error('unexpected chunk scan');
      },
    });
    const instance = createInstance('remote', { alpha: { import: false } });
    expect(await render(instance, chunk('entry.js'), [unrelated])).toBe('const p = {};');
  });

  it('only fills the table of its own instance', async () => {
    const first = createInstance('first');
    const second = createInstance('second');
    const provider = chunk('alpha.js', { moduleIds: ['/alpha.js'] });

    expect(await render(first, chunk('first.js'), [provider])).toBe(
      'const p = {"alpha":["alpha.js"]};'
    );
    expect(
      await callHook(
        first.plugin.renderChunk,
        {} as Rollup.PluginContext,
        second.code,
        chunk('second.js') as unknown as Rollup.RenderedChunk,
        {} as Rollup.NormalizedOutputOptions,
        { chunks: {} } as never
      )
    ).toBeNull();
  });

  it.each([
    ['consume-only shares', { shared: { alpha: { import: false as const } } }],
    ['non-ES output', { format: 'system' }],
    ['disabled module preloading', { build: { modulePreload: false as const } }],
    [
      'an environment that disables module preloading',
      { environment: { config: { consumer: 'client', build: { modulePreload: false } } } },
    ],
    ['server builds', { build: { ssr: true } }],
    ['server environments', { environment: { config: { consumer: 'server', build: {} } } }],
  ])('leaves the table empty for %s', async (_name, { shared, build, ...context }: any) => {
    const code = await render(
      createInstance('remote', shared, build),
      chunk('entry.js'),
      [chunk('alpha.js', { moduleIds: ['/alpha.js'] })],
      context
    );

    expect(code).toBe('const p = {};');
  });

  describe('exposes', () => {
    async function renderExposes(
      entry: ReturnType<typeof chunk>,
      others: ReturnType<typeof chunk>[],
      build: Partial<ResolvedConfig['build']> = {}
    ) {
      const options = normalizeModuleFederationOptions({
        name: 'remote',
        exposes: { './Card': './Card.js', './Missing': './Missing.js' },
      });

      const plugin = pluginSharePreloads(options);
      callHook(plugin.configResolved, {} as never, { build } as ResolvedConfig);

      const resolve = async (source: string) =>
        source === './Card.js' ? { id: '/Card.js' } : null;

      const result = await callHook(
        plugin.renderChunk,
        { resolve } as unknown as Rollup.PluginContext,
        `const e = "${getExposePreloadsPlaceholder(options)}";`,
        entry as unknown as Rollup.RenderedChunk,
        { format: 'es' } as Rollup.NormalizedOutputOptions,
        {
          chunks: Object.fromEntries([entry, ...others].map((file) => [file.fileName, file])),
        } as never
      );

      return (result as { code: string }).code;
    }

    const entry = chunk('remote/entry.js', {
      imports: ['assets/common.js'],
      dynamicImports: ['assets/Card.js', 'assets/Other.js'],
    });

    const dependencies = [
      chunk('assets/common.js'),
      chunk('assets/Other.js'),
      chunk('assets/ui.js', { imports: ['assets/theme.js'], dynamicImports: ['assets/lazy.js'] }),
      chunk('assets/theme.js'),
      chunk('assets/lazy.js'),
    ];

    it.each([
      ['its facade', { facadeModuleId: '/Card.js' }],
      ['a chunk that contains it', { moduleIds: ['/ui.js', '/Card.js'] }],
    ])('lists the static imports of an expose imported through %s', async (_name, target) => {
      const code = await renderExposes(entry, [
        chunk('assets/Card.js', { imports: ['assets/common.js', 'assets/ui.js'], ...target }),
        ...dependencies,
      ]);

      expect(code).toBe(
        'const e = {"./Card":["../assets/Card.js","../assets/ui.js","../assets/theme.js"]};'
      );
    });

    it('skips chunks that only hold extracted CSS', async () => {
      const code = await renderExposes(entry, [
        chunk('assets/Card.js', {
          facadeModuleId: '/Card.js',
          imports: ['assets/style.js', 'assets/tokens.js'],
        }),
        chunk('assets/style.js', {
          moduleIds: ['/style.css'],
          modules: { '/style.css': { renderedLength: 0 } as Rollup.RenderedModule },
        }),
        chunk('assets/tokens.js', {
          moduleIds: ['/tokens.module.css'],
          modules: { '/tokens.module.css': { renderedLength: 20 } as Rollup.RenderedModule },
        }),
      ]);

      expect(code).toBe('const e = {"./Card":["../assets/Card.js","../assets/tokens.js"]};');
    });

    it('skips the local fallback of a share wrapper', async () => {
      const wrapper = 'assets/vue__loadShare__.js';
      const fallback = 'assets/vue__prebuild__.js';

      const code = await renderExposes(entry, [
        chunk('assets/Card.js', { facadeModuleId: '/Card.js', imports: [wrapper] }),
        chunk(wrapper, { imports: [fallback, 'assets/cjs.js', 'assets/common.js'] }),
        chunk(fallback),
        chunk('assets/cjs.js', { moduleIds: ['\0rolldown/runtime.js', '/vue.cjs'] }),
        chunk('assets/common.js'),
      ]);

      expect(code).toBe(`const e = {"./Card":["../assets/Card.js","../${wrapper}"]};`);
    });

    it('leaves the table empty when module preloading is disabled', async () => {
      const card = chunk('assets/Card.js', { facadeModuleId: '/Card.js' });

      expect(await renderExposes(entry, [card], { modulePreload: false })).toBe('const e = {};');
    });
  });
});
