import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { buildFixture, FIXTURES } from './helpers/build';
import { isRollupChunk } from './helpers/assertions';
import { findChunk, getAllChunkCode, getChunkNames } from './helpers/matchers';

const ISOLATION_MF_OPTIONS = {
  name: 'scheduler',
  filename: 'remoteEntry.js',
  exposes: {
    './shared': resolve(FIXTURES, 'shared-remote', 'exposed-module.js'),
  },
  shared: {
    'mock-shared-dep': {},
  },
  dts: false,
} satisfies Partial<ModuleFederationOptions>;

describe('remote entry isolation', () => {
  it('keeps hostInit and remoteEntry isolated from shared wrapper chunks', async () => {
    const output = await buildFixture({
      fixture: 'shared-remote',
      mfOptions: ISOLATION_MF_OPTIONS,
    });

    const remoteEntry = findChunk(output, 'remoteEntry');
    const remoteEntryImpl = output.output
      .filter(isRollupChunk)
      .find((chunk) => /(?:const|var) mfName\s*=\s*["']scheduler["']/.test(chunk.code));
    const hostInit = findChunk(output, 'hostInit');
    const localSharedImportMap = findChunk(output, 'localSharedImportMap');
    const allCode = getAllChunkCode(output);

    expect(remoteEntry).toBeDefined();
    expect(remoteEntryImpl).toBeDefined();
    expect(hostInit).toBeDefined();
    expect(localSharedImportMap).toBeDefined();
    // The exposes map lives inside the remote entry, not in a chunk of its own.
    expect(findChunk(output, 'virtualExposes')).toBeUndefined();
    expect(remoteEntryImpl!.moduleIds.some((id) => id.includes('virtual:mf-exposes:'))).toBe(true);

    const chunkNames = getChunkNames(output);
    expect(chunkNames.some((name) => name.includes('__loadShare__'))).toBe(true);
    expect(chunkNames.some((name) => name.includes('localSharedImportMap'))).toBe(false);

    expect(allCode).toContain('getLocalSharedImportMap');
    expect(remoteEntry!.code).not.toContain('__vite__mapDeps');
    expect(remoteEntry!.code).not.toMatch(
      /import\s*\{\s*_ as \w+\s*\}\s*from\s*["']\.\/assets\/.*TreeLoader/
    );
    expect(remoteEntry!.code).not.toMatch(/import\s*["']\.\/assets\/.*__loadShare__/);
    expect(remoteEntry!.code).not.toMatch(/import\s*["']\.\/assets\/.*localSharedImportMap/);
    expect(remoteEntryImpl!.code).toMatch(/(?:const|var) mfName\s*=\s*["']scheduler["']/);
    expect(remoteEntryImpl!.code).toMatch(/name:\s*mfName/);
    expect(allCode).toContain('__mfe_internal__scheduler');
    expect(localSharedImportMap!.code).toMatch(/from:\s*["']scheduler["']/);

    expect(localSharedImportMap!.code).not.toContain('__vite__mapDeps');
    expect(localSharedImportMap!.code).not.toContain('remoteEntry.js');
    expect(localSharedImportMap!.code).not.toMatch(/import\s*["']\.\/.*__loadShare__/);

    expect(hostInit!.code).not.toContain('__loadShare__');
    expect(hostInit!.code).not.toContain('__vite__mapDeps');
    expect(hostInit!.code).toContain('getLocalSharedImportMap');
    expect(hostInit!.code).toContain('__mf_module_cache__');
    expect(hostInit!.code).not.toContain('virtual:mf-exposes');
  });
});
