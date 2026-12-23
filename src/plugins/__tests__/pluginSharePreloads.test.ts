import type { ResolvedConfig, Rollup } from 'vite';
import { describe, expect, it } from 'vitest';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import {
  normalizeModuleFederationOptions,
  type ModuleFederationOptions,
} from '../../utils/normalizeModuleFederationOptions';
import {
  addUsedShares,
  getSharePreloadsPlaceholder,
} from '../../virtualModules/virtualRemoteEntry';
import pluginSharePreloads from '../pluginSharePreloads';

function chunk(fileName: string, overrides: Partial<Rollup.RenderedChunk> = {}) {
  return { type: 'chunk', fileName, moduleIds: [], modules: {}, imports: [], ...overrides };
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
});
