import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFixture } from './helpers/build';

describe('builds with few parallel file operations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('completes the module graph without forcing it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await buildFixture({
      mfOptions: { moduleParseIdleTimeout: 1 },
      viteConfig: { build: { rollupOptions: { maxParallelFileOps: 3 } } },
    });

    expect(warn.mock.calls.flat().join('\n')).not.toContain('forcing resolve');
  });
});
