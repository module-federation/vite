import { resolve } from 'node:path';
import type { EnvironmentOptions, Rollup } from 'vite';
import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { federation } from '../src';
import { FIXTURES } from './helpers/build';
import { findAsset, findChunk } from './helpers/matchers';

type FederationOptions = Parameters<typeof federation>[0];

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
  return (await builder.build(builder.environments.client)) as Rollup.RollupOutput;
}

describe.runIf(Number(viteVersion.split('.')[0]) >= 8)(
  'client build of an app that shares plugins with its ssr environment',
  () => {
    it('warms the remote entry init chunks', async () => {
      const client = await buildClientOfSharedPluginsApp('basic-remote', {
        name: 'basicRemote',
        filename: 'remoteEntry.js',
        exposes: { './exposed': resolve(FIXTURES, 'basic-remote', 'exposed-module.js') },
      });

      expect(findChunk(client, 'remoteEntry')?.code).toContain('__mfWarmupPath');
    });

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
