import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Plugin } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { runFederation, type FederatedApp } from './helpers/runFederation';
import { pkg } from './helpers/workspace';

vi.setConfig({ testTimeout: 45_000 });

type ShareStrategy = NonNullable<FederatedApp['federation']>['shareStrategy'];

const strategies = ['version-first', 'loaded-first'] as const;
const targets = ['browser', 'ssr'] as const;

type Target = (typeof targets)[number];

const kit = (copy: string) =>
  pkg(
    'kit',
    { version: copy.split(' ')[1], type: 'module', exports: './index.js' },
    {
      'index.js': `(globalThis.evaluated ??= []).push('${copy}');
        export const copy = '${copy}';`,
    }
  );

const host = (copy: string, shareStrategy: ShareStrategy, share = {}) => ({
  files: kit(copy),
  federation: { shared: { kit: { singleton: true, ...share } }, shareStrategy },
});

function remote(copy: string, shareStrategy: ShareStrategy, share = {}, plugin = ''): FederatedApp {
  const { files, federation } = host(copy, shareStrategy, share);

  return {
    files: {
      ...files,
      ...pkg('resolve-plugin', { type: 'module', exports: './index.js' }, { 'index.js': plugin }),
      'App.js': `export { copy } from 'kit';`,
    },
    federation: {
      ...federation,
      exposes: { './App': './App.js' },
      runtimePlugins: plugin ? ['resolve-plugin'] : [],
    },
  };
}

const useInHostAndRemote = `import { copy as host } from 'kit';

export default async () => {
  const remote = await import('remote/App');
  return { host, remote: remote.copy, evaluated: globalThis.evaluated };
};`;

const useOnlyInRemote = `export default async () => {
  const remote = await import('remote/App');
  return { remote: remote.copy, evaluated: globalThis.evaluated };
};`;

describe('a singleton that the host and the remote both use', () => {
  it.each([
    ['browser', 'version-first', 'host 1.0.0', 'remote 1.1.0'],
    ['browser', 'version-first', 'host 1.1.0', 'host 1.1.0'],
    ['browser', 'version-first', 'host 1.2.0', 'host 1.2.0'],
    ['browser', 'loaded-first', 'host 1.0.0', 'host 1.0.0'],
    ['browser', 'loaded-first', 'host 1.2.0', 'host 1.2.0'],
    ['ssr', 'version-first', 'host 1.0.0', 'host 1.0.0'],
    ['ssr', 'version-first', 'host 1.2.0', 'host 1.2.0'],
    ['ssr', 'loaded-first', 'host 1.0.0', 'host 1.0.0'],
    ['ssr', 'loaded-first', 'host 1.2.0', 'host 1.2.0'],
  ] as const)('%s, %s: %s and remote 1.1.0 use %s', async (target, strategy, copy, used) => {
    const { result } = await runFederation({
      target,
      remotes: { remote: remote('remote 1.1.0', strategy) },
      host: { ...host(copy, strategy), run: useInHostAndRemote },
    });

    expect(result).toEqual({ host: used, remote: used, evaluated: [used] });
  });
});

describe('a singleton that only the remote uses', () => {
  it.each([
    ['browser', 'version-first', 'host 1.0.0', 'remote 1.1.0'],
    ['browser', 'version-first', 'host 1.1.0', 'host 1.1.0'],
    ['browser', 'version-first', 'host 1.2.0', 'host 1.2.0'],
    ['browser', 'loaded-first', 'host 1.0.0', 'remote 1.1.0'],
    ['browser', 'loaded-first', 'host 1.1.0', 'host 1.1.0'],
    ['browser', 'loaded-first', 'host 1.2.0', 'host 1.2.0'],
    ['ssr', 'version-first', 'host 1.0.0', 'host 1.0.0'],
    ['ssr', 'loaded-first', 'host 1.0.0', 'host 1.0.0'],
  ] as const)('%s, %s: with %s the remote uses %s', async (target, strategy, copy, used) => {
    const { result } = await runFederation({
      target,
      remotes: { remote: remote('remote 1.1.0', strategy) },
      host: { ...host(copy, strategy), run: useOnlyInRemote },
    });

    expect(result).toEqual({ remote: used, evaluated: [used] });
  });
});

describe.each(targets)('a remote that is registered late (%s)', (target) => {
  it.each(strategies)('uses the older singleton that is already loaded (%s)', async (strategy) => {
    const { result } = await runFederation({
      target,
      remotes: { other: {} },
      lateRemotes: { late: remote('remote 1.1.0', strategy) },
      host: {
        ...host('host 1.0.0', strategy),
        run: `import { copy as host } from 'kit';
          import { loadRemote, registerRemotes } from '@module-federation/runtime';

          export default async ({ late: entry }) => {
            registerRemotes([{ name: 'late', type: 'module', entry }]);
            const { copy: remote } = await loadRemote('late/App');
            return { host, remote, evaluated: globalThis.evaluated };
          };`,
      },
    });

    expect(result).toEqual({
      host: 'host 1.0.0',
      remote: 'host 1.0.0',
      evaluated: ['host 1.0.0'],
    });
  });

  it.each(strategies)('uses a share without a version (%s)', async (strategy) => {
    const { result } = await runFederation({
      target,
      remotes: { other: {} },
      lateRemotes: {
        late: remote('remote 1.1.0', strategy, { import: false, requiredVersion: '*' }),
      },
      host: {
        federation: { shareStrategy: strategy },
        run: `import {
            loadRemote,
            registerRemotes,
            registerShared,
          } from '@module-federation/runtime';

          export default async ({ late: entry }) => {
            registerShared({
              kit: { lib: () => ({ copy: 'runtime' }), shareConfig: { singleton: true } },
            });
            registerRemotes([{ name: 'late', type: 'module', entry }]);
            return (await loadRemote('late/App')).copy;
          };`,
      },
    });

    expect(result).toBe('runtime');
  });
});

describe('a share with import: false', () => {
  describe.each(targets)('in the remote (%s)', (target) => {
    it.each(strategies)('uses the older copy of the host (%s)', async (strategy) => {
      const { result, warnings } = await runFederation({
        target,
        remotes: {
          remote: remote('remote 1.1.0', strategy, { import: false, requiredVersion: '*' }),
        },
        host: { ...host('host 1.0.0', strategy), run: useOnlyInRemote },
      });

      expect(result).toEqual({ remote: 'host 1.0.0', evaluated: ['host 1.0.0'] });
      expect(warnings).toEqual([]);
    });
  });

  describe('that a lazily imported share needs', () => {
    const readings = {
      'while it starts': `const text = 'panel with ' + copy; export const getPanel = () => text;`,
      later: `export const getPanel = () => 'panel with ' + copy;`,
    };

    // The build must wait for the modules that the plugin generates for a share.
    const slowGeneratedModules: Plugin = {
      name: 'slow-generated-modules',
      async transform(_code, id) {
        if (id.includes('panel') && !path.isAbsolute(id)) await setTimeout(100);
      },
    };

    const dependencies: Record<string, { manifest: object; from: string; plugins?: Plugin[] }> = {
      declared: { manifest: { peerDependencies: { kit: '*' } }, from: 'kit' },
      undeclared: { manifest: {}, from: 'kit' },
      transitive: { manifest: { dependencies: { helper: '*' } }, from: 'helper' },
      'undeclared in a slow build': {
        manifest: {},
        from: 'kit',
        plugins: [slowGeneratedModules],
      },
    };

    it.each(
      strategies.flatMap((strategy) =>
        (['while it starts', 'later'] as const).flatMap((reading) =>
          Object.keys(dependencies).map((dependency) => [reading, dependency, strategy] as const)
        )
      )
    )('and reads %s uses the copy of the host (%s, %s)', async (reading, dependency, strategy) => {
      const { manifest, from, plugins } = dependencies[dependency];
      const { result, warnings } = await runFederation({
        target: 'browser',
        remotes: {
          remote: {
            files: {
              ...kit('remote 1.1.0'),
              ...pkg(
                'helper',
                { type: 'module', exports: './index.js', peerDependencies: { kit: '*' } },
                { 'index.js': `export { copy } from 'kit';` }
              ),
              ...pkg(
                'panel',
                {
                  version: '1.0.0',
                  type: 'module',
                  exports: './index.js',
                  ...manifest,
                },
                { 'index.js': `import { copy } from '${from}'; ${readings[reading]}` }
              ),
              'App.js': `export const load = () => import('./lazy.js');`,
              'lazy.js': `export { getPanel } from 'panel';`,
            },
            federation: {
              exposes: { './App': './App.js' },
              shareStrategy: strategy,
              shared: {
                kit: { singleton: true, import: false, requiredVersion: '*' },
                panel: { singleton: true },
              },
            },
            viteConfig: { plugins },
          },
        },
        host: {
          ...host('host 1.0.0', strategy),
          run: `export default async () => {
            const { load } = await import('remote/App');
            const { getPanel } = await load();

            return getPanel();
          };`,
        },
      });

      expect(result).toBe('panel with host 1.0.0');
      expect(warnings).toEqual([]);
    });
  });

  it.each(strategies)('in the host leaves the remote its own copy (%s)', async (strategy) => {
    const { result, warnings } = await runFederation({
      target: 'browser',
      remotes: { remote: remote('remote 1.1.0', strategy) },
      host: { ...host('host 1.1.0', strategy, { import: false }), run: useOnlyInRemote },
    });

    expect(result).toEqual({ remote: 'remote 1.1.0', evaluated: ['remote 1.1.0'] });
    expect(warnings).toEqual([]);
  });

  it('uses the loaded copy instead of a newer one with loaded-first', async () => {
    const { result } = await runFederation({
      target: 'browser',
      remotes: {
        newer: remote('newer 1.2.0', 'loaded-first'),
        remote: remote('remote 1.1.0', 'loaded-first', {
          import: false,
          requiredVersion: '^1.0.0',
        }),
      },
      host: {
        ...host('host 1.0.0', 'loaded-first'),
        run: `import { copy as host } from 'kit';

          export default async () => {
            const newer = await import('newer/App');
            const remote = await import('remote/App');
            return { host, newer: newer.copy, remote: remote.copy };
          };`,
      },
    });

    expect(result).toEqual({ host: 'host 1.0.0', newer: 'host 1.0.0', remote: 'host 1.0.0' });
  });

  const runWithRange = (target: Target, requiredVersion: string, version: string) =>
    runFederation({
      target,
      remotes: {
        remote: remote('remote 1.1.0', 'version-first', {
          singleton: false,
          import: false,
          requiredVersion,
        }),
      },
      host: {
        ...host(`host ${version}`, 'version-first', { singleton: false }),
        run: useOnlyInRemote,
      },
    });

  describe.each(targets)('in a non-singleton remote (%s)', (target) => {
    it.each([
      ['~1', '1.0.0'],
      ['1.2.3 - 2.3.4', '1.2.3'],
      ['1.2.3 - 2.3.4', '2.3.4'],
    ])('that requires %s uses %s of the host', async (range, version) => {
      const { result, warnings } = await runWithRange(target, range, version);

      expect(result).toEqual({ remote: `host ${version}`, evaluated: [`host ${version}`] });
      expect(warnings).toEqual([]);
    });

    it.each([
      ['~1', '2.0.0'],
      ['1.2.3 - 2.3.4', '2.4.0'],
    ])('that requires %s warns instead of using %s of the host', async (range, version) => {
      const { result, warnings } = await runWithRange(target, range, version);

      expect(result).toEqual({ remote: undefined, evaluated: undefined });
      expect(warnings).toEqual([
        expect.stringContaining(
          `Shared module "kit" has "import: false", but no provider was available`
        ),
      ]);
    });
  });
});

describe('a resolveShare hook of the remote', () => {
  it.each(strategies)('is called once and can select an older copy (%s)', async (strategy) => {
    const { result } = await runFederation({
      target: 'browser',
      remotes: {
        remote: remote(
          'remote 1.1.0',
          strategy,
          {},
          `export default () => ({
              name: 'use-older-copy',
              resolveShare(args) {
                (globalThis.resolved ??= []).push(args.pkgName + ' ' + args.version);
                const shared = args.shareScopeMap[args.scope][args.pkgName]['1.0.0'];
                return { ...args, resolver: () => ({ shared, useTreesShaking: false }) };
              },
            });`
        ),
      },
      host: {
        ...host('host 1.0.0', strategy),
        run: `export default async () => {
          const remote = await import('remote/App');
          return { remote: remote.copy, resolved: globalThis.resolved };
        };`,
      },
    });

    expect(result).toEqual({ remote: 'host 1.0.0', resolved: ['kit 1.1.0'] });
  });

  it.each(strategies)('can return a copy that nobody registered (%s)', async (strategy) => {
    const { result } = await runFederation({
      target: 'browser',
      remotes: {
        remote: remote(
          'remote 1.1.0',
          strategy,
          {},
          `const shared = {
              version: '3.0.0',
              from: 'plugin',
              scope: ['default'],
              shareConfig: { singleton: true, requiredVersion: false },
              get: async () => () => ({ copy: 'plugin' }),
            };

            export default () => ({
              name: 'use-own-copy',
              resolveShare: (args) => ({
                ...args,
                resolver: () => ({ shared, useTreesShaking: false }),
              }),
            });`
        ),
      },
      host: {
        ...host('host 1.0.0', strategy),
        run: `export default async () => {
          const remote = await import('remote/App');
          return remote.copy;
        };`,
      },
    });

    expect(result).toBe('plugin');
  });
});
