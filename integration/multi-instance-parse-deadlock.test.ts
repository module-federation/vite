import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { buildFixture, FIXTURES } from './helpers/build';

describe('multi-instance parse barrier', () => {
  it('builds without stalling on moduleParseIdleTimeout when two federation() instances share a config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await buildFixture({
        fixture: 'basic-remote',
        mfOptions: [
          {
            name: 'host',
            filename: 'remoteEntry-a.js',
            moduleParseIdleTimeout: 1,
            dts: false,
            remotes: {
              remote_a: {
                type: 'module',
                name: 'remote_a',
                entry: 'https://example.com/remote-a/remoteEntry.js',
              },
            },
          },
          {
            name: 'host',
            filename: 'remoteEntry-b.js',
            moduleParseIdleTimeout: 1,
            dts: false,
            remotes: {
              remote_b: {
                type: 'module',
                name: 'remote_b',
                entry: 'https://example.com/remote-b/remoteEntry.js',
              },
            },
          },
        ] satisfies Partial<ModuleFederationOptions>[],
      });

      const idleTimeoutWarnings = warn.mock.calls.filter(([message]) =>
        typeof message === 'string' ? message.includes('moduleParseIdleTimeout') : false
      );
      expect(idleTimeoutWarnings).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not stall when loaded-first containers wait for the shares of their exposes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const createContainer = (name: string, expose: string) =>
      ({
        name,
        filename: `${name}.js`,
        moduleParseIdleTimeout: 1,
        shareStrategy: 'loaded-first',
        exposes: { './exposed': expose },
        remotes: {
          [`remote${name}`]: {
            type: 'module',
            name: `remote${name}`,
            entry: `https://example.com/${name}/remoteEntry.js`,
          },
        },
      }) satisfies Partial<ModuleFederationOptions>;

    try {
      await buildFixture({
        fixture: 'nested-remote-transitive',
        mfOptions: [
          createContainer('A', './exposed-widget.js'),
          createContainer('B', './entry.js'),
          createContainer('C', './entry.js'),
        ],
        viteConfig: {
          build: {
            rollupOptions: { input: resolve(FIXTURES, 'nested-remote-transitive', 'entry.js') },
          },
        },
      });

      const idleTimeoutWarnings = warn.mock.calls.filter(([message]) =>
        String(message).includes('moduleParseIdleTimeout')
      );
      expect(idleTimeoutWarnings).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });
});
