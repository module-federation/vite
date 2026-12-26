import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import * as path from 'node:path';
import { tmpdir } from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedShared } from '../normalizeModuleFederationOptions';
import {
  createSharedSourceResolver,
  getSharedSourceFilter,
  isSharedEntryLookup,
  patchRolldownResolveOptionKeys,
  resolveInternally,
} from '../sharedSource';

function makeShared(keys: string[], shareConfig: Record<string, unknown> = {}): NormalizedShared {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      {
        name: key,
        version: '1.0.0',
        scope: 'default',
        from: '',
        shareConfig: { singleton: true, requiredVersion: '*', ...shareConfig },
      },
    ])
  ) as unknown as NormalizedShared;
}

describe('getSharedSourceFilter', () => {
  const passes = (shared: NormalizedShared, source: string) =>
    getSharedSourceFilter(shared).some((pattern) => pattern.test(source));

  it.each([
    ['react', 'react'],
    ['react', 'react/jsx-runtime'],
    ['vue', 'vue/dist/vue.esm-bundler.js'],
    ['@scope/ui/', '@scope/ui'],
    ['@scope/ui/', '@scope/ui/button'],
    ['./src/shared.js', './src/shared.js'],
    ['react', '/app/node_modules/react/index.js?v=1'],
    ['react', '../node_modules/react/index.js'],
    ['react', 'C:\\app\\node_modules\\react\\index.js'],
  ])('with %s shared, passes %s', (key, source) => {
    expect(passes(makeShared([key]), source)).toBe(true);
  });

  it('passes the configured request of an aliased share', () => {
    expect(passes(makeShared(['my-react'], { request: 'react' }), 'react')).toBe(true);
  });

  it.each(['./react', '../page.js', 'react-dom', 'lodash', '/app/src/react.js', '\0virtual:react'])(
    'with react shared, skips %s',
    (source) => {
      expect(passes(makeShared(['react']), source)).toBe(false);
    }
  );
});

describe('createSharedSourceResolver', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { force: true, recursive: true });
  });

  it('lets Vite resolve a shared package that is not installed under the project root', async () => {
    // e.g. `resolve.alias: { 'mf-test-vendored-only': '/vendor/node_modules/mf-test-vendored-only' }` with the package absent from the
    // project's node_modules, or a non-hoisted pnpm dependency. Node cannot find it from `root`,
    // but `context.resolve()` can; the exports pre-filter must not gate that lookup.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-shared-source-')));
    tempDirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host' }));

    const vendoredEntry = '/vendor/node_modules/mf-test-vendored-only/index.js';
    const resolve = vi.fn(async (id: string) => ({
      id: id === 'mf-test-vendored-only' ? vendoredEntry : id,
      external: false,
    }));
    const resolver = createSharedSourceResolver(makeShared(['mf-test-vendored-only']), () => ({
      root,
      conditions: [],
    }));

    await expect(resolver.resolve({ resolve } as any, vendoredEntry, {})).resolves.toBe(
      'mf-test-vendored-only'
    );
    expect(resolve).toHaveBeenCalledWith(
      'mf-test-vendored-only',
      path.join(root, 'package.json'),
      expect.anything()
    );
  });

  // rolldown <= 1.2.10 can mix up options when this.resolve() calls overlap.
  it('recognizes an entry lookup until the last overlapping lookup for it settles', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-shared-source-')));
    tempDirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host' }));

    const entry = '/vendor/node_modules/mf-test-lookup/index.js';
    const importer = path.join(root, 'package.json');
    const resolved = { id: entry, external: false };
    const settle: Array<() => void> = [];
    const resolve = vi.fn((id: string) =>
      id === entry
        ? new Promise((done) => settle.push(() => done(resolved)))
        : Promise.resolve(resolved)
    );
    const shared = makeShared(['mf-test-lookup']);
    const getConfig = () => ({ root, conditions: [] });
    // Two federation instances looking up the same entry.
    const results = Promise.all(
      [
        createSharedSourceResolver(shared, getConfig),
        createSharedSourceResolver(shared, getConfig),
      ].map((resolver) => resolver.resolve({ resolve } as any, entry, {}))
    );

    await vi.waitFor(() => expect(settle).toHaveLength(2));
    expect(isSharedEntryLookup(entry, importer)).toBe(true);
    settle[0]();
    await new Promise(setImmediate);
    expect(isSharedEntryLookup(entry, importer)).toBe(true);
    settle[1]();
    await expect(results).resolves.toEqual(['mf-test-lookup', 'mf-test-lookup']);
    expect(isSharedEntryLookup(entry, importer)).toBe(false);
  });

  it('recognizes a lookup re-resolved by an alias only while it is in flight', async () => {
    const aliased = '/vendor/node_modules/mf-test-alias/dist/runtime.js';
    const importer = '/app/package.json';
    let nestedOptions: any;
    let nestedIsLookup: boolean | undefined;
    // Like Vite's alias plugin: re-resolves the rewritten source, forwarding `custom`.
    const resolve = vi.fn(async (_id: string, from: string | undefined, options: any) => {
      nestedOptions = { custom: options.custom };
      nestedIsLookup = isSharedEntryLookup(aliased, from, nestedOptions);
      return { id: aliased, external: false };
    });

    await resolveInternally({ resolve } as any, 'mf-test-alias', importer);

    expect(nestedIsLookup).toBe(true);
    // A marker that outlives its lookup (e.g. leaked onto a real import) is not trusted.
    expect(isSharedEntryLookup(aliased, importer, nestedOptions)).toBe(false);
  });

  it.each([
    ['lib/', 'lib'],
    ['buffer/', 'buffer/'],
  ])('resolves %s under a prefix share to %s', async (source, expected) => {
    const resolver = createSharedSourceResolver(makeShared([source]), () => ({
      root: '/repo',
      conditions: [],
    }));
    const context = { resolve: async (id: string) => ({ id }) } as never;
    expect(await resolver.resolve(context, source)).toBe(expected);
  });

  it('matches an aliased share by its request, not its property name', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-shared-source-')));
    tempDirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host' }));

    const entry = '/vendor/node_modules/mf-test-aliased/index.js';
    const resolve = vi.fn(async (id: string) => ({
      id: id === 'mf-test-aliased' ? entry : id,
      external: false,
    }));
    const shared = makeShared(['my-aliased'], {
      import: 'mf-test-aliased',
      request: 'mf-test-aliased',
      shareKey: 'mf-test-aliased',
    });
    const resolver = createSharedSourceResolver(shared, () => ({ root, conditions: [] }));

    await expect(resolver.resolve({ resolve } as any, entry, {})).resolves.toBe('mf-test-aliased');
  });

  it('skips Vite resolution for a subpath the installed package does not export', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-shared-source-')));
    tempDirs.push(root);
    const packageDir = path.join(root, 'node_modules', 'mf-test-private-subpath');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host' }));
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: 'mf-test-private-subpath', exports: { '.': './index.js' } })
    );

    const source = path.join(packageDir, 'internal', 'file.js');
    const resolve = vi.fn(async (id: string) => ({ id, external: false }));
    const resolver = createSharedSourceResolver(
      makeShared(['mf-test-private-subpath/internal/file.js']),
      () => ({ root, conditions: [] })
    );

    await expect(resolver.resolve({ resolve } as any, source, {})).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalledWith(
      'mf-test-private-subpath/internal/file.js',
      expect.anything(),
      expect.anything()
    );
  });

  it('matches an entry a directory-remapping package publishes under another name', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-shared-source-')));
    tempDirs.push(root);
    const packageDir = path.join(root, 'node_modules', 'mf-test-remap');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host' }));
    mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
    writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({
        name: 'mf-test-remap',
        exports: { './*.js': { import: './dist/*.js' }, './*': { import: './dist/*.js' } },
      })
    );
    const file = path.join(packageDir, 'dist', 'button.js');
    writeFileSync(file, 'export default 1;');

    // The file is only importable as `mf-test-remap/button.js`; `mf-test-remap/dist/button.js`
    // would resolve to ./dist/dist/button.js, which the package does not publish.
    const resolve = vi.fn(async (id: string) => ({
      id: id === 'mf-test-remap/button.js' ? file : id,
      external: false,
    }));
    const resolver = createSharedSourceResolver(makeShared(['mf-test-remap/']), () => ({
      root,
      conditions: ['import'],
    }));

    await expect(resolver.resolve({ resolve } as any, file, {})).resolves.toBe(
      'mf-test-remap/button.js'
    );
    // The path-derived specifier must never be probed: a failed probe can be rewritten by another
    // resolver into a specifier that still falls under the shared prefix.
    expect(resolve).not.toHaveBeenCalledWith(
      'mf-test-remap/dist/button.js',
      expect.anything(),
      expect.anything()
    );
  });

  it('does not match different node_modules roots unless suffix matching is enabled', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-vite-shared-source-')));
    tempDirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host' }));

    const source = '/consumer/node_modules/mf-test-suffix-match/index.js';
    const provider = '/provider/node_modules/mf-test-suffix-match/index.js';
    const resolve = vi.fn(async (id: string) => ({
      id: id === 'mf-test-suffix-match' ? provider : id,
      external: false,
    }));

    const withoutOptIn = createSharedSourceResolver(makeShared(['mf-test-suffix-match']), () => ({
      root,
      conditions: [],
    }));
    await expect(withoutOptIn.resolve({ resolve } as any, source, {})).resolves.toBeUndefined();

    const withOptIn = createSharedSourceResolver(
      makeShared(['mf-test-suffix-match'], { allowNodeModulesSuffixMatch: true }),
      () => ({ root, conditions: [] })
    );
    await expect(withOptIn.resolve({ resolve } as any, source, {})).resolves.toBe(
      'mf-test-suffix-match'
    );
  });
});

describe('patchRolldownResolveOptionKeys', () => {
  // Mirrors rolldown's PluginContextData, which keys saved options by the map's size.
  const makeData = () => {
    const resolveOptionsMap = new Map<number, unknown>();
    return {
      resolveOptionsMap,
      saveResolveOptions(options: unknown) {
        const index = resolveOptionsMap.size;
        resolveOptionsMap.set(index, options);
        return index;
      },
    };
  };
  const overlap = (data: ReturnType<typeof makeData>) => {
    const a = data.saveResolveOptions('a');
    const b = data.saveResolveOptions('b');
    data.resolveOptionsMap.delete(a);
    data.saveResolveOptions('c');
    return data.resolveOptionsMap.get(b);
  };

  it('keeps an in-flight call its own options when an earlier one settles', () => {
    expect(overlap(makeData())).toBe('c');
    const data = makeData();
    patchRolldownResolveOptionKeys({ data });
    expect(overlap(data)).toBe('b');
  });

  it('leaves contexts without rolldown internals alone', () => {
    expect(() => patchRolldownResolveOptionKeys({})).not.toThrow();
    expect(() => patchRolldownResolveOptionKeys(undefined)).not.toThrow();
  });
});
