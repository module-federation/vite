import { resolve } from 'node:path';
import type { EnvironmentOptions } from 'vite';
import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { federation } from '../src';
import { FIXTURES, getBuildOutput, type FederationOptions } from './helpers/build';
import { findAsset, findChunk, getAllChunkCode } from './helpers/matchers';

// One plugin instance serves both environments, and the ssr environment's
// config is the last one it sees in configResolved.
async function buildClientOfSharedPluginsApp(
  fixture: string,
  mfOptions: FederationOptions,
  {
    sharedConfigBuild,
    client = {},
  }: { sharedConfigBuild?: boolean; client?: EnvironmentOptions } = {}
) {
  const { createBuilder } = await import('vite');
  const root = resolve(FIXTURES, fixture);
  const builder = await createBuilder({
    root,
    logLevel: 'silent',
    builder: { sharedConfigBuild, sharedPlugins: true },
    plugins: [federation({ dts: false, ...mfOptions })],
    build: { write: false, minify: false },
    environments: {
      client,
      ssr: { build: { ssr: true, rolldownOptions: { input: resolve(root, 'entry.js') } } },
    },
  });
  return getBuildOutput(await builder.build(builder.environments.client));
}

describe.runIf(Number(viteVersion.split('.')[0]) >= 8)(
  'client build of an app that shares plugins with its ssr environment',
  () => {
    // A chunk needs warming when the shared import map is not part of the remote entry.
    it.each([
      { react: { eager: false }, warms: false },
      { react: { eager: false, import: false }, warms: false },
      { react: { eager: true }, warms: true },
      { react: { eager: true, import: false }, warms: true },
    ] as const)(
      'remote entry warms its init chunks with $react: $warms',
      async ({ react, warms }) => {
        const client = await buildClientOfSharedPluginsApp('basic-remote', {
          name: 'basicRemote',
          filename: 'remoteEntry.js',
          exposes: { './exposed': resolve(FIXTURES, 'basic-remote', 'exposed-module.js') },
          shared: { react },
        });

        expect(findChunk(client, 'remoteEntry')?.code.includes('__mfWarmupPath')).toBe(warms);
      }
    );

    it('waits for statically imported remotes under loaded-first', async () => {
      const client = await buildClientOfSharedPluginsApp('loaded-first-static-host', {
        name: 'hostApp',
        filename: 'remoteEntry.js',
        remotes: {
          remote1: {
            name: 'remote1',
            entry: 'http://localhost:4174/remoteEntry.js',
            type: 'module',
          },
        },
        shareStrategy: 'loaded-first',
        hostInitInjectLocation: 'html',
      });

      expect(String(findAsset(client, 'mf-entry-bootstrap')?.source)).toContain(
        'await Promise.all(__mfRemotePreloads);'
      );
    });

    it('collects expose remotes from the graph of the environment being built', async () => {
      const { createBuilder } = await import('vite');
      const root = resolve(FIXTURES, 'nested-remote-transitive');
      const input = { build: { rolldownOptions: { input: resolve(root, 'entry.js') } } };

      const builder = await createBuilder({
        root,
        logLevel: 'silent',
        builder: { sharedPlugins: true },
        plugins: [
          {
            name: 'without-remote-in-edge',
            enforce: 'pre',
            transform(_code, id) {
              if (this.environment.name === 'edge' && id.endsWith('/store.js'))
                return 'export const value = 0;';
            },
          },
          federation({
            name: 'transitiveRemote',
            filename: 'remoteEntry.js',
            dts: false,
            exposes: { './widget': './exposed-widget.js' },
            remotes: {
              remoteA: {
                type: 'module',
                name: 'remoteA',
                entry: 'http://localhost:3001/remoteEntry.js',
              },
            },
          }),
        ],
        build: { write: false, minify: false },
        environments: { edge: { consumer: 'client', ...input }, client: input },
      });

      await builder.build(builder.environments.edge);
      const client = getBuildOutput(await builder.build(builder.environments.client));

      expect(getAllChunkCode(client)).toMatch(
        /createExpose\([^;]*remoteA_mf_1_shared_mf_1_helpers.*__mf_remote_pending/
      );
    });

    it('emits preload data for a React Router style client build', async () => {
      // React Router shares one config across environments and enables
      // `build.manifest` per environment, never at the root. Every route
      // module is an entry of its client build.
      const root = resolve(FIXTURES, 'react-router-host');
      const home = resolve(root, 'routes/home.js');
      const client = await buildClientOfSharedPluginsApp(
        'react-router-host',
        {
          name: 'hostApp',
          filename: 'remoteEntry.js',
          remotes: {
            remote1: {
              name: 'remote1',
              entry: 'http://localhost:3001/remoteEntry.js',
              type: 'module',
            },
          },
          hostInitInjectLocation: 'entry',
        },
        {
          sharedConfigBuild: true,
          client: {
            build: {
              manifest: true,
              rolldownOptions: {
                preserveEntrySignatures: 'exports-only',
                input: {
                  entry: resolve(root, 'entry.js'),
                  'routes/home': `${home}?__react-router-build-client-route`,
                  'routes/home-clientLoader': `${home}?route-chunk=clientLoader`,
                },
              },
            },
          },
        }
      );

      const asset = findAsset(client, '.vite/mf-preload.json');
      expect(asset).toBeDefined();
      const preloads = JSON.parse(String(asset!.source));
      expect(preloads.remoteEntries).toEqual(['http://localhost:3001/remoteEntry.js']);
      const app = client.output.find(
        (item) => item.type === 'chunk' && item.facadeModuleId?.includes('mf-entry-bootstrap')
      );
      expect(preloads.hostInit).toContain(app?.fileName);
      const routes = client.output.filter(
        (item) => item.type === 'chunk' && item.facadeModuleId?.startsWith(`${home}?`)
      );
      expect(routes).toHaveLength(2);
      for (const route of routes) expect(preloads.hostInit).not.toContain(route.fileName);
    });
  }
);
