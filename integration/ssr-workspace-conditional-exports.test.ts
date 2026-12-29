import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  build,
  createBuilder,
  createServer,
  version as viteVersion,
  type InlineConfig,
} from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { federation } from '../src';
import { getBuildOutput } from './helpers/build';
import { getAllChunkCode } from './helpers/matchers';

const viteMajor = Number(viteVersion.split('.')[0]);
const bundlerOptionsKey = viteMajor >= 8 ? 'rolldownOptions' : 'rollupOptions';
const roots: string[] = [];

type BuildResult = Parameters<typeof getBuildOutput>[0];
type Layout = 'direct' | 'transitive';

async function createWorkspace(layout: Layout, request = 'conditional-lib') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mf-vite-ssr-conditions-')));
  roots.push(root);
  // `lib` is linked only into the package that declares it, as pnpm does.
  const consumer = layout === 'direct' ? 'app' : 'parent';
  const dependency = layout === 'direct' ? 'conditional-lib' : 'parent-lib';
  const appImport = layout === 'direct' ? request : dependency;
  const manifest = (name: string, dependencyName: string) =>
    JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
      dependencies: { [dependencyName]: 'workspace:*' },
    });
  const files = {
    'package.json': '{"name":"root","private":true}',
    'app/package.json': manifest('app', dependency),
    'app/client.js': `import { target } from '${appImport}'; globalThis.__target = target;`,
    'app/server.js': `import { target } from '${appImport}'; export const readTarget = () => target;`,
    'parent/package.json': manifest('parent-lib', 'conditional-lib'),
    'parent/index.js': `export { target } from '${request}';`,
    'lib/package.json': JSON.stringify({
      name: 'conditional-lib',
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': { browser: './browser.js', default: './server.js' },
        './browser-condition': { browser: './browser.js', default: './server.js' },
        './ssr-condition': { 'custom-ssr': './server.js', default: './browser.js' },
      },
    }),
    'lib/browser.js': "export const target = 'browser-entry';",
    'lib/server.js': "export const target = 'server-entry';",
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
  const link = async (target: string, from: string, name: string) => {
    await mkdir(join(root, from, 'node_modules'), { recursive: true });
    await symlink(join(root, target), join(root, from, 'node_modules', name), 'junction');
  };
  await link('lib', consumer, 'conditional-lib');
  if (layout === 'transitive') await link('parent', 'app', 'parent-lib');
  return join(root, 'app');
}

function createFederation(share: Record<string, unknown>, request = 'conditional-lib') {
  return federation({
    name: 'ssrHost',
    // A remote pulls the shared map and the tree-shaking provider into the server graph.
    remotes: {
      someRemote: {
        name: 'someRemote',
        type: 'module',
        entry: 'http://localhost/remoteEntry.js',
      },
    },
    shared: { [request]: share },
    dts: false,
    moduleParseIdleTimeout: 1,
  });
}

const clientBuild = (root: string) => ({
  outDir: 'dist/client',
  minify: false,
  [bundlerOptionsKey]: { input: join(root, 'client.js') },
});

const serverBuild = (root: string) => ({
  outDir: 'dist/server',
  minify: false,
  [bundlerOptionsKey]: { input: join(root, 'server.js') },
});

function expectEnvironmentEntries(client: BuildResult, server: BuildResult) {
  const clientCode = getAllChunkCode(getBuildOutput(client));
  const serverCode = getAllChunkCode(getBuildOutput(server));
  expect(clientCode).toContain('browser-entry');
  expect(clientCode).not.toContain('server-entry');
  expect(serverCode).toContain('server-entry');
  expect(serverCode).not.toContain('browser-entry');
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.each<Layout>(['direct', 'transitive'])(
  'SSR conditional exports of a %s workspace share',
  (layout) => {
    it.each([
      ['eager', { singleton: true, eager: true }],
      ['lazy', { singleton: true }],
      ['tree-shaken', { singleton: true, treeShaking: { mode: 'runtime-infer' } }],
    ])('bundles the entry of each separate build: %s', async (_name, share) => {
      const root = await createWorkspace(layout);
      const config = {
        root,
        configFile: false,
        logLevel: 'silent',
        css: { postcss: {} },
      } as const;
      const client = await build({
        ...config,
        plugins: createFederation(share),
        build: clientBuild(root),
      });
      const server = await build({
        ...config,
        plugins: createFederation(share),
        ssr: { noExternal: true },
        build: { ...serverBuild(root), ssr: true },
      });

      expectEnvironmentEntries(client, server);
    });

    it.each(['browser-condition', 'ssr-condition'])(
      'bundles the entry of a tree-shaken subpath: %s',
      async (subpath) => {
        const request = `conditional-lib/${subpath}`;
        const root = await createWorkspace(layout, request);
        const share = { singleton: true, treeShaking: { mode: 'runtime-infer' } };
        const config: InlineConfig = {
          root,
          configFile: false,
          logLevel: 'silent',
          css: { postcss: {} },
          ssr: { noExternal: true, resolve: { conditions: ['custom-ssr'] } },
        };
        const client = await build({
          ...config,
          plugins: createFederation(share, request),
          build: clientBuild(root),
        });
        const server = await build({
          ...config,
          plugins: createFederation(share, request),
          build: { ...serverBuild(root), ssr: true },
        });

        expectEnvironmentEntries(client, server);
      }
    );

    it.skipIf(viteMajor < 6)(
      'bundles the entry of each environment when they share plugins',
      async () => {
        const root = await createWorkspace(layout);
        const builder = await createBuilder({
          root,
          configFile: false,
          logLevel: 'silent',
          css: { postcss: {} },
          plugins: createFederation({ singleton: true }),
          builder: { sharedConfigBuild: true, sharedPlugins: true },
          environments: {
            client: { build: clientBuild(root) },
            ssr: { resolve: { noExternal: true }, build: serverBuild(root) },
          },
        });
        const client = await builder.build(builder.environments.client);
        const server = await builder.build(builder.environments.ssr);

        expectEnvironmentEntries(client, server);
      }
    );

    // React Router's child compiler is a dev server with the same config.
    it.skipIf(viteMajor < 6).each([
      ['eager', { singleton: true, eager: true }],
      ['lazy', { singleton: true, eager: false }],
    ])(
      'bundles the entry of each environment while a dev server has the same config: %s',
      async (_name, share) => {
        const root = await createWorkspace(layout);
        const createConfig = (): InlineConfig => ({
          root,
          configFile: false,
          logLevel: 'silent',
          css: { postcss: {} },
          plugins: createFederation(share),
          builder: { sharedConfigBuild: true, sharedPlugins: true },
          environments: {
            client: { build: clientBuild(root) },
            ssr: { resolve: { noExternal: true }, build: serverBuild(root) },
          },
        });
        const builder = await createBuilder(createConfig());
        const devServer = await createServer({
          ...createConfig(),
          appType: 'custom',
          server: { middlewareMode: true, watch: null, ws: false },
          optimizeDeps: { noDiscovery: true },
        });
        try {
          const client = await builder.build(builder.environments.client);
          const server = await builder.build(builder.environments.ssr);

          expectEnvironmentEntries(client, server);
          if (!share.eager) {
            // React Router's route modules read the share before host init, so the wrapper has to
            // fall back to the local copy synchronously (#1621).
            expect(getAllChunkCode(getBuildOutput(client))).toMatch(
              /typeof \w+ !== ["']undefined["']\) \{\s*exportModule = __mfNormalizeShareModule\(/
            );
          }
        } finally {
          await devServer.close();
        }
      }
    );

    it.each([
      ['eager', { singleton: true, eager: true }],
      ['lazy', { singleton: true }],
      ['tree-shaken', { singleton: true, treeShaking: { mode: 'runtime-infer' } }],
    ])('bundles the entry of each concurrent build: %s', async (_name, share) => {
      const root = await createWorkspace(layout);
      const config = {
        root,
        configFile: false,
        logLevel: 'silent',
        css: { postcss: {} },
      } as const;
      const [client, server] = await Promise.all([
        build({ ...config, plugins: createFederation(share), build: clientBuild(root) }),
        build({
          ...config,
          plugins: createFederation(share),
          ssr: { noExternal: true },
          build: { ...serverBuild(root), ssr: true },
        }),
      ]);

      expectEnvironmentEntries(client, server);
    });

    it('chunks the wrappers of each build when they reuse the output options', async () => {
      const root = await createWorkspace(layout);
      const buildServer = async (output: object) => {
        const { [bundlerOptionsKey]: bundlerOptions, ...options } = serverBuild(root);
        const result = await build({
          root,
          configFile: false,
          logLevel: 'silent',
          css: { postcss: {} },
          plugins: createFederation({ singleton: true }),
          ssr: { noExternal: true },
          build: {
            ...options,
            ssr: true,
            [bundlerOptionsKey]: { ...Object(bundlerOptions), output },
          },
        });
        return getBuildOutput(result).output.map(({ fileName }) =>
          fileName.replace(/__mf_owner__\d+|-[\w-]{8}(?=\.)/g, '')
        );
      };
      const output = {};
      await build({
        root,
        configFile: false,
        logLevel: 'silent',
        css: { postcss: {} },
        plugins: createFederation({ singleton: true }),
        build: {
          ...clientBuild(root),
          [bundlerOptionsKey]: { input: join(root, 'client.js'), output },
        },
      });

      const reused = await buildServer(output);
      expect(reused.sort()).toEqual((await buildServer({})).sort());
    });

    it('evaluates the server entry in dev', async () => {
      const root = await createWorkspace(layout);
      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        css: { postcss: {} },
        appType: 'custom',
        server: { middlewareMode: true, watch: null, ws: false },
        optimizeDeps: { noDiscovery: true },
        ssr: { noExternal: true },
        plugins: createFederation({ singleton: true }),
      });
      try {
        const entry = await server.ssrLoadModule('/server.js');
        expect(entry.readTarget()).toBe('server-entry');
      } finally {
        await server.close();
      }
    });
  }
);
