import { federation } from '@module-federation/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const treeShakingMode = ['server-calc', 'runtime-infer'].includes(process.env.TREE_SHAKING_MODE)
  ? process.env.TREE_SHAKING_MODE
  : undefined;
const eagerShared = process.env.EAGER_SHARED === 'true';
const eagerManifestPort = process.env.EAGER_MANIFEST_PORT
  ? Number(process.env.EAGER_MANIFEST_PORT)
  : undefined;
const externalRuntime = process.env.EXTERNAL_RUNTIME === '1';
const antdShared = {
  singleton: true,
  ...(eagerShared && !treeShakingMode ? { eager: true } : {}),
  ...(treeShakingMode
    ? { treeShaking: { mode: treeShakingMode, usedExports: ['Button', 'Input'] } }
    : {}),
};
const shared = {
  vue: eagerShared ? { import: false } : {},
  reactNamespace: {
    import: 'react',
    request: 'react/',
    shareKey: 'react/',
    singleton: true,
    requiredVersion: '^19.2.4',
  },
  'react-dom': {
    singleton: true,
    requiredVersion: '^19.2.4',
  },
  react: {
    singleton: true,
    requiredVersion: '^19.2.4',
  },
  'react-dom/': {
    singleton: true,
    requiredVersion: '^19.2.4',
  },
  '@vite-vite/shared-consumer': { singleton: true },
  '@vite-vite/shared-lib': {
    singleton: false,
    version: '0.0.1',
    requiredVersion: '^0.0.1',
  },
  '@vite-vite/shared-lib/helpers': { singleton: true },
  // Provided for the remote's lazily loaded panel; the host never imports it.
  '@vite-vite/shared-lazy': { singleton: true, requiredVersion: false },
  'styled-components': { import: false, requiredVersion: '6.1.19' },
  antd: {
    ...antdShared,
  },
};
const instanceMarkerId = '@namespace/viteViteRemote/InstanceMarker';

function routeInstanceMarker(plugins, acceptsImporter) {
  const proxyRemotes = plugins.find((plugin) => plugin.name === 'proxyRemotes');
  const resolveId = proxyRemotes?.resolveId;
  if (!resolveId) return plugins;

  const { handler } = resolveId;
  resolveId.handler = function (source, importer, ...args) {
    if (source === instanceMarkerId && !acceptsImporter(importer)) return;
    return handler.call(this, source, importer, ...args);
  };
  return plugins;
}

const primaryFederation = routeInstanceMarker(
  federation({
    name: 'viteViteHost',
    exposes: {
      './EagerManifestFixture': './src/EagerManifestFixture.jsx',
    },
    remotes: {
      '@namespace/viteViteRemote': 'http://localhost:5176/testbase/mf-manifest.json',
    },
    dts: false,
    filename: 'hostRemoteEntry.js',
    varFilename: 'hostVarRemoteEntry.js',
    manifest: true,
    shared,
    runtimePlugins: ['./src/mfPlugins'],
    ...(externalRuntime ? { experiments: { provideExternalRuntime: true } } : {}),
  }),
  (importer) => !importer?.endsWith('/SecondaryFederationMarker.jsx')
);

const secondaryFederation = routeInstanceMarker(
  federation({
    name: 'viteViteHostSecondary',
    remotes: {
      '@namespace/viteViteRemote':
        'http://localhost:5176/testbase/secondary-mf-manifest.json',
    },
    dts: false,
    filename: 'secondaryHostRemoteEntry.js',
    varFilename: 'secondaryHostVarRemoteEntry.js',
    manifest: {
      fileName: 'secondary-host-mf-manifest.json',
    },
    shared,
  }),
  (importer) => importer?.endsWith('/SecondaryFederationMarker.jsx')
);

// https://vitejs.dev/config/
export default defineConfig({
  server: {
    open: false,
    port: 5175,
  },
  preview: {
    port: eagerManifestPort ?? 5175,
  },
  // base: 'http://localhost:5175',
  plugins: [
    react(),
    primaryFederation,
    secondaryFederation,
  ],
  build: {
    outDir: eagerManifestPort ? 'dist-eager-manifest' : 'dist',
    target: 'chrome89',
    // This host runs on Vite 8 (Rolldown) so it exercises the
    // `codeSplitting.groups` composition path. The plugin installs its
    // federation groups at the highest priority and keeps this user group below
    // them — it emits PrimaryFederationMarker as its own stable-named chunk.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'user-host-chunk', test: /PrimaryFederationMarker/ }],
        },
      },
    },
  },
});
