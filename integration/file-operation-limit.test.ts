import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { buildFixture } from './helpers/build';

describe('builds with few parallel file operations', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['an app', {}],
    [
      'a loaded-first container with remotes',
      {
        shareStrategy: 'loaded-first',
        exposes: { './entry': './entry.js' },
        remotes: {
          other: { type: 'module', name: 'other', entry: 'https://example.com/remoteEntry.js' },
        },
      },
    ],
  ] satisfies [string, Partial<ModuleFederationOptions>][])(
    'completes the module graph of %s without forcing it',
    async (_name, mfOptions) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await buildFixture({
        mfOptions: { moduleParseIdleTimeout: 1, ...mfOptions },
        viteConfig: { build: { rollupOptions: { maxParallelFileOps: 3 } as object } },
      });

      expect(warn.mock.calls.flat().join('\n')).not.toContain('forcing resolve');
    }
  );
});
