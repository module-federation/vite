import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { isRollupChunk } from './helpers/assertions';
import { buildFixture, FIXTURES } from './helpers/build';
import { findChunk, getAllChunkCode, parseManifest } from './helpers/matchers';

const SHARED_BASE_MF_OPTIONS = {
  name: 'sharedRemote',
  filename: 'remoteEntry.js',
  exposes: {
    './exposed': resolve(FIXTURES, 'shared-remote', 'exposed-module.js'),
  },
  dts: false,
} satisfies Partial<ModuleFederationOptions>;

function getHostProvidedExportAccessPattern(exportName: string) {
  // Rollup may append a numeric suffix when the generated helper parameter
  // conflicts with the outer exportModule binding.
  return new RegExp(`\\bexportModule\\d*\\["${exportName}"\\]`);
}

describe('shared dependencies', () => {
  it('routes shared dep through loadShare()', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: { ...SHARED_BASE_MF_OPTIONS, shared: { 'mock-shared-dep': {} } },
    });
    const allCode = getAllChunkCode(output);
    expect(allCode).toContain('loadShare');
    expect(allCode).toContain('mock-shared-dep');
  });

  it('keeps remoteEntry free of eager loadShare imports', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: { ...SHARED_BASE_MF_OPTIONS, shared: { 'mock-shared-dep': {} } },
    });
    const remoteEntry = findChunk(output, 'remoteEntry');
    expect(remoteEntry).toBeDefined();
    expect(remoteEntry!.imports.some((file) => file.includes('__loadShare__'))).toBe(false);
    expect(remoteEntry!.code).not.toMatch(/^import .*__loadShare__/m);
    expect(remoteEntry!.code).not.toMatch(/^import .*virtualExposes/m);
  });

  it('writes singleton config into remoteEntry', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        shared: { 'mock-shared-dep': { singleton: true } },
      },
    });
    const localSharedImportMap = findChunk(output, 'localSharedImportMap');
    expect(localSharedImportMap).toBeDefined();
    // Vite minifies `true` to `!0`, so match either form
    expect(localSharedImportMap!.code).toContain('singleton: true');
  });

  it('writes requiredVersion into remoteEntry', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        shared: { 'mock-shared-dep': { requiredVersion: '^2.0.0' } },
      },
    });
    const localSharedImportMap = findChunk(output, 'localSharedImportMap');
    expect(localSharedImportMap).toBeDefined();
    expect(localSharedImportMap!.code).toContain('^2.0.0');
  });

  it('generates host-must-provide error when import is false', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        shared: { 'mock-shared-dep': { import: false } },
      },
    });
    const localSharedImportMap = findChunk(output, 'localSharedImportMap');
    expect(localSharedImportMap).toBeDefined();
    // virtualRemoteEntry.ts:52 — throw in importMap when import === false
    expect(localSharedImportMap!.code).toContain('must be provided by host');
    // virtualRemoteEntry.ts:94 — shareConfig includes import: false
    // Vite minifies `false` to `!1`, so match either form
    expect(localSharedImportMap!.code).toContain('import: false');
  });

  it('does not bundle an import:false share through one of its unshared subpaths', async () => {
    // Same shape as `react/compiler-runtime`: the public subpath only re-exports an internal
    // file, and that file requires the package root.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-consume-only-subpath-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const files = {
      'index.html': '',
      'expose.js': "import { read } from 'host-lib/sub';\nexport const value = () => read();\n",
      'node_modules/host-lib/package.json': JSON.stringify({
        name: 'host-lib',
        version: '1.0.0',
        exports: { '.': './index.js', './sub': './sub.js' },
      }),
      'node_modules/host-lib/index.js': "exports.state = 'host-lib-root-source';\n",
      'node_modules/host-lib/sub.js': "module.exports = require('./cjs/sub.js');\n",
      'node_modules/host-lib/cjs/sub.js':
        "const lib = require('host-lib');\nexports.read = () => lib.state;\n",
    };
    for (const [file, code] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), code);
    }
    const buildRemote = async (shareConfig: { import?: false }) =>
      getAllChunkCode(
        await buildFixture({
          mfOptions: {
            ...SHARED_BASE_MF_OPTIONS,
            exposes: { './exposed': join(root, 'expose.js') },
            shared: { 'host-lib': { singleton: true, ...shareConfig } },
          },
          viteConfig: { root },
        })
      );

    expect(await buildRemote({})).toContain('host-lib-root-source');
    expect(await buildRemote({ import: false })).not.toContain('host-lib-root-source');

    // An ES import that already waits for the export analysis must not deadlock with the require.
    writeFileSync(
      join(root, 'expose.js'),
      "import { state } from 'host-lib';\nimport { read } from 'host-lib/sub';\nexport const value = () => state + read();\n"
    );
    expect(await buildRemote({ import: false })).not.toContain('host-lib-root-source');
  });

  it('supports import:false named imports with runtime-registered host shares', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        shared: { 'mock-shared-dep': { import: false, singleton: true } },
      },
    });

    const allCode = getAllChunkCode(output);
    const remoteEntry = findChunk(output, 'remoteEntry');
    const loadShare = output.output
      .filter(isRollupChunk)
      .find(
        (chunk) =>
          chunk.code.includes('__mfReadSharedCache') &&
          chunk.code.includes('default:mock-shared-dep')
      );

    expect(remoteEntry).toBeDefined();
    expect(loadShare).toBeDefined();
    expect(allCode).toContain('const versions =');
    expect(allCode).toContain('[pkg]');
    expect(allCode).toContain('__mfSelectSharedProvider');
    expect(allCode).not.toContain('versions[Object.keys(versions)[0]]');
    expect(allCode).toContain('__mfReadSharedCache(__mfModuleCache.share');
    expect(allCode).toContain('__mfWriteSharedCache(__mfModuleCache.share');
    expect(allCode).toContain('initRes.loadShare(pkg');
    expect(loadShare!.code).toContain('initPromise.then');
    expect(loadShare!.code).toContain('pendingShareLoads');
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('init'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value1'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value2'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value3'));
    expect(loadShare!.code).toContain('default:mock-shared-dep');
    expect(loadShare!.code).toContain('mock-shared-dep');
    expect(loadShare!.code).toContain('init');
    expect(loadShare!.code).not.toContain('await initPromise');
    expect(allCode).not.toContain('from"mock-shared-dep"');
    expect(allCode).not.toContain('from "mock-shared-dep"');
  });

  it('unions import:false named exports across exposed consumers', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        exposes: {
          './exposed': resolve(FIXTURES, 'shared-remote', 'exposed-module.js'),
          './secondary': resolve(FIXTURES, 'shared-remote', 'exposed-secondary.js'),
        },
        shared: { 'mock-shared-dep': { import: false, singleton: true } },
      },
    });
    const loadShare = output.output
      .filter(isRollupChunk)
      .find((chunk) => chunk.code.includes('default:mock-shared-dep'));

    expect(loadShare).toBeDefined();
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('init'));
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('value2'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value1'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value3'));
  });

  it('reduces import:false named exports when the graph contains externals', async () => {
    // Rolldown reports external ids through `importedIds` with a ModuleInfo
    // stub and no `isExternal` marker. Seeding those as pending modules keeps
    // the parse barrier open until the idle timeout, which silently discards
    // the export analysis and falls back to the full export surface.
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        exposes: {
          './exposed': resolve(FIXTURES, 'shared-remote', 'exposed-with-external.js'),
        },
        shared: { 'mock-shared-dep': { import: false, singleton: true } },
        moduleParseIdleTimeout: 1,
      },
      viteConfig: {
        build: { rollupOptions: { external: ['mock-external-dep'] } },
      },
    });
    const loadShare = output.output
      .filter(isRollupChunk)
      .find((chunk) => chunk.code.includes('default:mock-shared-dep'));

    expect(loadShare).toBeDefined();
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('init'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value1'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value2'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value3'));
  });

  it('warns and keeps the full export surface when the analysis is discarded', async () => {
    // The fallback is safe but was previously silent, which is why the barrier
    // stalling on externals went unnoticed. Force a discard with an idle
    // timeout short enough to fire mid-build.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const output = await buildFixture({
        fixture: 'shared-remote',
        mfOptions: {
          ...SHARED_BASE_MF_OPTIONS,
          shared: { 'mock-shared-dep': { import: false, singleton: true } },
          moduleParseIdleTimeout: 0.001,
        },
      });
      const loadShare = output.output
        .filter(isRollupChunk)
        .find((chunk) => chunk.code.includes('default:mock-shared-dep'));

      const discardWarnings = warn.mock.calls.filter((call) =>
        String(call[0]).includes('shared export analysis was discarded')
      );
      expect(discardWarnings).toHaveLength(1);
      expect(String(discardWarnings[0][0])).toContain('idle-timeout');

      // Discarding must leave the complete surface, not a reduced one.
      expect(loadShare).toBeDefined();
      expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('value1'));
    } finally {
      warn.mockRestore();
    }
  });

  it('unions import:false named exports across Rollup inputs and exposed consumers', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        shared: { 'mock-shared-dep': { import: false, singleton: true } },
      },
      viteConfig: {
        build: {
          rollupOptions: {
            input: {
              main: resolve(FIXTURES, 'shared-remote', 'index.html'),
              secondary: resolve(FIXTURES, 'shared-remote', 'exposed-secondary.js'),
            },
          },
        },
      },
    });
    const loadShare = output.output
      .filter(isRollupChunk)
      .find((chunk) => chunk.code.includes('default:mock-shared-dep'));

    expect(loadShare).toBeDefined();
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('init'));
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('value2'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value1'));
    expect(loadShare!.code).not.toMatch(getHostProvidedExportAccessPattern('value3'));
  });

  it('keeps the complete import:false export surface for namespace consumers', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        exposes: {
          './namespace': resolve(FIXTURES, 'shared-remote', 'exposed-namespace.js'),
        },
        shared: { 'mock-shared-dep': { import: false, singleton: true } },
      },
    });
    const loadShare = output.output
      .filter(isRollupChunk)
      .find((chunk) => chunk.code.includes('default:mock-shared-dep'));

    expect(loadShare).toBeDefined();
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('init'));
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('value1'));
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('value2'));
    expect(loadShare!.code).toMatch(getHostProvidedExportAccessPattern('value3'));
  });

  it('keeps shared providers out of expose preloads', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        manifest: true,
        exposes: {
          './exposed': resolve(FIXTURES, 'shared-remote', 'exposed-shared-provider.js'),
        },
        shared: { '@module-federation/sdk': {} },
      },
    });
    const manifest = parseManifest(output) as {
      exposes: Array<{ assets: { js: { async: string[]; sync: string[] } } }>;
      shared: Array<{
        assets: { js: { async: string[]; sync: string[] } };
        name: string;
        version: string;
      }>;
    };
    expect(manifest).toBeDefined();
    expect(manifest).toHaveProperty('shared');

    const sharedEntry = manifest.shared.find((share) => share.name === '@module-federation/sdk');
    expect(sharedEntry).toBeDefined();
    expect(sharedEntry!.version).toBeTruthy();
    const providerAssets = new Set([
      ...sharedEntry!.assets.js.sync,
      ...sharedEntry!.assets.js.async,
    ]);
    expect(providerAssets.size).toBeGreaterThan(0);
    const exposePreloads = [
      ...manifest.exposes[0].assets.js.sync,
      ...manifest.exposes[0].assets.js.async,
    ];
    expect(exposePreloads.filter((asset) => providerAssets.has(asset))).toEqual([]);
  });

  it('includes singleton in manifest shared entries', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: {
        ...SHARED_BASE_MF_OPTIONS,
        manifest: true,
        shared: { 'mock-shared-dep': { singleton: true } },
      },
    });
    const manifest = parseManifest(output) as Record<string, unknown>;
    expect(manifest).toBeDefined();

    const shared = manifest.shared as Array<{ name: string; singleton?: boolean }>;
    const sharedEntry = shared.find((s) => s.name === 'mock-shared-dep');
    expect(sharedEntry).toBeDefined();
    expect(sharedEntry?.singleton).toBe(true);
  });
});
