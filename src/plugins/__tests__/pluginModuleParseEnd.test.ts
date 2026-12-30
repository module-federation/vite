import { stat } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { build as viteBuild } from 'vite';
import pluginModuleParseEnd, { createModuleParseController } from '../pluginModuleParseEnd';
import { pkg } from '../../utils/__tests__/tempProject';
import { buildApp } from '../../utils/__tests__/viteHarness';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { isSharedEntryLookup } from '../../utils/sharedSource';

function getParsePlugins(
  excludeFn: (id: string) => boolean,
  exposedModuleImports?: string[],
  moduleParseIdleTimeout?: number
) {
  const controller = createModuleParseController();
  const plugins = pluginModuleParseEnd(
    excludeFn,
    {
      moduleParseTimeout: 10,
      moduleParseIdleTimeout,
      exposedModuleImports,
    },
    controller
  );

  const parseStart = plugins.find((plugin) => plugin.name === 'parseStart');
  const parseEnd = plugins.find((plugin) => plugin.name === 'parseEnd');
  if (!parseStart || !parseEnd) throw new Error('parse plugins not found');
  // Otherwise the idle timer of an open barrier warns during a later test.
  onTestFinished(() => controller.resolve?.({ complete: false, reason: 'build-end' }));
  return { controller, parseStart, parseEnd };
}

async function resolvesQuickly(promise: Promise<unknown>, timeout = 25) {
  return Promise.race([
    promise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), timeout)),
  ]);
}

describe('pluginModuleParseEnd', () => {
  it('resolves parsePromise on buildEnd', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.buildEnd, ctx);

    expect(await controller.parsePromise).toEqual({ complete: false, reason: 'build-end' });
  });

  it('marks an idle-timeout barrier result as incomplete', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { controller, parseStart } = getParsePlugins(() => false, undefined, 0.001);

      callHook(parseStart.buildStart, {} as any, undefined as never);
      // Other plugins' buildStart work is not idle time (#1439).
      expect(await resolvesQuickly(controller.parsePromise)).toBe(false);
      callHook(parseStart.load, {} as any, '/src/main.ts');

      expect(await controller.parsePromise).toEqual({
        complete: false,
        reason: 'idle-timeout',
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not wait for excluded load-share or prebuild ids', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(
      (id) => id.includes('__loadShare__') || id.includes('__prebuild__')
    );
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, 'virtual:mf:app__loadShare__react__loadShare__.js');
    callHook(parseStart.load, ctx, 'virtual:mf:app__prebuild__react__prebuild__.js');
    callHook(parseStart.load, ctx, '/src/main.ts');

    callHook(parseEnd.moduleParsed, ctx, { id: '/src/main.ts' } as never);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('settles when an excluded barrier module loads after the graph completes', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins((id) =>
      id.includes('__loadShare__')
    );
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, { id: '/src/main.ts' } as never);
    callHook(parseStart.load, ctx, 'virtual:mf:app__loadShare__react__loadShare__.js');

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('does not settle an empty graph just because an excluded module loads', async () => {
    const { controller, parseStart } = getParsePlugins((id) => id.includes('__loadShare__'));
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, 'virtual:mf:app__loadShare__react__loadShare__.js');

    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);
  });

  it('settles when parsed modules are a superset of tracked loads', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, { id: '/virtual/internal.ts' } as never);
    callHook(parseEnd.moduleParsed, ctx, { id: '/src/main.ts' } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('waits for imported children discovered when an entry is parsed', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = { getModuleInfo: () => undefined } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['/src/child.ts'],
      dynamicallyImportedIds: [],
      importedIdResolutions: [{ id: '/src/child.ts', external: false }],
      dynamicallyImportedIdResolutions: [],
    } as never);
    callHook(parseStart.load, ctx, '/src/child.ts');
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/child.ts',
      importedIds: [],
      dynamicallyImportedIds: [],
      importedIdResolutions: [],
      dynamicallyImportedIdResolutions: [],
    } as never);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('does not wait for imports of a module only preloaded by this.load', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {} as any;
    const parsed = (id: string, isEntry: boolean, imports: string[] = []) =>
      callHook(parseEnd.moduleParsed, ctx, {
        id,
        isEntry,
        importedIds: imports,
        dynamicallyImportedIds: [],
        importedIdResolutions: imports.map((child) => ({ id: child, external: false })),
        dynamicallyImportedIdResolutions: [],
      } as never);

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    parsed('/src/main.ts', true);
    // Rollup's CommonJS plugin preloads a CJS file to inspect it; Rollup never
    // loads that file's imports unless a graph module imports the file.
    callHook(parseStart.load, ctx, '/nm/react/jsx-dev-runtime.js');
    parsed('/nm/react/jsx-dev-runtime.js', false, [
      '\0/nm/react/jsx-dev-runtime.js?commonjs-module',
    ]);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('waits for imports of a preloaded module once the graph imports it', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {} as any;
    const parsed = (id: string, isEntry: boolean, imports: string[] = []) =>
      callHook(parseEnd.moduleParsed, ctx, {
        id,
        isEntry,
        importedIds: imports,
        dynamicallyImportedIds: [],
        importedIdResolutions: imports.map((child) => ({ id: child, external: false })),
        dynamicallyImportedIdResolutions: [],
      } as never);

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/nm/lib.js');
    parsed('/nm/lib.js', false, ['/nm/lib-dep.js']);
    callHook(parseStart.load, ctx, '/src/main.ts');
    parsed('/src/main.ts', true, ['/nm/lib.js']);
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseStart.load, ctx, '/nm/lib-dep.js');
    parsed('/nm/lib-dep.js', false);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('tracks resolved imported ids when resolution metadata is unavailable', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {
      getModuleInfo: () => ({ isExternal: false }),
    } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['/src/late-child.ts'],
      dynamicallyImportedIds: [],
    } as never);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseStart.load, ctx, '/src/late-child.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/late-child.ts',
      importedIds: [],
      dynamicallyImportedIds: [],
    } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('tracks imported ids that have no ModuleInfo yet when resolution metadata is unavailable', async () => {
    // Rolldown reports neither importedIdResolutions nor a ModuleInfo for a child it has
    // resolved but not loaded yet. The child's own load may never reach parseStart either:
    // an earlier plugin can answer it first.
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {
      getModuleInfo: () => null,
      resolve: async () => ({ id: '/src/late-child.ts', external: false }),
    } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['/src/late-child.ts'],
      dynamicallyImportedIds: [],
    } as never);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/late-child.ts',
      importedIds: [],
      dynamicallyImportedIds: [],
    } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('probes externals as internal resolves so share hooks ignore them', async () => {
    vi.useFakeTimers();
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const resolve = vi.fn(async () => ({ id: '/src/child.ts', external: false }));
    const ctx = { getModuleInfo: () => null, resolve } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['/src/child.ts'],
      dynamicallyImportedIds: [],
    } as never);
    vi.runOnlyPendingTimers();
    vi.useRealTimers();

    expect(resolve).toHaveBeenCalledWith('/src/child.ts', '/src/main.ts', {
      custom: { __mfSharedEntryLookupImporter: '/src/main.ts' },
      skipSelf: true,
    });
    expect(isSharedEntryLookup('/src/child.ts', '/src/main.ts')).toBe(true);
    await Promise.resolve();
    expect(isSharedEntryLookup('/src/child.ts', '/src/main.ts')).toBe(false);
    expect(controller.externalSet.has('/src/child.ts')).toBe(false);
  });

  it('does not probe imports that parse before the settle delay', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const resolve = vi.fn(async () => ({ id: '/src/child.ts', external: false }));
    const ctx = { getModuleInfo: () => null, resolve } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    for (const [id, importedIds] of [
      ['/src/main.ts', ['/src/child.ts']],
      ['/src/child.ts', []],
    ] as const) {
      callHook(parseStart.load, ctx, id);
      callHook(parseEnd.moduleParsed, ctx, {
        id,
        importedIds,
        dynamicallyImportedIds: [],
      } as never);
    }

    expect(await controller.parsePromise).toEqual({ complete: true, reason: 'graph-complete' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('does not wait for external dependencies discovered during parsing', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['external-package'],
      dynamicallyImportedIds: [],
      importedIdResolutions: [{ id: 'external-package', external: true }],
      dynamicallyImportedIdResolutions: [],
    } as never);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('completes when the only pending ids are externals reported with a ModuleInfo stub', async () => {
    // Rolldown returns a ModuleInfo for external ids without an `isExternal`
    // marker, so the id has to be resolved again to find out.
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {
      getModuleInfo: () => ({ id: 'react', code: null }),
      resolve: async () => ({ id: 'react', external: true }),
    } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['react'],
      dynamicallyImportedIds: [],
    } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('filters configured externals that bypass resolveId hooks', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = { getModuleInfo: () => ({ id: 'react', code: null }) } as any;

    callHook(parseStart.configResolved, ctx, {
      build: { rollupOptions: { external: [/^react$/] } },
    } as never);
    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['react'],
      dynamicallyImportedIds: [],
    } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('keeps waiting for an internal id after slow resolution', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {
      getModuleInfo: () => ({ id: '/src/late-child.ts', code: null }),
      resolve: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { id: '/src/late-child.ts', external: false };
      },
    } as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/main.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/main.ts',
      importedIds: ['/src/late-child.ts'],
      dynamicallyImportedIds: [],
    } as never);

    callHook(parseStart.load, ctx, '/src/late-child.ts');

    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/late-child.ts',
      importedIds: [],
      dynamicallyImportedIds: [],
    } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('tracks children of the excluded virtual exposes module', async () => {
    const virtualExposesId = 'virtual:mf:exposes';
    const { controller, parseStart, parseEnd } = getParsePlugins((id) =>
      id.includes(virtualExposesId)
    );
    const ctx = {} as any;

    callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, virtualExposesId);
    callHook(parseEnd.moduleParsed, ctx, {
      id: `\0${virtualExposesId}`,
      importedIds: [],
      dynamicallyImportedIds: ['/src/expose-a.ts', '/src/expose-b.ts'],
      importedIdResolutions: [],
      dynamicallyImportedIdResolutions: [
        { id: '/src/expose-a.ts', external: false },
        { id: '/src/expose-b.ts', external: false },
      ],
    } as never);
    for (const id of ['/src/expose-a.ts', '/src/expose-b.ts']) {
      callHook(parseStart.load, ctx, id);
    }
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    for (const id of ['/src/expose-a.ts', '/src/expose-b.ts']) {
      callHook(parseEnd.moduleParsed, ctx, {
        id,
        importedIds: [],
        dynamicallyImportedIds: [],
        importedIdResolutions: [],
        dynamicallyImportedIdResolutions: [],
      } as never);
    }

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('waits for configured expose entries even before Rollup loads them', async () => {
    const childId = '/src/expose.ts';
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false, ['./src/expose.ts']);
    const ctx = {
      resolve: async (id: string) => ({ id: id === './src/expose.ts' ? childId : id }),
    } as any;

    await callHook(parseStart.buildStart, ctx, undefined as never);
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseStart.load, ctx, childId);
    callHook(parseEnd.moduleParsed, ctx, {
      id: childId,
      importedIds: [],
      dynamicallyImportedIds: [],
      importedIdResolutions: [],
      dynamicallyImportedIdResolutions: [],
    } as never);

    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('does not complete on an emitted chunk while the entries are still being resolved', async () => {
    const exposeId = '/src/expose.ts';
    const emittedId = '/emitted.js';
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false, ['./src/expose.ts']);
    let finishResolve!: () => void;
    const resolving = new Promise<void>((resolve) => (finishResolve = resolve));
    const ctx = {
      resolve: async () => {
        await resolving;
        return { id: exposeId };
      },
    } as any;
    const parse = (id: string) => {
      callHook(parseStart.load, ctx, id);
      callHook(parseEnd.moduleParsed, ctx, {
        id,
        importedIds: [],
        dynamicallyImportedIds: [],
        importedIdResolutions: [],
        dynamicallyImportedIdResolutions: [],
      } as never);
    };

    const buildStart = callHook(parseStart.buildStart, ctx, undefined as never);
    // Another plugin's emitted chunk loads and parses before the entries are seeded.
    parse(emittedId);
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    finishResolve();
    await buildStart;
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    parse(exposeId);
    expect(await resolvesQuickly(controller.parsePromise)).toBe(true);
  });

  it('seeds a relative expose that only resolves from the project root', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false, ['./src/expose.ts']);
    const ctx = {
      resolve: async (id: string) => (id === '/root/src/expose.ts' ? { id } : null),
    } as any;

    callHook(parseStart.configResolved, ctx, {
      root: '/root',
      build: { rollupOptions: {} },
    } as never);
    await callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/emitted.js');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/emitted.js',
      importedIds: [],
      dynamicallyImportedIds: [],
      importedIdResolutions: [],
      dynamicallyImportedIdResolutions: [],
    } as never);

    expect(controller.parseStartSet.has('/root/src/expose.ts')).toBe(true);
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);
  });

  it('isolates parse completion across plugin instances', async () => {
    const {
      controller: firstController,
      parseStart: firstStart,
      parseEnd: firstEnd,
    } = getParsePlugins(() => false);
    const {
      controller: secondController,
      parseStart: secondStart,
      parseEnd: secondEnd,
    } = getParsePlugins(() => false);
    const ctx = {} as any;

    await callHook(firstStart.buildStart, ctx, undefined as never);
    await callHook(secondStart.buildStart, ctx, undefined as never);
    callHook(firstStart.load, ctx, '/src/first.ts');
    callHook(firstEnd.moduleParsed, ctx, { id: '/src/first.ts' } as never);

    expect(await firstController.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
    expect(await resolvesQuickly(secondController.parsePromise)).toBe(false);

    callHook(secondStart.load, ctx, '/src/second.ts');
    callHook(secondEnd.moduleParsed, ctx, { id: '/src/second.ts' } as never);
    expect(await secondController.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('waits for every bundler input before it is loaded', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {
      resolve: async (id: string) => ({ id: `/resolved/${id}` }),
    } as any;

    await callHook(parseStart.buildStart, ctx, {
      input: { first: 'src/first.ts', second: 'src/second.ts' },
    } as never);

    callHook(parseStart.load, ctx, '/resolved/src/first.ts');
    callHook(parseEnd.moduleParsed, ctx, { id: '/resolved/src/first.ts' } as never);
    expect(await resolvesQuickly(controller.parsePromise)).toBe(false);

    callHook(parseStart.load, ctx, '/resolved/src/second.ts');
    callHook(parseEnd.moduleParsed, ctx, { id: '/resolved/src/second.ts' } as never);
    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('resets parse state between consecutive builds', async () => {
    const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
    const ctx = {} as any;

    await callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/first-build.ts');
    callHook(parseEnd.buildEnd, ctx);
    expect(await controller.parsePromise).toEqual({
      complete: false,
      reason: 'build-end',
    });

    await callHook(parseStart.buildStart, ctx, undefined as never);
    callHook(parseStart.load, ctx, '/src/second-build.ts');
    callHook(parseEnd.moduleParsed, ctx, {
      id: '/src/second-build.ts',
      importedIds: [],
      dynamicallyImportedIds: [],
      importedIdResolutions: [],
      dynamicallyImportedIdResolutions: [],
    } as never);

    expect(await controller.parsePromise).toEqual({
      complete: true,
      reason: 'graph-complete',
    });
  });

  it('waits for child transforms in a real Vite module graph without resolution metadata', async () => {
    const controller = createModuleParseController();
    const parsePlugins = pluginModuleParseEnd(
      () => false,
      {
        moduleParseTimeout: 0,
      },
      controller
    );
    let childTransformed = false;
    let resolvedBeforeChild = false;

    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        ...parsePlugins,
        {
          name: 'parse-barrier-vite-probe',
          buildStart() {
            void controller.parsePromise.then(() => {
              resolvedBeforeChild = !childTransformed;
            });
          },
          resolveId(id) {
            if (id === 'virtual:parse-entry' || id === 'virtual:parse-child') return `\0${id}`;
          },
          async load(id) {
            if (id === '\0virtual:parse-entry') {
              return 'import "virtual:parse-child"; export const entry = true;';
            }
            if (id === '\0virtual:parse-child') {
              await new Promise((resolve) => setTimeout(resolve, 5));
              return 'export const child = true;';
            }
          },
          transform(_code, id) {
            if (id === '\0virtual:parse-child') childTransformed = true;
          },
        },
      ],
      build: {
        write: false,
        minify: false,
        rollupOptions: { input: 'virtual:parse-entry' },
      },
    });
    await Promise.resolve();

    expect(childTransformed).toBe(true);
    expect(resolvedBeforeChild).toBe(false);
  });

  it('waits for a child whose load an earlier plugin answers late in a real Vite module graph', async () => {
    const controller = createModuleParseController();
    const parsePlugins = pluginModuleParseEnd(
      () => false,
      {
        moduleParseTimeout: 0,
      },
      controller
    );
    let childTransformed = false;
    let resolvedBeforeChild = false;

    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          // Ordered before parseStart, so the tracker never sees the child's load.
          name: 'parse-barrier-late-loader',
          enforce: 'pre',
          resolveId(id) {
            if (id === 'virtual:parse-entry' || id === 'virtual:parse-child') return `\0${id}`;
          },
          async load(id) {
            if (id === '\0virtual:parse-entry') {
              return 'import "virtual:parse-child"; export const entry = true;';
            }
            if (id === '\0virtual:parse-child') {
              // Longer than the tracker's settle delay.
              await new Promise((resolve) => setTimeout(resolve, 50));
              return 'export const child = true;';
            }
          },
          transform(_code, id) {
            if (id === '\0virtual:parse-child') childTransformed = true;
          },
        },
        ...parsePlugins,
        {
          // After parseStart, whose buildStart replaces parsePromise.
          name: 'parse-barrier-observer',
          buildStart() {
            void controller.parsePromise.then(() => {
              resolvedBeforeChild = !childTransformed;
            });
          },
        },
      ],
      build: {
        write: false,
        minify: false,
        rollupOptions: { input: 'virtual:parse-entry' },
      },
    });
    await Promise.resolve();

    expect(childTransformed).toBe(true);
    expect(resolvedBeforeChild).toBe(false);
  });

  it('waits for the default index.html entry when an exposed module finishes first', async () => {
    const root = path.resolve(__dirname, '../../../integration/fixtures/shared-remote');
    const controller = createModuleParseController();
    let entryParsed = false;
    let resolvedBeforeEntry = false;

    await viteBuild({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'parse-barrier-late-html',
          enforce: 'pre',
          buildStart() {
            this.emitFile({ type: 'chunk', id: path.join(root, 'exposed-module.js') });
          },
          async load(id) {
            // Longer than the tracker's settle delay.
            if (id.endsWith('index.html')) await new Promise((resolve) => setTimeout(resolve, 50));
          },
          moduleParsed(module) {
            if (module.id.endsWith('/entry.js')) entryParsed = true;
          },
        },
        ...pluginModuleParseEnd(
          () => false,
          { moduleParseTimeout: 0, exposedModuleImports: ['./exposed-module.js'] },
          controller
        ),
        {
          name: 'parse-barrier-observer',
          buildStart() {
            void controller.parsePromise.then(() => {
              resolvedBeforeEntry = !entryParsed;
            });
          },
        },
      ],
      build: { write: false, minify: false },
    });
    await Promise.resolve();

    expect(entryParsed).toBe(true);
    expect(resolvedBeforeEntry).toBe(false);
  });

  describe('failed builds', () => {
    const project = (bad: string, dep = 'export const a = 1;') => ({
      files: {
        ...pkg('dep', { main: 'index.js' }, { 'index.js': dep }),
        'src/main.js': 'import { a } from "dep"; import "./bad.js"; console.log(a);',
        'src/bad.js': bad,
      },
      federation: {
        exposes: { './main': './src/main.js' },
        moduleParseIdleTimeout: 10,
        shared: { dep: { singleton: true, import: false as const } },
      },
    });
    const input = { build: { rollupOptions: { input: 'src/main.js' } } };
    const failing = (hook: 'load' | 'transform') => ({
      plugins: [
        {
          name: 'fail',
          [hook]: (...args: string[]) => {
            if (args.at(hook === 'load' ? 0 : 1)?.endsWith('bad.js')) throw new Error('boom');
          },
        },
      ],
    });

    // Rolldown holds an error back until the barrier opens.
    it.each([
      ['a syntax error', 'const = ;', {}, /Unexpected token/],
      ['a missing import', 'import "./missing.js";', {}, /missing\.js/],
      ['a missing package', 'import "missing-package";', {}, /missing-package/],
      ['a plugin that fails to load', '', failing('load'), /boom/],
      [
        'an earlier plugin that fails to load',
        '',
        {
          plugins: [
            {
              name: 'fail',
              load: { order: 'pre' as const, handler: failing('load').plugins[0].load },
            },
          ],
        },
        /boom/,
      ],
      ['a plugin that fails to transform', '', failing('transform'), /boom/],
    ])('reports %s without waiting for the idle timeout', async (_, bad, vite, message) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const start = Date.now();

      await expect(buildApp({ ...project(bad), vite: { ...vite, ...input } })).rejects.toThrow(
        message
      );

      expect(Date.now() - start).toBeLessThan(5000);
      expect(warn).not.toHaveBeenCalled();
    });

    it('builds with a missing package that the config allows', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());

      await buildApp({
        ...project('import "missing-package";'),
        vite: { build: { rollupOptions: { input: 'src/main.js', onwarn() {} } } },
      });

      expect(warn).not.toHaveBeenCalled();
    });

    it('keeps waiting for a slow virtual module', async () => {
      const virtual = {
        name: 'virtual',
        resolveId: (id: string) => (id === 'virtual-module' ? '\0virtual-module' : null),
        async load(id: string) {
          if (id !== '\0virtual-module') return;
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return 'import { b } from "dep"; console.log(b);';
        },
      };
      const options = project(
        'import "virtual-module";',
        'export const a = 1; export const b = 2;'
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());

      await buildApp({ ...options, vite: { plugins: [virtual], ...input } });

      expect(warn).not.toHaveBeenCalled();
    });

    // Rolldown settles `this.load` before it calls the `moduleParsed` hooks.
    it('warns when a slow moduleParsed hook looks like a failure', async () => {
      const slow = {
        name: 'slow',
        enforce: 'pre' as const,
        async moduleParsed({ id }: { id: string }) {
          if (id.endsWith('bad.js')) await new Promise((resolve) => setTimeout(resolve, 700));
        },
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());

      await buildApp({ ...project(''), vite: { plugins: [slow], ...input } });

      expect(warn.mock.calls).toEqual([
        [expect.stringContaining('discarded (reason: unparsed-module)')],
      ]);
    });

    it('waits for a moduleParsed call that a blocked event loop delays', async () => {
      const id = '/src/entry.ts';
      const { controller, parseStart, parseEnd } = getParsePlugins(() => false);
      const load = () =>
        new Promise((resolve) =>
          setImmediate(() => {
            resolve(null);
            // Like the calls from Rolldown's threads, this runs after the timers that are due.
            stat(__filename, () => callHook(parseEnd.moduleParsed, ctx, { id } as never));
            setImmediate(() => {
              const end = Date.now() + 400;
              while (Date.now() < end);
            });
          })
        );
      const ctx = { meta: { rolldownVersion: '1.0.0' }, resolve: async () => null, load } as never;
      await callHook(parseStart.buildStart, ctx, {} as never);
      callHook(parseStart.load, ctx, id);

      expect(await controller.parsePromise).toEqual({ complete: true, reason: 'graph-complete' });
    });

    it('keeps waiting for a slow module', async () => {
      const slow = {
        name: 'slow',
        async transform(_code: string, id: string) {
          if (!id.endsWith('bad.js')) return;
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return 'import { b } from "dep"; console.log(b);';
        },
      };
      const options = project('', 'export const a = 1; export const b = 2;');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());

      await buildApp({ ...options, vite: { plugins: [slow], ...input } });

      // An incomplete analysis would be discarded with a warning.
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
